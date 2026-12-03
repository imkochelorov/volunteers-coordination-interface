package coordination

import java.text.Normalizer
import java.util.Locale

private val teamWhitespace = Regex("(?U)\\s+")

private fun teamName(raw: Any?): String {
    if (raw !is String) fail(400, "Введите название команды.")
    val name = Normalizer.normalize(raw, Normalizer.Form.NFC).replace(teamWhitespace, " ").trim()
    if (name.isEmpty() || name.codePointCount(0, name.length) > 80 ||
        name.codePoints().anyMatch { Character.isISOControl(it) || it in 0xD800..0xDFFF }) {
        fail(400, "Введите название команды длиной до 80 символов.")
    }
    return name
}

internal class Teams(private val domain: Domain) {
    private val db get() = domain.db
    private val teamQuery = """SELECT t.id,t.name,t.owner_id,t.version,k.prefix FROM work_teams t
        JOIN task_team_keys k ON k.team_id=t.id"""

    fun requireTeam(teamId: Long): Data = db.one("$teamQuery WHERE t.id=?", teamId)
        ?: fail(404, "Команда не найдена.")

    private fun canManage(user: Member, team: Data) =
        user.profile.active && (user.isAdmin || user.isManager && team.longOrNull("owner_id") == user.id)

    fun requireManage(user: Member, teamId: Long): Data = requireTeam(teamId).also {
        if (!canManage(user, it)) fail(403, "Команду может изменить её менеджер или администратор.")
    }

    private fun summary(user: Member, team: Data): Data = mapOf(
        "id" to team.requiredLong("id"), "name" to team.string("name"), "prefix" to team.string("prefix"),
        "version" to team.requiredLong("version"), "canManage" to canManage(user, team),
    )

    fun list(user: Member): List<Data> = db.all("$teamQuery ORDER BY t.sort_order,t.id")
        .map { summary(user, it) }

    private fun taskIds(team: Long, curatedOnly: Boolean = false): Set<Long> {
        val filter = if (curatedOnly) "AND curated=1" else ""
        return db.all("SELECT task_id FROM work_team_tasks WHERE team_id=? $filter ORDER BY task_id", team)
            .mapTo(linkedSetOf()) { it.requiredLong("task_id") }
    }

    private fun visibleVolunteers(user: Member, candidateQuery: String, arg: Any): Set<Long> {
        if (!user.isAdmin && !user.isManager) return emptySet()
        val managerFilter = if (user.isAdmin) "" else "AND manager_id=?"
        val args = if (user.isAdmin) arrayOf(arg) else arrayOf(arg, user.id)
        return db.all("""SELECT id FROM users WHERE id IN ($candidateQuery) AND active=1 $managerFilter
            AND EXISTS (SELECT 1 FROM json_each(roles) WHERE value='volunteer') ORDER BY id""", *args)
            .mapTo(linkedSetOf()) { it.requiredLong("id") }
    }

    private fun memberIds(user: Member, team: Long) =
        visibleVolunteers(user, "SELECT user_id FROM work_team_members WHERE team_id=?", team)

    fun detail(user: Member, teamId: Long): Data = summary(user, requireTeam(teamId)) +
        mapOf("taskIds" to taskIds(teamId).toList(), "curatedTaskIds" to taskIds(teamId, true).toList(), "volunteerIds" to memberIds(user, teamId).toList())

    fun closeShift(teamId: Long): Int = db.execute("""UPDATE work_team_tasks AS w SET closed_generation=t.generation
        FROM tasks AS t WHERE w.team_id=? AND t.id=w.task_id AND t.status='done'
        AND w.closed_generation IS NOT t.generation""", teamId)

    private fun requestedIds(body: Data, key: String): Set<Long>? {
        if (key !in body) return null
        if (body[key] == null) fail(400, "Передайте список идентификаторов.")
        return ids(body[key]).toSet()
    }

    private fun requireVersion(team: Data, body: Data) {
        if (team.requiredLong("version") != id(body["version"])) fail(409, "Команда изменилась. Обновите её данные.")
    }

    fun save(user: Member, teamId: Long?, body: Data): Long {
        val existing = teamId?.let { requireManage(user, it) }
        if (existing != null) requireVersion(existing, body)
        val name = teamName(body["name"])
        val key = Normalizer.normalize(name, Normalizer.Form.NFKC).uppercase(Locale.ROOT).lowercase(Locale.ROOT)
        if (db.one("SELECT id FROM work_teams WHERE name_key=? AND id!=?", key, teamId ?: 0L) != null) {
            fail(409, "Команда с таким названием уже есть.")
        }
        if ("curatedTaskIds" in body && "taskIds" in body) fail(400, "Передайте один список задач.")
        val explicit = "curatedTaskIds" in body
        val tasks = requestedIds(body, if (explicit) "curatedTaskIds" else "taskIds")
        val people = requestedIds(body, "volunteerIds")
        if (tasks != null && db.one("SELECT COUNT(*) AS n FROM tasks WHERE id IN (SELECT value FROM json_each(?))",
                json(tasks))!!.requiredLong("n") != tasks.size.toLong()) {
            fail(400, "Выберите существующие задачи.")
        }
        if (people != null && visibleVolunteers(user, "SELECT value FROM json_each(?)", json(people)) != people) {
            fail(403, "Можно выбрать только активных волонтёров доступного пула.")
        }
        val team = teamId ?: db.insert("INSERT INTO work_teams(name,name_key,owner_id) VALUES (?,?,?)", name, key, user.id)
        if (teamId == null) db.reserveTeamPrefix(team, name)
        if (tasks != null) {
            val effectiveBefore = taskIds(team)
            val before = taskIds(team, curatedOnly = true)
            // A legacy editor submits all effective links. Keeping an implied entry in that snapshot
            // must not silently turn a manager's temporary choice into permanent curation.
            val selected = if (explicit) tasks else tasks - (effectiveBefore - before)
            val added = selected - before
            val removed = before - selected
            if (added.isNotEmpty()) db.execute("""INSERT INTO work_team_tasks(team_id,task_id,curated)
                SELECT ?,value,1 FROM json_each(?) WHERE true
                ON CONFLICT(team_id,task_id) DO UPDATE SET curated=1""", team, json(added))
            if (removed.isNotEmpty()) {
                db.execute("UPDATE work_team_tasks SET curated=0 WHERE team_id=? AND task_id IN (SELECT value FROM json_each(?))",
                    team, json(removed))
                db.execute("""DELETE FROM work_team_tasks WHERE team_id=? AND task_id IN (SELECT value FROM json_each(?))
                    AND NOT EXISTS (SELECT 1 FROM team_intake_claims c WHERE c.team_id=work_team_tasks.team_id
                    AND c.task_id=work_team_tasks.task_id)""", team, json(removed))
                reopenOrphans(removed)
            }
            val effectiveAfter = taskIds(team)
            for (id in effectiveAfter - effectiveBefore) domain.record(id, user.id, "Изменены команды задачи", mapOf("addedTeamNames" to listOf(name)))
            for (id in effectiveBefore - effectiveAfter) domain.record(id, user.id, "Изменены команды задачи", mapOf("removedTeamNames" to listOf(name)))
        }
        if (people != null) replaceLinks("work_team_members", "user_id", team, memberIds(user, team), people)
        if (existing != null) db.execute("UPDATE work_teams SET name=?,name_key=?,version=version+1 WHERE id=?", name, key, team)
        return team
    }

    private fun replaceLinks(table: String, column: String, team: Long, visible: Set<Long>, selected: Set<Long>): Set<Long> {
        val removed = visible - selected
        val added = selected - visible
        if (removed.isNotEmpty()) db.execute(
            "DELETE FROM $table WHERE team_id=? AND $column IN (SELECT value FROM json_each(?))", team, json(removed),
        )
        if (added.isNotEmpty()) db.execute(
            "INSERT INTO $table(team_id,$column) SELECT ?,value FROM json_each(?)", team, json(added),
        )
        return removed
    }

    private fun reopenOrphans(candidates: Set<Long>) {
        if (candidates.isEmpty()) return
        val orphans = db.all("""SELECT id FROM tasks t WHERE id IN (SELECT value FROM json_each(?))
            AND status IN ('queued','in_progress') AND NOT EXISTS
            (SELECT 1 FROM work_team_tasks w WHERE w.task_id=t.id)""", json(candidates)).map { it.requiredLong("id") }
        if (orphans.isEmpty()) return
        val ids = json(orphans)
        db.execute("""INSERT INTO team_intake(task_id) SELECT value FROM json_each(?) WHERE true
            ON CONFLICT(task_id) DO UPDATE SET round=round+1""", ids)
        db.execute("DELETE FROM team_intake_reviews WHERE task_id IN (SELECT value FROM json_each(?))", ids)
    }

    fun delete(user: Member, teamId: Long, body: Data) {
        val team = requireManage(user, teamId)
        requireVersion(team, body)
        val removed = taskIds(teamId)
        // Invalidate editors that included this team. A manager losing their only selected
        // destination gets the still-active task back even if a different manager continues.
        db.execute("""UPDATE team_intake SET round=round+1 WHERE task_id IN
            (SELECT task_id FROM team_intake_claims WHERE team_id=?)""", teamId)
        db.execute("""DELETE FROM team_intake_reviews WHERE (task_id,manager_id) IN (
            SELECT c.task_id,c.manager_id FROM team_intake_claims c JOIN tasks t ON t.id=c.task_id
            WHERE c.team_id=? AND t.status IN ('queued','in_progress') AND NOT EXISTS (
            SELECT 1 FROM team_intake_claims other WHERE other.task_id=c.task_id
            AND other.manager_id=c.manager_id AND other.team_id!=c.team_id))""", teamId)
        db.execute("DELETE FROM work_teams WHERE id=?", teamId)
        reopenOrphans(removed)
        for (id in removed) domain.record(id, user.id, "Изменены команды задачи", mapOf("removedTeamNames" to listOf(team.string("name"))))
    }
}
