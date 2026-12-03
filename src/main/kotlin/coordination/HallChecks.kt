package coordination

import org.sqlite.SQLiteConfig
import java.nio.file.Path
import java.sql.DriverManager
import java.sql.PreparedStatement
import java.sql.SQLException

/** One event topic. Java remains the sole writer of the checks and answers. */
data class HallCheckSource(val database: Path, val chatId: Long, val threadId: Int) {
    companion object {
        internal fun configured(path: String, chat: String, thread: String, mode: TelegramMode): HallCheckSource? {
            if (path.isEmpty() && chat.isEmpty() && thread.isEmpty()) return null
            require(mode == TelegramMode.EXTERNAL && path.isNotBlank()) {
                "Для проверок залов задайте TELEGRAM_MODE=external и SHEMPLO_DATABASE_PATH."
            }
            val chatId = chat.toLongOrNull()
            require(chatId != null && chatId != 0L) { "Задайте SHEMPLO_CHAT_ID исходного чата проверки." }
            val threadId = thread.ifEmpty { "0" }.toIntOrNull()
            require(threadId != null && threadId >= 0) { "SHEMPLO_THREAD_ID должен быть целым числом от нуля." }
            return HallCheckSource(Path.of(path), chatId, threadId)
        }
    }

    internal fun list(): Data {
        val config = SQLiteConfig().apply {
            setReadOnly(true)
            setBusyTimeout(500)
        }
        try {
            // A new connection follows an atomically replaced file and pins one snapshot for this request.
            DriverManager.getConnection("jdbc:sqlite:" + database.toAbsolutePath().toUri().toASCIIString(), config.toProperties()).use { db ->
                db.autoCommit = false
                db.prepareStatement("""SELECT id,task,state,groups FROM task
                    WHERE type='check' AND chat_id=? AND message_thread_id=? ORDER BY id DESC LIMIT 50""").use { checks ->
                    checks.setLong(1, chatId)
                    checks.setInt(2, threadId)
                    db.prepareStatement("""SELECT content,chat_id FROM task_status_change
                        WHERE task_id=? AND subscription_group=? AND content IS NOT NULL AND length(trim(content))>0
                        ORDER BY id DESC LIMIT 1""").use { latest ->
                        checks.executeQuery().use { rows ->
                            return mapOf("checks" to buildList {
                                while (rows.next()) {
                                    val id = rows.getLong("id")
                                    val halls = rows.getString("groups").orEmpty().split(',')
                                        .map(String::trim).filter(String::isNotEmpty).distinct()
                                    add(mapOf("id" to id, "title" to rows.getString("task"), "state" to rows.getString("state"),
                                        "halls" to halls.map { hall -> hallAnswer(latest, id, hall) }))
                                }
                            })
                        }
                    }
                }
            }
        } catch (_: SQLException) {
            fail(503, "Не удалось прочитать проверки из базы Shemplo.")
        }
    }

    private fun hallAnswer(query: PreparedStatement, id: Long, hall: String): Data {
        query.setLong(1, id)
        query.setString(2, hall)
        query.executeQuery().use { row ->
            if (!row.next()) return mapOf("name" to hall, "status" to "pending", "answer" to null)
            val answer = row.getString("content")
            val status = when (answer) {
                "✅ OK" -> "ready"
                "💃 Wait" -> "wait"
                "❌ Fail" -> "fail"
                "👀 Заметили задание" -> if (row.getObject("chat_id") == null) "noticed" else "comment"
                else -> "comment"
            }
            return mapOf("name" to hall, "status" to status, "answer" to answer)
        }
    }
}
