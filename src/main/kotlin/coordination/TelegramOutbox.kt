package coordination

internal fun telegramTextEnd(text: String, limit: Int): Int {
    val end = limit.coerceAtMost(text.length)
    return if (end in 1 until text.length && text[end - 1].isHighSurrogate()) end - 1 else end
}

internal class TelegramOutbox(
    private val domain: Domain,
    private val api: TelegramApi,
    private val bridgeScope: String? = null,
) {
    private val scope = bridgeScope ?: "standalone"
    private val eventPrefix = bridgeScope?.let { "$it:" }.orEmpty()
    private val buttonPrefix = if (bridgeScope == null) "" else "tr:"

    private val db = domain.db
    private val drafts = TelegramTaskDrafts(domain)

    private data class Card(val identifier: String, val text: String, val keyboard: Data, val remaining: String, val textVersion: Long)
    private fun card(taskId: Long, actor: Long, generation: Long): Card {
        val task = domain.rawTask(taskId)
        val view = domain.taskSummary(task)
        val assignment = view.assignments.firstOrNull { it.volunteerId == actor }
        if (assignment == null) return Card(task.identifier, "Задача ${task.identifier}\nЭто назначение снято. Кнопки недействительны.",
            mapOf("inline_keyboard" to emptyList<Data>()), "", task.textVersion)
        val current = task.generation == generation
        val hall = domain.tags().find { it.longOrNull("id") == task.hallId }?.string("name")?.let { " · $it" }.orEmpty()
        val label = if (task.description.startsWith(task.title)) "" else "\n${task.title}"
        val options = buildList {
            if (task.priority != TaskPriority.NORMAL) add("Приоритет: ${task.priority.label.lowercase()}")
            if (task.needsStrongVolunteers) add("Нужны сильные волонтёры")
            if (task.volunteerTarget.isNotEmpty()) add("Нужно волонтёров: ${task.volunteerTarget}")
        }.joinToString(" · ")
        val heading = "Задача ${task.identifier}$hall$label" + if (options.isEmpty()) "\n\n" else "\n$options\n\n"
        val status = telegramTaskStatuses.getValue(task.status.code) + if (view.blocked) " · ⛔ Заблокирована" else ""
        val note = when {
            task.status == TaskStatus.CANCELLED -> "Задача отменена."
            task.status == TaskStatus.DONE -> "Задача выполнена."
            !current -> "Карточка устарела. Откройте актуальную карточку задачи."
            assignment.acceptedAt == null && !task.status.isTerminal -> "Назначена вам · ожидает принятия"
            else -> "Вы назначены на эту задачу"
        }
        val description = task.description
        val room = (3900 - heading.length - status.length - note.length - 4).coerceAtLeast(0)
        val split = telegramTextEnd(description, room)
        val keyboard = buildList {
            fun button(label: String, action: String) = listOf(mapOf("text" to label, "callback_data" to "$buttonPrefix$action:$taskId:$generation"))
            if (current && !task.status.isTerminal) {
                if (assignment.acceptedAt == null) add(button("Взять в работу", "accept"))
                if (task.status == TaskStatus.IN_PROGRESS) add(button("Готово", "complete"))
                if (bridgeScope == null) add(button("Новый вопрос", "question"))
            }
        }
        return Card(task.identifier, "$heading${description.take(split)}\n\n$status\n$note",
            mapOf("inline_keyboard" to keyboard), description.drop(split), task.textVersion)
    }

    private fun deliverTask(task: Long, user: Long, chat: Long) {
        val edits = db.all("SELECT * FROM telegram_task_cards WHERE task_id=? AND user_id=? AND scope=? ORDER BY id", task, user, scope)
        for (record in edits) {
            val card = db.access { card(task, user, record.requiredLong("generation")) }
            try {
                api.call("editMessageText", mapOf("chat_id" to chat, "message_id" to record["message_id"],
                    "text" to card.text, "reply_markup" to card.keyboard))
            } catch (error: DeliveryError) {
                if (!error.missing) throw error
                db.execute("DELETE FROM telegram_task_cards WHERE id=?", record["id"])
            }
        }
        val pending = db.transaction {
            val state = domain.rawTask(task)
            val generation = state.generation
            val exists = db.one(
                "SELECT 1 FROM telegram_task_cards WHERE task_id=? AND user_id=? AND scope=? AND (generation=? OR ?=1)",
                task, user, scope, generation, if (state.status.isTerminal) 1 else 0,
            ) != null
            if (!domain.assigned(task, user)) return@transaction null
            if (exists) {
                if (state.textVersion > 1) enqueueContinuation(task, user, generation, card(task, user, generation))
                null
            } else generation to card(task, user, generation)
        } ?: return
        val (generation, card) = pending
        val sent = api.call("sendMessage", mapOf("chat_id" to chat, "text" to card.text, "reply_markup" to card.keyboard)).objectOrEmpty()
        val messageId = sent.requiredLong("message_id")
        db.transaction {
            db.execute("""INSERT INTO telegram_task_cards(task_id,user_id,generation,scope,message_id) VALUES(?,?,?,?,?)
                ON CONFLICT(task_id,user_id,generation,scope) DO UPDATE SET message_id=excluded.message_id""", task, user, generation, scope, messageId)
            if (card != card(task, user, generation)) domain.enqueue("task", user, task, event = "${eventPrefix}reconcile:$task:$user:$messageId")
            enqueueContinuation(task, user, generation, card)
        }
    }

    private fun enqueueContinuation(task: Long, user: Long, generation: Long, card: Card) {
        if (card.remaining.isEmpty()) return
        val version = if (card.textVersion == 1L) "" else ":v${card.textVersion}"
        val heading = if (card.textVersion == 1L) "Продолжение описания" else "Продолжение обновлённого описания"
        domain.enqueue("message", user, task, mapOf("text" to "$heading задачи ${card.identifier}\n\n${card.remaining}"),
            "${eventPrefix}task-description:$task:$user:$generation$version")
    }

    private enum class Kind(val code: String) { TASK("task"), MESSAGE("message"), AUTHOR_RESULT("author_result"), CHANGE("task_change") }

    private data class Job(
        val id: Long,
        val kind: Kind,
        val event: String,
        val userId: Long?,
        val taskId: Long?,
        val payload: Data,
    )

    private fun job(row: Data): Job = Job(
        id = row.requiredLong("id"),
        event = row.string("event_key"),
        kind = Kind.entries.firstOrNull { it.code == row.string("kind") } ?: fail(400, "Неизвестный вид доставки."),
        userId = row.longOrNull("user_id"),
        taskId = row.longOrNull("task_id"),
        payload = decode(row.string("payload")).objectOrEmpty(),
    )

    @Synchronized
    fun drain(): Boolean {
        val batchSize = 20
        // Shared domain events follow the configured bot. Commands and drafts belong to the bot that received them.
        val eligible = if (bridgeScope == null) "event_key NOT GLOB 'shemplo:*'"
            else "((kind IN ('task','author_result','task_change') OR kind='message' AND json_extract(payload,'$.questionId') IS NOT NULL) AND event_key NOT GLOB 'shemplo:*' OR event_key GLOB ?)"
        val args = if (bridgeScope == null) arrayOf<Any?>(milliseconds()) else arrayOf<Any?>(milliseconds(), "$eventPrefix*")
        val rows = db.all(
            """SELECT o.* FROM outbox o WHERE o.status IN ('pending','failed') AND o.next_attempt<=?
                AND $eligible AND (o.kind!='task_change' OR NOT EXISTS (
                    SELECT 1 FROM outbox older WHERE older.user_id=o.user_id AND older.task_id=o.task_id
                    AND older.kind='task_change' AND older.status='failed' AND older.id<o.id))
                ORDER BY o.id LIMIT $batchSize""", *args,
        )
        val delayedChanges = mutableSetOf<Pair<Long, Long>>()
        for (row in rows) {
            if (Thread.currentThread().isInterrupted) return false
            val id = row.requiredLong("id")
            val stream = if (row.string("kind") == Kind.CHANGE.code) row.requiredLong("user_id") to row.requiredLong("task_id") else null
            if (stream in delayedChanges) continue
            try {
                deliver(job(row))
                db.execute("UPDATE outbox SET status='sent',attempts=attempts+1,last_error=NULL WHERE id=?", id)
            } catch (error: InterruptedException) {
                Thread.currentThread().interrupt()
                return false
            } catch (error: Exception) {
                if (stream != null) delayedChanges.add(stream)
                val delay = (error as? DeliveryError)?.retry?.coerceAtLeast(1)
                    ?: (1L shl (row.requiredLong("attempts") + 1).coerceIn(1, 11).toInt())
                val reason = when (error) {
                    is AppError, is DeliveryError -> error.message
                    else -> "Не удалось доставить сообщение. Повтор запланирован."
                }
                db.execute(
                    "UPDATE outbox SET status='failed',attempts=attempts+1,next_attempt=?,last_error=? WHERE id=?",
                    milliseconds() + delay.coerceAtMost(86400) * 1000, reason, id,
                )
            }
        }
        return rows.size == batchSize
    }

    private fun deliverAuthorResult(job: Job, user: Member) {
        val text = db.access {
            val task = domain.rawTask(checkNotNull(job.taskId))
            if (!user.isVolunteer || !user.profile.active || user.id != task.authorId || !domain.changes.follows(user, task) ||
                user.chatId != job.payload.longOrNull("chatId") || user.chatId != user.telegramId ||
                domain.assigned(task.id, user.id) || task.status.code != job.payload.string("status") ||
                db.one("SELECT 1 FROM outbox WHERE user_id=? AND task_id=? AND kind='author_result' AND id>? LIMIT 1",
                    user.id, task.id, job.id) != null) return@access null
            val reason = job.payload.string("reason")
            "Ваша задача ${task.identifier} · ${task.title}\n${telegramTaskStatuses.getValue(task.status.code)}" +
                if (reason.isBlank()) "" else "\n$reason"
        } ?: return
        api.call("sendMessage", mapOf("chat_id" to user.chatId, "text" to text))
    }

    private fun deliver(job: Job) {
        val user = job.userId?.let(domain::user)
        if (job.kind == Kind.AUTHOR_RESULT) return deliverAuthorResult(job, checkNotNull(user))
        val question = job.payload.longOrNull("questionId")
        if (job.kind == Kind.CHANGE || question != null) {
            if (user == null || !user.profile.active || user.chatId == null || user.chatId <= 0 || user.chatId != user.telegramId ||
                ("chatId" in job.payload && job.payload.longOrNull("chatId") != user.chatId)) return
            val task = domain.rawTask(checkNotNull(job.taskId))
            val follows = domain.changes.follows(user, task)
            if (question != null) {
                val threads = Discussions(domain)
                if (!threads.canSee(user, question) || !follows && !threads.isParticipant(user, question)) return
            } else if (!follows && !job.payload.enabled("removed")) return
            deliverMessage(job, user.chatId)
            return
        }
        if (user != null && (!user.profile.active || job.kind == Kind.TASK && !user.isVolunteer || user.chatId == null)) {
            fail(409, "Волонтёр ещё не подключил Telegram или отключён.")
        }
        val chat = user?.chatId ?: job.payload.longOrNull("chatId") ?: fail(409, "Не указан чат получателя.")
        if (bridgeScope != null && (chat <= 0 || (user != null && user.telegramId != chat))) {
            fail(409, "Не подтверждён личный чат волонтёра.")
        }
        if (job.kind == Kind.TASK) deliverTask(checkNotNull(job.taskId), checkNotNull(user).id, chat)
        else deliverMessage(job, chat)
    }

    private fun deliverMessage(job: Job, chat: Long) {
        if (job.payload.enabled("taskScreen")) {
            TelegramTaskScreens(domain).deliver(job.payload, job.userId, chat, buttonPrefix, api)
            return
        }
        job.payload.longOrNull("draftId")?.let {
            drafts.deliver(it, checkNotNull(job.userId), chat, buttonPrefix, api, job.payload.longOrNull("updateId"))
            return
        }
        val question = job.payload.longOrNull("questionId")
        val body = job.payload.string("text").ifEmpty { "Уведомление" }
        val text = if (bridgeScope != null && question != null) body.removeSuffix("\nОтветить: /reply $question текст ответа") else body
        val openTask = job.taskId?.takeIf { task ->
            (job.kind == Kind.CHANGE || question != null) && !job.payload.enabled("removed") &&
                job.userId?.let { id ->
                    domain.user(id).profile.hasWebAccess || domain.assigned(task, id) || domain.rawTask(task).authorId == id
                } == true
        }
        var offset = job.payload.longOrNull("sentChars")?.takeIf { it in 0..text.length.toLong() }?.toInt() ?: 0
        // Old continuation jobs have no version suffix and belong to the initial text.
        val textVersion = if (job.event.startsWith("${eventPrefix}task-description:")) {
            job.event.substringAfterLast(":v", "1").toLong()
        } else null
        while (offset < text.length) {
            if (textVersion != null && !db.access {
                val task = checkNotNull(job.taskId)
                domain.rawTask(task).textVersion == textVersion && domain.assigned(task, checkNotNull(job.userId))
            }) return
            val end = offset + telegramTextEnd(text.substring(offset), 3800)
            val payload = buildMap {
                put("chat_id", chat)
                put("text", text.substring(offset, end))
                if (bridgeScope == null && question != null && job.payload.enabled("forceReply") && end == text.length) {
                    put("reply_markup", mapOf("force_reply" to true, "input_field_placeholder" to "Продолжить обсуждение"))
                } else if (openTask != null && end == text.length) {
                    put("reply_markup", mapOf("inline_keyboard" to listOf(listOf(mapOf(
                        "text" to "Открыть задачу", "callback_data" to "${buttonPrefix}open:$openTask")))))
                }
            }
            val sent = api.call("sendMessage", payload)
            db.transaction {
                if (bridgeScope == null && question != null) {
                    val messageId = sent.objectOrEmpty().requiredLong("message_id")
                    db.execute(
                        "INSERT OR IGNORE INTO telegram_question_messages(chat_id,message_id,question_id) VALUES (?,?,?)",
                        chat, messageId, question,
                    )
                }
                // Resume multipart messages at the last part Telegram acknowledged.
                if (offset != 0 || end != text.length) db.execute(
                    "UPDATE outbox SET payload=? WHERE id=?", json(job.payload + ("sentChars" to end)), job.id,
                )
            }
            offset = end
        }
    }
}
