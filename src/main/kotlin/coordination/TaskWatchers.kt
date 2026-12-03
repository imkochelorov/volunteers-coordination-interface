package coordination

internal class TaskWatchers(private val domain: Domain) {
    private val db = domain.db

    fun watching(actor: Long, task: Long): Boolean =
        db.one("SELECT 1 FROM task_watchers WHERE task_id=? AND user_id=?", task, actor) != null

    private val loginMention = Regex("""(?<![\w@.+-])@([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)""")

    fun mentioned(body: String): List<Member> {
        val logins = loginMention.findAll(body).map { it.groupValues[1] }.toSet()
        if (logins.isEmpty()) return emptyList()
        return db.all("SELECT id FROM users WHERE active=1 AND login IN (SELECT value FROM json_each(?))",
            json(logins)).map { domain.user(it.requiredLong("id")) }
    }

    fun subscribeNewMentions(task: Long, before: String, after: String) {
        if ('@' !in after) return
        val old = mentioned(before).mapTo(mutableSetOf()) { it.id }
        for (person in mentioned(after)) {
            if (person.id !in old && (person.profile.hasWebAccess || domain.assigned(task, person.id) ||
                    domain.rawTask(task).authorId == person.id)) set(person.id, task, true)
        }
    }

    fun subscribers(task: Task): List<Long> = db.all("""SELECT w.user_id FROM task_watchers w
        JOIN users u ON u.id=w.user_id WHERE w.task_id=? AND u.active=1 AND
        (EXISTS (SELECT 1 FROM json_each(u.roles) WHERE value IN ('admin','manager','organizer'))
        OR u.id=? OR EXISTS (SELECT 1 FROM assignments a WHERE a.task_id=w.task_id AND a.volunteer_id=u.id))
        ORDER BY u.name,u.id""", task.id, task.authorId).map { it.requiredLong("user_id") }

    fun manage(actor: Long, task: Long, target: Long, watching: Boolean): Data {
        if (actor == target) return set(actor, task, watching)
        domain.organizer(actor)
        domain.read(domain.actor(actor), task)
        return set(target, task, watching)
    }

    fun set(actor: Long, task: Long, watching: Boolean) = db.transaction {
        val user = domain.actor(actor)
        domain.rawTask(task)
        domain.read(user, task)
        if (watching) db.execute("INSERT OR IGNORE INTO task_watchers(task_id,user_id) VALUES (?,?)", task, actor)
        else db.execute("DELETE FROM task_watchers WHERE task_id=? AND user_id=?", task, actor)
        mapOf("watching" to watching)
    }
}
