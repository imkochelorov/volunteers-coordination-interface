package coordination

internal class DeliveryQueue(private val domain: Domain) {
    private val db = domain.db

    fun list(actor: Long): Data {
        val user = domain.manager(actor)
        val from = "FROM users u JOIN outbox o ON o.user_id=u.id"
        val scope = if (user.isAdmin) "WHERE 1=1" else "WHERE u.manager_id=?"
        val args = if (user.isAdmin) emptyArray() else arrayOf<Any?>(actor)
        val progress = db.one("""SELECT count(*) AS total,
            count(CASE WHEN o.status='sent' THEN 1 END) AS handled $from $scope""", *args)
        val deliveries = db.all("""SELECT o.id,o.user_id AS userId,u.name AS userName,o.task_id AS taskId,
            ${taskIdentifierSql("t")} AS taskIdentifier,o.kind,o.status,o.attempts,o.last_error AS error,o.created_at AS createdAt
            $from LEFT JOIN tasks t ON t.id=o.task_id $scope
            AND o.status!='sent' ORDER BY o.id DESC LIMIT 200""", *args)
        return mapOf("deliveries" to deliveries, "progress" to progress)
    }

    fun retry(actor: Long, id: Long): Data = db.transaction {
        val user = domain.manager(actor)
        val row = db.one("SELECT * FROM outbox WHERE id=?", id) ?: fail(404, "Отправка не найдена.")
        if (!user.isAdmin && row.longOrNull("user_id")?.let { domain.user(it).profile.managerId } != actor) fail(403, "Отправка чужому пулу недоступна.")
        if (row.string("status") == "sent") fail(409, "Сообщение уже доставлено.")
        db.execute("UPDATE outbox SET status='pending',next_attempt=0,last_error=NULL WHERE id=?", id)
        mapOf("ok" to true)
    }
}
