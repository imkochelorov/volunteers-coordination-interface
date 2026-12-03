package coordination

private const val TEAM_PAGE_SIZE = 8
internal val draftAction = Regex("""draft:(\d+):(\d+):(team:(\d+)|page:(\d+)|publish|cancel)""")

/** One private, restart-safe composer per participant. Rendering always reads the latest revision. */
internal class TelegramTaskDrafts(private val domain: Domain) {
    private val db get() = domain.db

    fun start(actor: Long, description: String, event: String) {
        db.execute("DELETE FROM telegram_task_drafts WHERE user_id=?", actor)
        val draft = db.insert("INSERT INTO telegram_task_drafts(user_id,description) VALUES (?,?)",
            actor, text(description, "Описание", 15000))
        refresh(actor, draft, event)
    }

    private fun refresh(actor: Long, draft: Long, event: String) {
        domain.enqueue("message", actor, null, mapOf("draftId" to draft, "updateId" to event.substringAfterLast(':').toLongOrNull()), "$event:draft")
    }

    fun act(actor: Long, match: MatchResult, event: String): String {
        val (draftId, version, action, team, page) = match.destructured
        val draft = id(draftId)
        val row = db.one("SELECT * FROM telegram_task_drafts WHERE user_id=? AND id=?", actor, draft)
            ?: fail(409, "Черновик закрыт. Откройте /newtask.")
        row.longOrNull("task_id")?.let { return "Уже опубликовано: ${domain.rawTask(it).identifier}." }
        if (row.enabled("cancelled")) return "Черновик отменён."
        if (row.requiredLong("version") != id(version)) return "Выбор уже изменился. Используйте актуальные кнопки."
        val selected = ids(row.jsonList("selected")).toMutableSet()
        var answer = "Готово."
        when {
            team.isNotEmpty() -> {
                val teamId = id(team)
                if (!selected.remove(teamId) && db.one("SELECT 1 FROM work_teams WHERE id=?", teamId) != null)
                    selected.add(teamId)
                db.execute("UPDATE telegram_task_drafts SET selected=? WHERE id=?", json(selected), draft)
            }
            page.isNotEmpty() -> db.execute("UPDATE telegram_task_drafts SET page=? WHERE id=?", page.toIntOrNull() ?: 0, draft)
            action == "cancel" -> {
                db.execute("UPDATE telegram_task_drafts SET cancelled=1 WHERE id=?", draft)
                answer = "Черновик отменён."
            }
            else -> {
                val existing = db.all("SELECT id FROM work_teams WHERE id IN (SELECT value FROM json_each(?))",
                    json(selected)).map { it.requiredLong("id") }
                if (existing.size < selected.size) {
                    db.execute("UPDATE telegram_task_drafts SET selected=? WHERE id=?", json(existing), draft)
                    answer = "Одна из команд удалена. Проверьте выбор и подтвердите ещё раз."
                } else {
                    val task = domain.taskWorkflow.createTask(actor, TaskDraft.parse(mapOf(
                        "description" to row.string("description"), "teamIds" to existing))).single()
                    db.execute("UPDATE telegram_task_drafts SET task_id=? WHERE id=?", task.requiredLong("id"), draft)
                    answer = "Опубликовано: ${task.string("identifier")}."
                }
            }
        }
        db.execute("UPDATE telegram_task_drafts SET version=version+1 WHERE id=?", draft)
        refresh(actor, draft, event)
        return answer
    }

    private fun markup(row: Data, prefix: String): Data {
        val draft = row.requiredLong("id")
        val version = row.requiredLong("version")
        val task = row.longOrNull("task_id")
        val selected = ids(row.jsonList("selected"))
        val keys = mutableListOf<List<Data>>()
        fun button(label: String, action: String) = mapOf("text" to label, "callback_data" to "${prefix}draft:$draft:$version:$action")
        val heading = when {
            task != null -> "Опубликовано · ${domain.rawTask(task).identifier}"
            row.enabled("cancelled") -> "Черновик отменён"
            else -> {
                val count = db.one("SELECT COUNT(*) AS n FROM work_teams")!!.requiredLong("n")
                val last = (count - 1).coerceAtLeast(0) / TEAM_PAGE_SIZE
                val page = row.requiredLong("page").coerceIn(0,last)
                val teams = db.all("SELECT id,name FROM work_teams ORDER BY sort_order,id LIMIT ? OFFSET ?",
                    TEAM_PAGE_SIZE, page * TEAM_PAGE_SIZE)
                keys.addAll(teams.chunked(2).map { pair -> pair.map {
                    val id = it.requiredLong("id")
                    button((if (id in selected) "✓ " else "") + it.string("name"), "team:$id")
                } })
                val navigation = buildList {
                    if (page > 0) add(button("←", "page:${page - 1}"))
                    if (page < last) add(button("→", "page:${page + 1}"))
                }
                if (navigation.isNotEmpty()) keys.add(navigation)
                keys.add(listOf(button("Отмена", "cancel"),
                    button(if (selected.isEmpty()) "В общий разбор" else "Опубликовать (${selected.size})", "publish")))
                "Кому передать задачу? Выберите команды или отправьте в общий разбор."
            }
        }
        if (prefix.isNotEmpty()) {
            if (task != null) keys.add(listOf(mapOf("text" to "Открыть задачу", "callback_data" to "${prefix}open:$task")))
            keys.add(listOf(mapOf("text" to "Мои задачи", "callback_data" to "${prefix}list:0"),
                mapOf("text" to "Главная", "callback_data" to "nav:home")))
        }
        val text = row.string("description")
        val preview = if (text.length <= 1000) text else text.take(telegramTextEnd(text, 999)) + "…"
        return mapOf("text" to "$heading\n\n$preview", "reply_markup" to mapOf("inline_keyboard" to keys))
    }

    fun deliver(draft: Long, actor: Long, chat: Long, prefix: String, api: TelegramApi, updateId: Long? = null) {
        val payload = db.access {
            db.one("SELECT * FROM telegram_task_drafts WHERE id=? AND user_id=?", draft, actor)?.let {
                markup(it, prefix) + mapOf("chat_id" to chat) to it.longOrNull("message_id")
            }
        } ?: return
        val (card, messageId) = payload
        if (prefix.isNotEmpty() && updateId != null) {
            api.call("screen", card + ("update_id" to updateId))
            return
        }
        if (messageId != null) {
            try {
                api.call("editMessageText", card + ("message_id" to messageId))
                return
            } catch (e: DeliveryError) {
                if (!e.missing) throw e
            }
        }
        val sent = api.call("sendMessage", card).objectOrEmpty().requiredLong("message_id")
        db.execute("UPDATE telegram_task_drafts SET message_id=? WHERE id=? AND user_id=?", sent, draft, actor)
    }
}
