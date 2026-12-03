package coordination

import java.text.Normalizer
import java.util.Locale

private val taskNumber = Regex("""(?:#|([A-Za-zА-Яа-яЁё][A-Za-zА-Яа-яЁё0-9]*)-)([0-9]+)""")

private data class SearchCondition(val sql: String, val args: List<Any>)

private fun numberCondition(term: String): SearchCondition? {
    val match = taskNumber.matchEntire(Normalizer.normalize(term, Normalizer.Form.NFKC)) ?: return null
    val id = match.groupValues[2].toLongOrNull() ?: return SearchCondition("0", emptyList())
    val prefix = match.groups[1]?.value ?: return SearchCondition("t.id=?", listOf(id))
    return SearchCondition("t.id=? AND ? IN (t.identifier_prefix,t.legacy_identifier_prefix)", listOf(id, prefix.uppercase(Locale.ROOT)))
}

private fun participantVisibility(user: Member, byId: Boolean): SearchCondition? {
    if (user.profile.hasWebAccess) return null
    // At a known task, probe the composite assignment PK. For a list, enumerate just this person's IDs.
    val assigned = if (byId) "EXISTS (SELECT 1 FROM assignments a WHERE a.task_id=t.id AND a.volunteer_id=?)"
        else "t.id IN (SELECT task_id FROM assignments WHERE volunteer_id=?)"
    return SearchCondition("(t.author_id=? OR $assigned)", listOf(user.id, user.id))
}

/** Read model shared by the board, task details, and Telegram. */
internal class TaskQueries(private val domain: Domain) {
    private val db get() = domain.db

    fun summaries(tasks: List<Task>): List<TaskSummary> = tasks.chunked(400).flatMap { batch ->
        val args = batch.map(Task::id).toTypedArray()
        val placeholders = args.joinToString(",") { "?" }
        val assignments = db.all(
            """SELECT task_id,volunteer_id,accepted_at FROM assignments
                WHERE task_id IN ($placeholders) ORDER BY volunteer_id""",
            *args,
        ).groupBy({ it.requiredLong("task_id") }) {
            Assignment(it.requiredLong("volunteer_id"), it["accepted_at"] as? String)
        }
        val questions = db.all(
            """SELECT task_id, COUNT(*) AS count, MAX(blocking=1) AS blocked,
                MAX(state='open') AS awaiting_reply, MAX(state='answered') AS awaiting_confirmation
                FROM questions WHERE task_id IN ($placeholders) AND $ACTIVE_QUESTIONS GROUP BY task_id""",
            *args,
        ).associateBy { it.requiredLong("task_id") }
        val routing = db.all(
            """SELECT t.id AS task_id,g.title AS publication_title,w.team_id FROM tasks t
                JOIN task_groups g ON g.id=t.group_id LEFT JOIN work_team_tasks w ON w.task_id=t.id
                WHERE t.id IN ($placeholders) ORDER BY t.id,w.team_id""", *args,
        ).groupBy { it.requiredLong("task_id") }
        batch.map { task ->
            val links = routing.getValue(task.id)
            val aggregate = questions[task.id].orEmpty()
            TaskSummary(task, assignments[task.id].orEmpty(), aggregate.enabled("blocked"),
                aggregate.longOrNull("count")?.toInt() ?: 0,
                aggregate.enabled("awaiting_reply"), aggregate.enabled("awaiting_confirmation"),
                links.mapNotNull { it.longOrNull("team_id") }, links.first().string("publication_title"))
        }
    }

    fun list(actor: Long, filter: TaskFilter): List<Data> = db.access {
        val user = domain.actor(actor)
        filter.teamId?.let(domain.teams::requireTeam)
        if (filter.explicitHall && filter.hallId == null) return@access emptyList()
        val tasks = matchingTasks(user, filter)
        val crossHall = domain.crossHallEnabled()
        summaries(tasks).asSequence()
            .sortedWith(compareByDescending<TaskSummary> { it.blocked }
                .thenByDescending { it.task.priority }.thenByDescending { it.task.id })
            .map { response(it, user, crossHall) }
            .toList()
    }

    fun suggestions(actor: Long, input: String): List<Data> = db.access {
        val user = domain.actor(actor)
        val term = text(input, "Поиск", 250, required = false)
        if (term.isEmpty()) return@access emptyList()
        val number = numberCondition(term)
        if (term.startsWith('#') && number == null) return@access emptyList()
        val conditions = listOfNotNull(participantVisibility(user, number != null), number)
        val where = if (conditions.isEmpty()) "" else conditions.joinToString(" AND ", " WHERE ") { it.sql }
        val args = conditions.flatMap { it.args }.toTypedArray()
        // SQLite's default case folding is ASCII-only. Read titles newest first and
        // stop the cursor as soon as the palette is full, without loading task details.
        db.readRows("SELECT id,title,status,identifier_prefix FROM tasks t$where ORDER BY t.id DESC", args) { rows ->
            buildList {
                while (size < 8 && rows.next()) {
                    val title = rows.getString("title")
                    if (number != null || title.contains(term, ignoreCase = true)) {
                        val id = rows.getLong("id")
                        add(mapOf("id" to id, "identifier" to taskIdentifier(id, rows.getString("identifier_prefix")),
                            "title" to title, "status" to rows.getString("status")))
                    }
                }
            }
        }
    }

    private fun matchingTasks(user: Member, filter: TaskFilter): List<Task> {
        val args = mutableListOf<Any>()
        val number = numberCondition(filter.search)
        val assigned = "t.id IN (SELECT task_id FROM assignments WHERE volunteer_id=?)"
        val hasAssignments = "EXISTS (SELECT 1 FROM assignments a WHERE a.task_id=t.id)"
        val clauses = buildList {
            fun where(sql: String, vararg values: Any) {
                add(sql)
                args.addAll(values)
            }
            for (condition in listOfNotNull(participantVisibility(user, number != null), number)) {
                where(condition.sql, *condition.args.toTypedArray())
            }
            filter.teamId?.let { where("t.id IN (SELECT task_id FROM work_team_tasks WHERE team_id=?)", it) }
            if (filter.currentShift) {
                if (filter.teamId != null) {
                    where("""(t.status!='done' OR NOT EXISTS (SELECT 1 FROM work_team_tasks w
                        WHERE w.team_id=? AND w.task_id=t.id AND w.closed_generation=t.generation))""", filter.teamId)
                } else {
                    // Shared work leaves the common board once every linked team has closed it.
                    where("""(t.status!='done' OR NOT EXISTS (SELECT 1 FROM work_team_tasks w WHERE w.task_id=t.id)
                        OR EXISTS (SELECT 1 FROM work_team_tasks w WHERE w.task_id=t.id
                            AND w.closed_generation IS NOT t.generation))""")
                }
            }
            filter.hallId?.let { where("t.hall_id=?", it) }
            if (filter.status.isNotEmpty()) where("t.status=?", filter.status)
            if (filter.blockedOnly || filter.questionsOnly) {
                val blocking = if (filter.blockedOnly) " AND blocking=1" else ""
                where("t.id IN (SELECT task_id FROM questions WHERE $ACTIVE_QUESTIONS$blocking)")
            }
            when (filter.assignment) {
                AssignmentFilter.ANY -> Unit
                AssignmentFilter.FREE -> where("t.status IN ('queued','in_progress') AND t.claimed_by IS NULL AND t.assigned_by IS NULL AND NOT $hasAssignments")
                AssignmentFilter.ASSIGNED -> where("(t.claimed_by IS NOT NULL OR t.assigned_by IS NOT NULL OR $hasAssignments)")
                AssignmentFilter.WAITING -> where("t.status='queued' AND $hasAssignments")
            }
            when (filter.scope) {
                TaskScope.HOME -> user.profile.homeHallId?.let { where("t.hall_id=?", it) }
                TaskScope.WATCHING -> where("t.id IN (SELECT task_id FROM task_watchers WHERE user_id=?)", user.id)
                TaskScope.CREATED -> where("t.author_id=?", user.id)
                TaskScope.ASSIGNED -> where("(t.claimed_by=? OR $assigned)", user.id, user.id)
                TaskScope.MINE -> where("(t.claimed_by=? OR t.assigned_by=? OR t.author_id=? OR $assigned)",
                    user.id, user.id, user.id, user.id)
                TaskScope.ALL, TaskScope.HALL -> Unit
            }
        }
        val where = if (clauses.isEmpty()) "" else clauses.joinToString(" AND ", " WHERE ")
        return db.all("SELECT t.* FROM tasks t$where", *args.toTypedArray())
            .map(Task::fromRow).filter { task ->
                (!filter.explicitTag || filter.tagId in task.tagIds) &&
                    (number != null || filter.search.isEmpty() || "${task.title} ${task.description} ${task.id}".lowercase().contains(filter.search))
            }
    }

    fun detail(actor: Long, id: Long, discussions: Discussions): Data = db.access {
        val user = domain.actor(actor)
        val task = domain.rawTask(id)
        val visibility = participantVisibility(user, byId = true)
        val visibleLink = visibility?.let { " AND ${it.sql}" }.orEmpty()
        val siblings = db.all("SELECT t.* FROM tasks t WHERE t.group_id=?$visibleLink ORDER BY t.hall_id,t.id",
            *(listOf(task.groupId) + visibility?.args.orEmpty()).toTypedArray()).map(Task::fromRow)
        if (siblings.none { it.id == id }) fail(403, "Задача недоступна.")
        val visible = summaries(siblings)
        val crossHall = domain.crossHallEnabled()
        val history = db.all("""SELECT a.id,a.actor_id AS actorId,a.event,a.data,a.created_at AS createdAt,
                ${taskIdentifierSql("t")} AS linkedIdentifier FROM audit a
                LEFT JOIN tasks t ON t.id=coalesce(json_extract(a.data,'$.sourceTaskId'),json_extract(a.data,'$.targetTaskId'))$visibleLink
                WHERE a.task_id=? ORDER BY a.id DESC""", *(visibility?.args.orEmpty() + id).toTypedArray()
        ).map { entry ->
            val data = decode(entry.string("data")).objectOrEmpty()
            val identifier = entry["linkedIdentifier"]
            val link = when {
                identifier == null -> emptyMap()
                "sourceTaskId" in data -> mapOf("sourceTaskIdentifier" to identifier)
                "targetTaskId" in data -> mapOf("targetTaskIdentifier" to identifier)
                else -> emptyMap()
            }
            (entry - "linkedIdentifier") + ("data" to data + link)
        }
        val source = hallDescriptionSource(task.description)
        response(visible.first { it.task.id == id }, user, crossHall) + mapOf(
            "watching" to TaskWatchers(domain).watching(actor, id),
            "subscriberIds" to TaskWatchers(domain).subscribers(task),
            "questions" to discussions.forTask(user, id),
            "history" to history,
            "textVersion" to task.textVersion,
            "descriptionSource" to source,
            "editableDescription" to if (source == null) task.description else task.description.dropLast(source.length + 2),
            "completion" to if (task.status == TaskStatus.DONE) completion(history) else null,
            "siblings" to visible.map { response(it, user, crossHall) },
        ) + domain.teamInbox.authorSummary(user, task)
    }

    private fun completion(history: List<Data>): Data? {
        for (entry in history) {
            val kind = when (entry["event"]) {
                "Задача выполнена", "completed", "task_completed", "done" -> "completed"
                "Статус исправлен" -> if (entry["data"].objectOrEmpty()["to"] == TaskStatus.DONE.code) "corrected" else return null
                else -> continue
            }
            return mapOf("kind" to kind, "actorId" to entry["actorId"], "createdAt" to entry["createdAt"])
        }
        return null
    }

    fun response(summary: TaskSummary, user: Member, crossHall: Boolean): Data {
        val task = summary.task
        val actor = user.id
        val allowed = domain.canWork(user, task, crossHall)
        val free = allowed && task.isUnassigned(summary.assignments.isNotEmpty())
        val canSetStatus = allowed && domain.canModify(user, task)
        val canModify = canSetStatus && !task.status.isTerminal
        return summary.toResponse() + mapOf(
            "canWork" to allowed,
            "canClaim" to free,
            "canAssign" to (free && (user.isAdmin || user.isManager)),
            "canReassign" to (allowed && domain.ownsActiveAssignment(user, task)),
            "canComplete" to (allowed && task.status == TaskStatus.IN_PROGRESS &&
                (task.claimedBy == actor || (user.isVolunteer && summary.assignments.any { it.volunteerId == actor }))),
            "canReset" to canModify,
            "canSetStatus" to canSetStatus,
            "canEditText" to canSetStatus,
            "canEditOptions" to canModify,
        )
    }
}
