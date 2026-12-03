package coordination

/** Commits status, assignments, history, and outgoing updates together. */
internal class TaskWorkflow(private val domain: Domain) {
    private val db get() = domain.db
    private val taskQueries = domain.taskQueries

    private fun recordProgress(task: Long, actor: Long, event: String, data: Data = emptyMap(),
                               removed: Collection<Long> = emptyList(), receivesCard: Collection<Long> = emptyList()): Long {
        val entry = domain.record(task, actor, event, data, removed, receivesCard)
        db.execute("""INSERT OR IGNORE INTO notifications(user_id,task_id,event_key,text,created_at)
            SELECT u.id,t.id,?,? || ' · ' || t.title,? FROM tasks t JOIN users u ON u.id IN (
                SELECT t.author_id UNION SELECT t.assigned_by UNION SELECT t.claimed_by UNION
                SELECT a.volunteer_id FROM assignments a WHERE a.task_id=t.id)
            WHERE t.id=? AND u.id!=? AND u.active=1""", "progress:$entry",
            data["to"]?.let { "$event: ${telegramTaskStatuses[it]}" } ?: event, stamp(), task, actor)
        return entry
    }

    fun createTask(actor: Long, draft: TaskDraft): List<Data> = db.transaction {
        val user = domain.actor(actor)
        val priority = draft.options.priority ?: TaskPriority.NORMAL
        val strong = draft.options.needsStrongVolunteers ?: false
        val target = draft.options.volunteerTarget.orEmpty()
        val (title, description) = draft
        val tags = domain.tags().associateBy { it.requiredLong("id") }
        val selected = draft.tagIds
        if (!tags.keys.containsAll(selected)) fail(400, "Неизвестный общий тег.")
        val taggedHalls = selected.filter { tags[it]?.string("kind") == "hall" }
        val allHalls = if (draft.allHalls) {
            tags.values.filter { it.string("kind") == "hall" }.map { it.requiredLong("id") }
        } else emptyList()
        val halls = (draft.hallIds + taggedHalls + allHalls).distinct()
        if (halls.any { tags[it]?.string("kind") != "hall" }) fail(400, "Выберите существующие холлы.")
        val directions = selected.filterNot { tags[it]?.string("kind") == "hall" }
        val selectedTeams = json(draft.teamIds)
        if (draft.teamIds.isNotEmpty()) {
            val touched = db.execute("UPDATE work_teams SET version=version+1 WHERE id IN (SELECT value FROM json_each(?))",
                selectedTeams)
            if (touched != draft.teamIds.size) fail(404, "Одна из выбранных команд не найдена.")
        }
        val now = stamp()
        val group = db.insert("INSERT INTO task_groups(title,description,author_id,created_at) VALUES (?,?,?,?)", title, description, actor, now)
        val destinations: List<Long?> = if (halls.isEmpty()) listOf(null) else halls
        for (hall in destinations) {
            db.insert("""INSERT INTO tasks(group_id,title,description,author_id,hall_id,tag_ids,status,created_at,updated_at,priority,needs_strong_volunteers,volunteer_target)
                VALUES (?,?,?,?,?,?,'queued',?,?,?,?,?)""", group, title, description, actor, hall,
                json(directions + listOfNotNull(hall)), now, now, priority.code, if (strong) 1 else 0, target)
        }
        if (draft.teamIds.isEmpty()) {
            db.execute("INSERT INTO team_intake(task_id) SELECT id FROM tasks WHERE group_id=?", group)
        } else {
            db.execute("""INSERT INTO work_team_tasks(team_id,task_id)
                SELECT team.id,t.id FROM work_teams team CROSS JOIN tasks t
                WHERE team.id IN (SELECT value FROM json_each(?)) AND t.group_id=? ORDER BY team.id""", selectedTeams, group)
        }
        val crossHall = domain.crossHallEnabled()
        val tasks = db.all("SELECT * FROM tasks WHERE group_id=? ORDER BY id", group).map(Task::fromRow)
        for (task in tasks) {
            TaskWatchers(domain).subscribeNewMentions(task.id, "", description)
            domain.record(task.id, actor, "Задача опубликована", mapOf("groupId" to group, "hallId" to task.hallId))
        }
        taskQueries.summaries(tasks).map { taskQueries.response(it, user, crossHall) }
    }

    fun updateTaskOptions(actor: Long, id: Long, options: TaskOptions): Data = db.transaction {
        val user = domain.organizer(actor)
        val current = domain.rawTask(id)
        domain.requireWorkAccess(user, current)
        domain.active(current)
        if (!domain.canModify(user, current)) fail(403, "Изменить задачу может автор, участник или администратор.")
        val priority = options.priority ?: current.priority
        val strong = options.needsStrongVolunteers ?: current.needsStrongVolunteers
        val target = options.volunteerTarget ?: current.volunteerTarget
        if (priority != current.priority || strong != current.needsStrongVolunteers || target != current.volunteerTarget) {
            db.execute("UPDATE tasks SET priority=?,needs_strong_volunteers=?,volunteer_target=? WHERE id=?",
                priority.code, if (strong) 1 else 0, target, id)
            recordProgress(id, actor, "Изменены приоритет и требования",
                mapOf("priority" to priority.code, "needsStrongVolunteers" to strong, "volunteerTarget" to target))
            domain.refresh(id)
        }
        domain.task(actor, id)
    }

    private fun requireUnassigned(task: Task) {
        if (!task.isUnassigned(domain.assignees(task.id).isNotEmpty())) {
            fail(409, "Задача уже взята или назначена. Обновите список задач.")
        }
    }
    fun claim(actor: Long, id: Long): Data = db.transaction {
        val task = domain.rawTask(id)
        domain.requireWorkAccess(domain.organizer(actor), task)
        domain.active(task)
        requireUnassigned(task)
        db.execute("UPDATE tasks SET claimed_by=?,status='in_progress',generation=generation+? WHERE id=?",
            actor, if (task.status == TaskStatus.IN_PROGRESS) 1 else 0, id)
        recordProgress(id, actor, "Задача взята в работу")
        domain.refresh(id)
        domain.task(actor, id)
    }
    fun assign(actor: Long, id: Long, selection: AssignmentSelection): Data = db.transaction {
        val task = domain.rawTask(id)
        domain.requireWorkAccess(domain.manager(actor), task)
        domain.active(task)
        requireUnassigned(task)
        val volunteers = domain.pool.recipients(actor, selection)
        if (volunteers.isEmpty()) fail(400, "Не выбраны волонтёры.")
        db.execute("UPDATE tasks SET assigned_by=?,generation=generation+1 WHERE id=?", actor, id)
        for (volunteer in volunteers) db.execute("INSERT INTO assignments(task_id,volunteer_id) VALUES (?,?)", id, volunteer)
        recordProgress(id, actor, "Волонтёры назначены", mapOf("volunteerIds" to volunteers), receivesCard = volunteers)
        domain.refresh(id)
        domain.task(actor, id)
    }

    fun reassign(actor: Long, id: Long, generation: Long, desired: Set<Long>): Data = db.transaction {
        val manager = domain.manager(actor)
        val task = domain.rawTask(id)
        val previous = editableTeam(manager, task, generation)
        val added = desired - previous
        val removed = previous - desired
        if (added.isNotEmpty() || removed.isNotEmpty()) {
            validateAdditions(actor, added)
            changeTeam(task, actor, previous, added, removed)
            recordProgress(id, actor, "Изменён состав исполнителей", mapOf("addedVolunteerIds" to added, "removedVolunteerIds" to removed), removed, added)
        }
        domain.task(actor, id)
    }

    fun transfer(actor: Long, sourceId: Long, generation: Long, volunteer: Long, targetId: Long, targetGeneration: Long): Data = db.transaction {
        val manager = domain.manager(actor)
        if (sourceId == targetId) fail(400, "Выберите другую задачу для перевода.")
        val source = domain.rawTask(sourceId)
        val sourceTeam = editableTeam(manager, source, generation)
        if (volunteer !in sourceTeam) fail(409, "Волонтёр уже не назначен на исходную задачу.")
        val target = domain.rawTask(targetId)
        val targetTeam = editableTeam(manager, target, targetGeneration, allowFree = true)
        if (volunteer in targetTeam) fail(409, "Волонтёр уже назначен на выбранную задачу.")
        val moving = setOf(volunteer)
        validateAdditions(actor, moving)
        changeTeam(source, actor, sourceTeam, emptySet(), moving)
        changeTeam(target, actor, targetTeam, moving, emptySet())
        recordProgress(sourceId, actor, "Волонтёр переведён на другую задачу", mapOf("volunteerId" to volunteer, "targetTaskId" to targetId), removed = moving)
        recordProgress(targetId, actor, "Волонтёр переведён с другой задачи", mapOf("volunteerId" to volunteer, "sourceTaskId" to sourceId), receivesCard = moving)
        mapOf("source" to domain.task(actor, sourceId), "target" to domain.task(actor, targetId))
    }

    private fun editableTeam(manager: Member, task: Task, generation: Long, allowFree: Boolean = false): Set<Long> {
        domain.requireWorkAccess(manager, task)
        domain.active(task, generation)
        if (task.claimedBy != null) fail(409, "Организатор взял эту задачу в работу лично.")
        val team = domain.assignees(task.id).toSet()
        if (allowFree && task.isUnassigned(team.isNotEmpty())) return team
        if (task.assignedBy == null) fail(409, "У задачи нет назначенной команды.")
        if (!domain.ownsActiveAssignment(manager, task)) fail(403, "Состав команды может изменить назначивший её менеджер.")
        return team
    }

    private fun validateAdditions(actor: Long, people: Set<Long>) {
        if (people.isNotEmpty()) domain.pool.recipients(actor, AssignmentSelection(SelectionMode.MANUAL, people, emptySet()))
    }

    private fun changeTeam(task: Task, actor: Long, previous: Set<Long>, added: Set<Long>, removed: Set<Long>) {
        // A corrected in-progress task can be staffed before anyone has accepted it.
        val acceptedSql = "SELECT 1 FROM assignments WHERE task_id=? AND accepted_at IS NOT NULL LIMIT 1"
        val manuallyInProgress = task.status == TaskStatus.IN_PROGRESS && db.one(acceptedSql, task.id) == null
        for (person in removed) db.execute("DELETE FROM assignments WHERE task_id=? AND volunteer_id=?", task.id, person)
        for (person in added) db.execute("INSERT INTO assignments(task_id,volunteer_id) VALUES(?,?)", task.id, person)
        val stillAssigned = previous.size - removed.size + added.size > 0
        val accepted = db.one(acceptedSql, task.id) != null
        val status = if (accepted || manuallyInProgress) TaskStatus.IN_PROGRESS else TaskStatus.QUEUED
        db.execute("UPDATE tasks SET assigned_by=?,status=?,generation=generation+1 WHERE id=?", actor.takeIf { stillAssigned }, status.code, task.id)
        db.execute("DELETE FROM telegram_state WHERE task_id=?", task.id)
        domain.refresh(task.id, removed.toList())
    }

    fun accept(actor: Long, id: Long, generation: Long): Unit = db.transaction {
        val volunteer = domain.actor(actor)
        if (!volunteer.isVolunteer) fail(403, "Назначение доступно волонтёру.")
        domain.active(domain.rawTask(id), generation)
        val row = db.one("SELECT accepted_at FROM assignments WHERE task_id=? AND volunteer_id=?", id, actor)
            ?: fail(403, "Вы не назначены на эту задачу.")
        if (row["accepted_at"] == null) {
            db.execute("UPDATE assignments SET accepted_at=? WHERE task_id=? AND volunteer_id=?", stamp(), id, actor)
            db.execute("UPDATE tasks SET status='in_progress' WHERE id=?", id)
            recordProgress(id, actor, "Волонтёр начал выполнение")
            domain.refresh(id)
        }
    }
    fun complete(actor: Long, id: Long, generation: Long? = null): Unit = db.transaction {
        val user = domain.actor(actor)
        val task = domain.rawTask(id)
        domain.active(task, generation)
        if (actor != task.claimedBy && (!user.isVolunteer || !domain.assigned(id, actor))) {
            fail(403, "Завершить задачу может её исполнитель.")
        }
        if (generation == null && user.profile.hasWebAccess) domain.requireWorkAccess(user, task)
        if (task.status != TaskStatus.IN_PROGRESS) fail(409, "Сначала возьмите задачу в работу.")
        // A claimant can lose web access while the task is still in progress.
        if (actor == task.claimedBy && !user.profile.hasWebAccess && !domain.assigned(id, actor))
            fail(403, "Ваша роль изменилась. Завершить задачу может действующий исполнитель.")
        db.execute("UPDATE tasks SET status='done' WHERE id=?", id)
        db.execute("DELETE FROM telegram_state WHERE task_id=?", id)
        recordProgress(id, actor, "Задача выполнена")
        domain.refresh(id)
    }
    fun editText(actor: Long, id: Long, input: Data): Unit = db.transaction {
        val task = domain.rawTask(id)
        val user = domain.organizer(actor)
        domain.requireWorkAccess(user, task)
        if (!domain.canModify(user, task)) fail(403, "Изменить текст может автор, ответственный или администратор.")
        if (id(input["expectedTextVersion"]) != task.textVersion) fail(409, "Текст задачи изменился. Обновите задачу.")
        val title = text(input["title"], "Название", 250)
        val suffix = hallDescriptionSource(task.description)?.let { "\n\n$it" }.orEmpty()
        val body = text(input["description"], "Описание", 15000 - suffix.length, required = false)
        val description = body + suffix
        if (suffix.isEmpty() && hallDescriptionSource(body) != null) {
            fail(400, "Источник проверки указывается при создании поручения.")
        }
        val reason = text(input["reason"] ?: "", "Комментарий", 2000, required = false)
        val fields = buildList {
            if (title != task.title) add("title")
            if (description != task.description) add("description")
        }
        if (fields.isEmpty()) return@transaction
        db.execute("UPDATE tasks SET title=?,description=?,text_version=text_version+1 WHERE id=?", title, description, id)
        TaskWatchers(domain).subscribeNewMentions(id, task.description, description)
        recordProgress(id, actor, "Изменён текст задачи", buildMap {
            put("fields", fields)
            if (reason.isNotEmpty()) put("reason", reason)
        })
        domain.refresh(id)
    }

    fun setStatus(actor: Long, id: Long, destination: TaskStatus, expected: TaskStatus, generation: Long, reason: String): Unit = db.transaction {
        val user = domain.organizer(actor)
        val task = domain.rawTask(id)
        domain.requireWorkAccess(user, task)
        if (!domain.canModify(user, task)) fail(403, "Исправить статус может автор, ответственный или администратор.")
        if (task.status != expected || task.generation != generation) {
            fail(409, "Статус или состав исполнителей изменился. Обновите задачу.")
        }
        if (task.status == destination) return@transaction
        val claimant = task.claimedBy?.takeUnless { person ->
            destination == TaskStatus.QUEUED || destination == TaskStatus.IN_PROGRESS && domain.user(person).let {
                !it.profile.active || !domain.canWork(it, task)
            }
        }
        if (destination == TaskStatus.QUEUED) {
            db.execute("UPDATE assignments SET accepted_at=NULL WHERE task_id=? AND accepted_at IS NOT NULL", id)
        }
        db.execute("UPDATE tasks SET status=?,claimed_by=?,generation=generation+1 WHERE id=?", destination.code, claimant, id)
        if (task.status.isTerminal && !destination.isTerminal) {
            db.execute("""INSERT OR IGNORE INTO team_intake(task_id)
                SELECT ? WHERE NOT EXISTS (SELECT 1 FROM work_team_tasks WHERE task_id=?)""", id, id)
        }
        db.execute("DELETE FROM telegram_state WHERE task_id=?", id)
        recordProgress(id, actor, "Статус исправлен", buildMap {
            put("from", task.status.code)
            put("to", destination.code)
            if (reason.isNotEmpty()) put("reason", reason)
            if (task.claimedBy != claimant) put("previousClaimedBy", task.claimedBy)
        })
        domain.refresh(id)
    }

    fun reset(actor: Long, id: Long, reason: String): Data =
        leaveWorkflow(actor, id, reason, TaskStatus.QUEUED)

    fun cancel(actor: Long, id: Long, reason: String): Data =
        leaveWorkflow(actor, id, reason, TaskStatus.CANCELLED)

    private fun leaveWorkflow(actor: Long, id: Long, reason: String, destination: TaskStatus): Data = db.transaction {
        val reset = destination == TaskStatus.QUEUED
        val user = domain.organizer(actor)
        val task = domain.rawTask(id)
        domain.requireWorkAccess(user, task)
        domain.active(task)
        if (!domain.canModify(user, task)) fail(403, "Изменить задачу может автор, участник или администратор.")
        val previous = domain.assignees(id)
        db.execute("DELETE FROM telegram_state WHERE task_id=?", id)
        if (reset) db.execute("DELETE FROM assignments WHERE task_id=?", id)
        db.execute("UPDATE tasks SET status=?,claimed_by=?,assigned_by=?,generation=generation+1 WHERE id=?",
            destination.code, task.claimedBy.takeUnless { reset }, task.assignedBy.takeUnless { reset }, id)
        recordProgress(id, actor, if (reset) "Задача возвращена в очередь" else "Задача отменена",
            mapOf("reason" to reason, "previousVolunteerIds" to previous), removed = if (reset) previous else emptyList())
        domain.refresh(id, previous)
        domain.task(actor, id)
    }
}
