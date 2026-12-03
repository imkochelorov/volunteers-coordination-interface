package coordination

internal val taskInputPattern = Regex("""ti:(ask|edit|reply):(\d+):(\d+)\s+([\s\S]+)""")

/** Render inside the bot's persistent private screen. Only navigation pointers are queued;
 * access, membership and task state are read again immediately before delivery. */
internal class TelegramTaskScreens(private val domain: Domain) {
    private val db get() = domain.db

    companion object {
        private const val PAGE_SIZE = 6
        private val navigation = Regex("""(list|following|open|status|threads|claim|watch|unwatch|staff|history|description|discussion|add|remove|take|finish|set|availability|close|reopen|review|team|reject):[0-9]+(?::[0-9]+){0,3}""")
        fun recognizes(data: String) = data.length <= 64 && navigation.matches(data)
    }

    private fun queue(actor: Long, route: String, event: String) {
        domain.enqueue("message", actor, null, mapOf("taskScreen" to true, "route" to route,
            "updateId" to event.substringAfterLast(':').toLong()), "$event:screen")
    }

    fun act(actor: Long, action: String, event: String): String {
        val fields = action.split(':')
        val operation = fields.first()
        val numbers = fields.drop(1).map { it.toLongOrNull() ?: fail(400, "Некорректная кнопка.") }
        val count = when (operation) {
            "add", "remove", "close", "reopen", "reject", "discussion" -> 3
            "set", "team" -> 4
            "take", "finish", "claim", "threads", "staff", "review", "history", "description" -> 2
            else -> 1
        }
        if (numbers.size != count) fail(400, "Некорректная кнопка.")
        val taskId = numbers.first()
        val user = domain.actor(actor)
        if (operation in setOf("list", "following", "availability")) {
            if (operation == "availability") {
                if (taskId !in 0L..1L || !user.isVolunteer) fail(403, "Доступно волонтёрам.")
                domain.pool.setAvailability(actor, taskId == 1L)
            }
            queue(actor, if (operation == "availability") "list:0" else action, event)
            return "Ваши задачи"
        }
        domain.read(user, taskId)
        val task = domain.rawTask(taskId)
        val route = when (operation) {
            "open", "status", "threads", "staff", "review", "history", "description", "discussion" -> action
            else -> {
                when (operation) {
                    "close", "reopen" -> {
                        if (db.one("SELECT 1 FROM questions WHERE id=? AND task_id=?", numbers[1], taskId) == null)
                            fail(404, "Обсуждение не найдено.")
                        Discussions(domain).setResolution(actor, numbers[1], operation == "close",
                            mapOf("expectedVersion" to numbers[2]))
                    }
                    "team", "reject" -> {
                        val manager = domain.manager(actor)
                        val selected = if (operation == "reject") emptySet() else {
                            val before = selectedTeams(taskId, actor)
                            if (numbers[3] in before) before - numbers[3] else before + numbers[3]
                        }
                        domain.teamInbox.review(manager, taskId, if (selected.isEmpty()) "reject" else "take",
                            mapOf("reviewVersion" to "${numbers[1]}:${numbers[2]}", "teamIds" to selected.toList()))
                    }
                    "watch", "unwatch" -> TaskWatchers(domain).set(actor, taskId, operation == "watch")
                    "take" -> domain.taskWorkflow.accept(actor, taskId, numbers[1])
                    "finish" -> domain.taskWorkflow.complete(actor, taskId, numbers[1])
                    "claim" -> {
                        domain.active(task, numbers[1])
                        domain.taskWorkflow.claim(actor, taskId)
                    }
                    "set" -> domain.taskWorkflow.setStatus(actor, taskId, status(numbers[3]), status(numbers[2]), numbers[1], "")
                    "add", "remove" -> {
                        domain.active(task, numbers[1])
                        val members = domain.assignees(taskId).toSet()
                        val volunteer = numbers[2]
                        if (operation == "add" && task.isUnassigned(members.isNotEmpty()))
                            domain.taskWorkflow.assign(actor, taskId, AssignmentSelection(SelectionMode.MANUAL, setOf(volunteer), emptySet()))
                        else domain.taskWorkflow.reassign(actor, taskId, numbers[1],
                            if (operation == "add") members + volunteer else members - volunteer)
                    }
                    else -> fail(400, "Некорректная кнопка.")
                }
                "open:$taskId"
            }
        }
        queue(actor, route, event)
        return if (operation == "watch") "Подписка включена" else "Готово"
    }

    fun recovery(actor: Long?, chat: Long, event: String, notice: String, task: Long? = null) {
        domain.enqueue("message", actor, null, mapOf("taskScreen" to true, "chatId" to chat, "notice" to notice,
            "route" to (task?.let { "open:$it" } ?: "list:0"), "updateId" to event.substringAfterLast(':').toLong()), "$event:recovery")
    }

    fun input(actor: Long, argument: String, event: String) {
        val match = taskInputPattern.matchEntire(argument) ?: fail(400, "Откройте задачу и повторите ввод.")
        val (operation, reference, revision, body) = match.destructured
        val taskId = id(reference)
        domain.read(domain.actor(actor), taskId)
        val version = id(revision)
        when (operation) {
            "ask" -> Discussions(domain).create(actor, taskId, QuestionInput(text(body, "Вопрос", 10000)), version)
            "reply" -> {
                if (db.one("SELECT 1 FROM questions WHERE id=? AND task_id=?", version, taskId) == null)
                    fail(404, "Обсуждение не найдено.")
                Discussions(domain).reply(actor, version, text(body, "Ответ", 10000))
            }
            "edit" -> domain.taskWorkflow.editText(actor, taskId, mapOf("title" to domain.rawTask(taskId).title,
                "description" to body, "expectedTextVersion" to version))
        }
        queue(actor, "open:$taskId", event)
    }

    private fun selectedTeams(task: Long, actor: Long) =
        db.all("SELECT team_id FROM team_intake_claims WHERE task_id=? AND manager_id=?", task, actor)
            .mapTo(linkedSetOf()) { it.requiredLong("team_id") }

    private fun status(index: Long) = TaskStatus.entries.firstOrNull { it.ordinal.toLong() == index }
        ?: fail(400, "Статус недоступен.")

    private class Screen(val prefix: String) {
        var title = ""
        val keys = mutableListOf<List<Data>>()
        fun key(label: String, route: String) = mapOf("text" to label, "callback_data" to
            if (route.startsWith("nav:") || route.startsWith("ti:")) route else prefix + route)
        fun row(label: String, route: String) { keys.add(listOf(key(label, route))) }
        fun pages(page: Long, more: Boolean, route: String) {
            val buttons = buildList {
                if (page > 0) add(key("← Назад", "$route:${page - 1}"))
                if (more) add(key("Далее →", "$route:${page + 1}"))
            }
            if (buttons.isNotEmpty()) keys.add(buttons)
        }
    }

    private fun list(screen: Screen, actor: Member, page: Long, following: Boolean) {
        val clauses = buildList {
            if (!actor.profile.hasWebAccess) add("(t.author_id=? OR a.volunteer_id IS NOT NULL)")
            if (following) add("t.id IN (SELECT task_id FROM task_watchers WHERE user_id=?)")
        }
        val condition = if (clauses.isEmpty()) "" else clauses.joinToString(" AND ", "WHERE ")
        val args = mutableListOf<Any?>(actor.id)
        if (!actor.profile.hasWebAccess) args.add(actor.id)
        if (following) args.add(actor.id)
        args.add(PAGE_SIZE + 1)
        args.add(page.coerceAtMost(Int.MAX_VALUE.toLong()) * PAGE_SIZE)
        val rows = db.all("""SELECT t.id,t.title,t.author_id,t.status,t.identifier_prefix,a.volunteer_id FROM tasks t
            LEFT JOIN assignments a ON a.task_id=t.id AND a.volunteer_id=? $condition
            ORDER BY (t.status IN ('done','cancelled')), t.id DESC LIMIT ? OFFSET ?""", *args.toTypedArray())
        val visible = rows.take(PAGE_SIZE)
        fun line(row: Data) = "${taskIdentifier(row.requiredLong("id"), row["identifier_prefix"] as? String)} · ${row.string("title")}"
        screen.title = buildList {
            add(if (following) "Наблюдаю" else "Ваши задачи")
            if (visible.isEmpty()) add(if (following && page == 0L) "Вы пока не следите ни за одной доступной задачей." else "На этой странице пока нет задач.")
            fun group(title: String, entries: List<Data>) {
                if (entries.isNotEmpty()) add(entries.joinToString("\n", "$title\n\n") {
                    line(it) + " · " + telegramTaskStatuses.getValue(it.string("status"))
                })
            }
            group("Назначены вам", visible.filter { it["volunteer_id"] != null })
            group("Опубликованные вами", visible.filter { it["volunteer_id"] == null && it.requiredLong("author_id") == actor.id })
            group("Другие задачи", visible.filter { it["volunteer_id"] == null && it.requiredLong("author_id") != actor.id })
        }.joinToString("\n\n")
        for (row in visible) {
            val label = line(row)
            screen.row(label.take(telegramTextEnd(label, 60)), "open:${row["id"]}")
        }
        screen.pages(page, rows.size > PAGE_SIZE, if (following) "following" else "list")
        screen.row(if (following) "← Все задачи" else "Наблюдаю", if (following) "list:0" else "following:0")
        if (actor.isVolunteer) screen.row(if (actor.available) "Доступен · сменить на недоступен" else "Недоступен · стать доступным",
            if (actor.available) "availability:0" else "availability:1")
        if (screen.prefix.isNotEmpty()) screen.row("＋ Создать задачу", "nav:newtask")
    }

    private fun textPage(screen: Screen, heading: String, text: String, requested: Long, route: String) {
        val pages = ArrayList<String>()
        var start = 0
        while (start < text.length) {
            var end = (start + 3000).coerceAtMost(text.length)
            if (end < text.length && text[end - 1].isHighSurrogate()) end--
            pages.add(text.substring(start, end))
            start = end
        }
        val page = requested.coerceIn(0, (pages.size - 1).coerceAtLeast(0).toLong())
        screen.title = "$heading\n\n" + pages.getOrElse(page.toInt()) { "Пока нет записей." }
        screen.pages(page, page + 1 < pages.size, route)
    }

    private fun task(screen: Screen, actor: Member, fields: List<String>) {
        val taskId = id(fields[1])
        domain.read(actor, taskId)
        val task = domain.rawTask(taskId)
        val view = domain.taskSummary(task)
        val permissions = domain.taskQueries.response(view, actor, domain.crossHallEnabled())
        val heading = "${task.identifier} · ${task.title}\n${telegramTaskStatuses.getValue(task.status.code)}"
        val revision = task.generation
        when (fields[0]) {
            "status" -> {
                if (!permissions.enabled("canSetStatus")) fail(403, "Изменение статуса недоступно.")
                screen.title = "$heading\n\nВыберите статус."
                for (value in TaskStatus.entries.filter { it != task.status })
                    screen.row(telegramTaskStatuses.getValue(value.code), "set:$taskId:$revision:${task.status.ordinal}:${value.ordinal}")
            }
            "description" -> textPage(screen, heading, task.description, fields[2].toLong(), "description:$taskId")
            "history" -> {
                val page = fields[2].toLong().coerceAtMost(Int.MAX_VALUE.toLong())
                val events = db.all("""SELECT a.event,a.created_at,u.name FROM audit a JOIN users u ON u.id=a.actor_id
                    WHERE a.task_id=? ORDER BY a.id DESC LIMIT ? OFFSET ?""", taskId, PAGE_SIZE + 1, page * PAGE_SIZE)
                screen.title = events.take(PAGE_SIZE).joinToString("\n\n", "$heading\n\nИстория\n\n") {
                    "${it["event"]} · ${it["name"]}\n${it.string("created_at")}"
                }
                screen.pages(page, events.size > PAGE_SIZE, "history:$taskId")
            }
            "discussion" -> {
                val q = Discussions(domain).forTask(actor, taskId).find { it.requiredLong("id") == fields[2].toLong() }
                    ?: fail(404, "Обсуждение недоступно.")
                val messages = q["messages"].objects().joinToString("\n\n") {
                    "${it["createdAt"]}\n${it.string("body")}"
                }
                textPage(screen, "$heading\nВопрос №${q["id"]}", messages, fields[3].toLong(), "discussion:$taskId:${q["id"]}")
                screen.row("← К обсуждениям", "threads:$taskId:0")
            }
            "review" -> {
                domain.manager(actor.id)
                val review = db.one("""SELECT i.round,r.decision,COALESCE(r.version,0) AS version FROM team_intake i
                    LEFT JOIN team_intake_reviews r ON r.task_id=i.task_id AND r.manager_id=? WHERE i.task_id=?""", actor.id, taskId)
                    ?: fail(404, "Задачи нет в общем разборе.")
                domain.active(task)
                val page = fields[2].toLong().coerceAtMost(Int.MAX_VALUE.toLong())
                val teams = db.all("SELECT id,name FROM work_teams ORDER BY sort_order,id LIMIT ? OFFSET ?", PAGE_SIZE + 1, page * PAGE_SIZE)
                val selected = selectedTeams(taskId, actor.id)
                val version = "${review["round"]}:${review["version"]}"
                screen.title = "$heading\n\nОбщий разбор · " + when (review["decision"]) {
                    "take" -> "Принята вашими командами"
                    "reject" -> "Вы отказались"
                    else -> "Ожидает вашего решения"
                }
                for (team in teams.take(PAGE_SIZE)) {
                    val chosen = team.requiredLong("id") in selected
                    val verb = if (chosen && selected.size == 1) "Отказаться" else if (chosen) "Снять" else "Принять"
                    screen.row("$verb · ${team["name"]}", "team:$taskId:$version:${team["id"]}")
                }
                screen.pages(page, teams.size > PAGE_SIZE, "review:$taskId")
                if (review["decision"] != "reject") screen.row("Отклонить для моих команд", "reject:$taskId:$version")
            }
            "staff" -> {
                if (!permissions.enabled("canAssign") && !permissions.enabled("canReassign")) fail(403, "Изменение состава недоступно.")
                val page = fields[2].toLong().coerceAtMost(Int.MAX_VALUE.toLong())
                val people = db.all("""SELECT id,name FROM users WHERE (active=1 AND manager_id=? AND
                    EXISTS (SELECT 1 FROM json_each(roles) WHERE value='volunteer')) OR
                    id IN (SELECT volunteer_id FROM assignments WHERE task_id=?) ORDER BY name,id LIMIT ? OFFSET ?""",
                    actor.id, taskId, PAGE_SIZE + 1, page * PAGE_SIZE)
                screen.title = "$heading\n\nИсполнители" + if (people.isEmpty()) "\nВ вашем пуле пока никого нет." else ""
                val assigned = view.assignments.map { it.volunteerId }.toSet()
                for (person in people.take(PAGE_SIZE)) {
                    val personId = person.requiredLong("id")
                    val remove = personId in assigned
                    screen.row((if (remove) "Снять · " else "Назначить · ") + person.string("name"),
                        "${if (remove) "remove" else "add"}:$taskId:$revision:$personId")
                }
                screen.pages(page, people.size > PAGE_SIZE, "staff:$taskId")
            }
            "threads" -> {
                val questions = Discussions(domain).forTask(actor, taskId)
                val page = fields[2].toLong().coerceIn(0, ((questions.size - 1).coerceAtLeast(0) / PAGE_SIZE).toLong())
                val rows = questions.asReversed().drop(page.toInt() * PAGE_SIZE).take(PAGE_SIZE)
                screen.title = if (rows.isEmpty()) "$heading\n\nПока нет вопросов." else rows.joinToString("\n\n", "$heading\n\n") {
                    val last = it["messages"].objects().lastOrNull()?.string("body").orEmpty()
                    "Вопрос №${it["id"]} · ${if (it.string("state") == "closed") "Закрыт" else "Открыт"}\n" +
                        last.take(telegramTextEnd(last, 430))
                }
                for (q in rows) screen.row("Обсуждение №${q["id"]}", "discussion:$taskId:${q["id"]}:0")
                for (q in rows.filter { it.string("state") != "closed" }) if (screen.prefix.isNotEmpty())
                    screen.row("Ответить №${q["id"]}", "ti:reply:$taskId:${q["id"]}")
                for (q in rows.filter { actor.isAdmin || actor.profile.hasWebAccess && it.requiredLong("controllerId") == actor.id }) {
                    val closed = q.string("state") == "closed"
                    screen.row((if (closed) "Открыть вновь" else "Закрыть") + " №${q["id"]}",
                        "${if (closed) "reopen" else "close"}:$taskId:${q["id"]}:${q["resolutionVersion"]}")
                }
                screen.pages(page, (page + 1) * PAGE_SIZE < questions.size, "threads:$taskId")
            }
            else -> {
                val mine = view.assignments.find { it.volunteerId == actor.id }
                val desc = task.description.take(telegramTextEnd(task.description, 2100))
                val names = db.all("""SELECT u.name FROM assignments a JOIN users u ON u.id=a.volunteer_id
                    WHERE a.task_id=? ORDER BY u.name LIMIT 9""", taskId).map { it.string("name") }
                screen.title = buildList {
                    add(heading)
                    if (desc.isNotBlank() && desc != task.title) add(desc + if (desc.length < task.description.length) "…" else "")
                    if (view.blocked) add("⛔ Есть блокирующий вопрос")
                    if (names.isNotEmpty()) add("Исполнители · " + names.take(8).joinToString(", ") + if (names.size > 8) "…" else "")
                    if (mine != null && mine.acceptedAt == null && !task.status.isTerminal) add("Ожидает вашего принятия")
                }.joinToString("\n\n")
                if (desc.length < task.description.length) screen.row("Полное описание", "description:$taskId:0")
                if (!task.status.isTerminal && mine != null && mine.acceptedAt == null)
                    screen.row("Взять в работу", "take:$taskId:$revision")
                if (permissions.enabled("canClaim")) screen.row("Взять на себя", "claim:$taskId:$revision")
                if (task.status == TaskStatus.IN_PROGRESS && (mine != null || permissions.enabled("canComplete")))
                    screen.row("Готово", "finish:$taskId:$revision")
                if (permissions.enabled("canAssign") || permissions.enabled("canReassign")) screen.row("Исполнители", "staff:$taskId:0")
                if ((actor.isManager || actor.isAdmin) && !task.status.isTerminal &&
                    db.one("SELECT 1 FROM team_intake WHERE task_id=?", taskId) != null)
                    screen.row("Общий разбор команд", "review:$taskId:0")
                if (permissions.enabled("canSetStatus")) screen.row("Изменить статус", "status:$taskId")
                if (screen.prefix.isNotEmpty() && permissions.enabled("canEditText")) screen.row("Изменить описание", "ti:edit:$taskId:${task.textVersion}")
                if (screen.prefix.isNotEmpty() && !task.status.isTerminal && (mine != null || domain.canModify(actor, task)))
                    screen.row("Задать вопрос", "ti:ask:$taskId:$revision")
                screen.keys.add(listOf(screen.key("Обсуждения", "threads:$taskId:0"), screen.key("История", "history:$taskId:0")))
                val watching = TaskWatchers(domain).watching(actor.id, taskId)
                screen.row(if (watching) "Отписаться от задачи" else "Следить за задачей",
                    "${if (watching) "unwatch" else "watch"}:$taskId")
            }
        }
        if (fields[0] != "open") screen.row("← К задаче", "open:$taskId")
        screen.row("← К задачам", "list:0")
    }

    fun deliver(payload: Data, actor: Long?, chat: Long, prefix: String, api: TelegramApi) {
        val screen = Screen(prefix)
        val fields = payload.string("route").split(':')
        if (actor != null) db.access {
            val user = domain.actor(actor)
            try {
                if (fields.first() in listOf("list", "following")) list(screen, user, fields[1].toLong(), fields.first() == "following")
                else task(screen, user, fields)
            } catch (e: AppError) {
                screen.title = e.message ?: "Задача недоступна."
                screen.keys.clear()
                screen.row("← К задачам", "list:0")
            }
        }
        if (prefix.isNotEmpty()) screen.row("Главная", "nav:home")
        val text = listOf(payload.string("notice"), screen.title).filter(String::isNotBlank).joinToString("\n\n")
        val card = mapOf("chat_id" to chat, "text" to text.take(telegramTextEnd(text, 4096)),
            "reply_markup" to mapOf("inline_keyboard" to screen.keys))
        if (prefix.isNotEmpty()) api.call("screen", card + ("update_id" to payload.requiredLong("updateId")))
        else api.call("sendMessage", card)
    }
}
