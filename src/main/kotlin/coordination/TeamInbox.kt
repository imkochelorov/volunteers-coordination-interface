package coordination

internal class TeamInbox(private val domain: Domain) {
    private val db get() = domain.db
    private val personalReviews = """FROM team_intake i JOIN tasks t ON t.id=i.task_id
        LEFT JOIN team_intake_reviews r ON r.task_id=i.task_id AND r.manager_id=?
        WHERE t.status IN ('queued','in_progress')"""

    fun pendingCount(user: Member): Long =
        db.one("SELECT count(*) AS n $personalReviews AND r.decision IS NULL", user.id)!!.requiredLong("n")

    fun authorSummary(user: Member, task: Task): Data {
        if (user.id != task.authorId || db.one("SELECT 1 FROM team_intake WHERE task_id=?", task.id) == null) return emptyMap()
        val totals = db.one("""SELECT count(*) AS total,
            count(CASE WHEN r.decision='take' THEN 1 END) AS accepted,
            count(CASE WHEN r.decision='reject' THEN 1 END) AS rejected,
            count(CASE WHEN r.decision IS NULL THEN 1 END) AS pending
            FROM users u LEFT JOIN team_intake_reviews r ON r.task_id=? AND r.manager_id=u.id
            WHERE u.active=1 AND EXISTS (SELECT 1 FROM json_each(u.roles) WHERE value IN ('manager','admin'))""", task.id)!!
        return mapOf("teamIntake" to totals)
    }

    fun list(user: Member, view: String): List<Data> {
        val condition = when (view) {
            "pending" -> "r.decision IS NULL"
            "reviewed" -> "r.decision IS NOT NULL"
            else -> fail(400, "Выберите новые или просмотренные задачи.")
        }
        val rows = db.all("""SELECT t.*,r.decision,i.round,coalesce(r.version,0) AS review_version
            $personalReviews AND $condition ORDER BY t.id DESC""", user.id)
        val byId = rows.associateBy { it.requiredLong("id") }
        val links = db.all("""SELECT w.task_id,w.team_id,w.curated,
            EXISTS (SELECT 1 FROM team_intake_claims c WHERE c.team_id=w.team_id AND c.task_id=w.task_id AND c.manager_id=?) AS mine,
            EXISTS (SELECT 1 FROM team_intake_claims c WHERE c.team_id=w.team_id AND c.task_id=w.task_id AND c.manager_id!=?) AS other
            FROM work_team_tasks w WHERE w.task_id IN (SELECT value FROM json_each(?)) ORDER BY w.team_id""",
            user.id, user.id, json(byId.keys)).groupBy { it.requiredLong("task_id") }
        val crossHall = domain.crossHallEnabled()
        return domain.taskSummaries(rows.map(Task::fromRow)).map { summary ->
            val row = byId.getValue(summary.task.id)
            val teams = links[summary.task.id].orEmpty()
            domain.taskQueries.response(summary, user, crossHall) + mapOf(
                "myReview" to row["decision"], "reviewVersion" to reviewVersion(row),
                "myTeamIds" to teams.filter { it.enabled("mine") }.map { it["team_id"] },
                "curatedTeamIds" to teams.filter { it.enabled("curated") }.map { it["team_id"] },
                "otherTeamIds" to teams.filter { it.enabled("curated") || it.enabled("other") }.map { it["team_id"] },
            )
        }
    }

    private fun reviewVersion(row: Data) = "${row.requiredLong("round")}:${row.requiredLong("review_version")}"

    private fun current(user: Member, taskId: Long) = db.one("""SELECT i.round,r.decision,coalesce(r.version,0) AS review_version
        FROM team_intake i LEFT JOIN team_intake_reviews r ON r.task_id=i.task_id AND r.manager_id=?
        WHERE i.task_id=?""", user.id, taskId) ?: fail(409, "Эта задача не поступала в общую очередь команд.")

    fun verifyReceipt(user: Member, taskId: Long, receipt: Data) {
        if (receipt["reviewVersion"] != reviewVersion(current(user, taskId))) staleReview()
    }

    private fun staleReview(): Nothing = fail(409, "Решение изменилось. Откройте свежие данные и проверьте команды.")

    fun review(user: Member, taskId: Long, decision: String, body: Data): Data = db.transaction {
        domain.active(domain.rawTask(taskId))
        val row = current(user, taskId)
        val version = reviewVersion(row)
        val previous = row["decision"] as? String
        val versioned = "reviewVersion" in body
        if (versioned && body["reviewVersion"] != version) staleReview()
        // Legacy clients may still confirm an initial choice or extend it. A reversal requires a current editor.
        if (!versioned && (row.requiredLong("round") != 1L || previous != null && previous != decision)) staleReview()
        val before = db.all("SELECT team_id FROM team_intake_claims WHERE task_id=? AND manager_id=? ORDER BY team_id",
            taskId, user.id).map { it.requiredLong("team_id") }.toSet()
        val selected = if (decision == "take") {
            val requested = teamIds(body["teamIds"]).toSet()
            if (requested.isEmpty()) fail(400, "Выберите хотя бы одну команду.")
            if (db.one("SELECT count(*) AS n FROM work_teams WHERE id IN (SELECT value FROM json_each(?))", json(requested))
                    !!.requiredLong("n") != requested.size.toLong()) fail(404, "Команда не найдена.")
            if (!versioned && row.requiredLong("review_version") > 1 && !before.containsAll(requested)) staleReview()
            if (versioned) requested else before + requested
        } else emptySet()
        if (decision == previous && selected == before) return@transaction mapOf("ok" to true, "reviewVersion" to version)

        db.execute("""INSERT INTO team_intake_reviews(task_id,manager_id,decision) VALUES (?,?,?)
            ON CONFLICT(task_id,manager_id) DO UPDATE SET decision=excluded.decision,version=version+1""", taskId, user.id, decision)
        val added = selected - before
        val removed = before - selected
        if (added.isNotEmpty()) db.execute("""INSERT INTO team_intake_claims(task_id,manager_id,team_id)
            SELECT ?,?,value FROM json_each(?)""", taskId, user.id, json(added))
        if (removed.isNotEmpty()) db.execute("""DELETE FROM team_intake_claims WHERE task_id=? AND manager_id=?
            AND team_id IN (SELECT value FROM json_each(?))""", taskId, user.id, json(removed))

        val routed = db.all("""SELECT id FROM work_teams t WHERE id IN (SELECT value FROM json_each(?))
            AND NOT EXISTS (SELECT 1 FROM work_team_tasks w WHERE w.team_id=t.id AND w.task_id=?)""", json(added), taskId)
            .map { it.requiredLong("id") }
        val unrouted = db.all("""SELECT team_id FROM work_team_tasks w WHERE task_id=? AND curated=0
            AND team_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS
            (SELECT 1 FROM team_intake_claims c WHERE c.task_id=w.task_id AND c.team_id=w.team_id)""", taskId, json(removed))
            .map { it.requiredLong("team_id") }
        if (routed.isNotEmpty()) db.execute("""INSERT INTO work_team_tasks(team_id,task_id,curated)
            SELECT value,?,0 FROM json_each(?) ORDER BY value""", taskId, json(routed))
        if (unrouted.isNotEmpty()) db.execute("DELETE FROM work_team_tasks WHERE task_id=? AND team_id IN (SELECT value FROM json_each(?))",
            taskId, json(unrouted))
        if (routed.isNotEmpty() || unrouted.isNotEmpty()) {
            db.execute("UPDATE work_teams SET version=version+1 WHERE id IN (SELECT value FROM json_each(?))", json(routed + unrouted))
            val names = db.all("SELECT id,name FROM work_teams WHERE id IN (SELECT value FROM json_each(?))",
                json(routed + unrouted)).associate { it.requiredLong("id") to it.string("name") }
            domain.record(taskId, user.id, "Изменены команды задачи", mapOf("addedTeamIds" to routed,
                "removedTeamIds" to unrouted, "addedTeamNames" to routed.map(names::getValue),
                "removedTeamNames" to unrouted.map(names::getValue)))
        }
        val newVersion = reviewVersion(current(user, taskId))
        // Personal answers stay outside the task's shared history, which only shows effective routing changes.
        db.execute("""INSERT INTO team_intake_history(task_id,manager_id,previous_decision,decision,previous_team_ids,team_ids,review_version,created_at)
            VALUES (?,?,?,?,?,?,?,?)""", taskId, user.id, previous, decision, if (previous == "take" && before.isEmpty()) null else json(before.sorted()),
            json(selected.sorted()), newVersion, stamp())
        mapOf("ok" to true, "reviewVersion" to newVersion)
    }
}
