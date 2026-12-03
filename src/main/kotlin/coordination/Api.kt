package coordination

private val taskRoute = Regex("/api/tasks/(\\d+)(?:/(claim|assign|reassign|transfer|complete|status|text|cancel|reset|questions|options|watch))?")
private val teamRoute = Regex("/api/teams/(\\d+)(/(?:delete|close-shift))?")
private val inboxRoute = Regex("/api/team-inbox/(\\d+)/(take|reject)")
private val volunteerRoute = Regex("/api/volunteers/(\\d+)/(tags|link)")
private val questionRoute = Regex("/api/questions/(\\d+)/(reply|forward|close|reopen)")
private val deliveryRoute = Regex("/api/deliveries/(\\d+)/retry")

private val ok = mapOf("ok" to true)

internal class Api(
    private val domain: Domain,
    private val discussions: Discussions,
    private val bot: Telegram,
    private val hallChecks: HallCheckSource? = null,
) {
    private val accounts = Accounts(domain)
    private val neercRoster = NeercRoster(domain)
    private val eventSettings = EventSettings(domain)
    private val deliveries = DeliveryQueue(domain)
    private val sessions = Sessions(domain)
    private val requestKeys = RequestKeys(domain.db)

    private val revisionEpoch = randomHex(16)

    fun login(address: String, input: Data): SignIn {
        sessions.cleanup()
        return sessions.login(address, input)
    }

    fun neercImport(token: String?, csrf: String?, apply: Boolean, readBody: () -> Data): Data {
        fun authorize() = domain.administrator(sessions.authenticate(token, true, csrf).userId)
        domain.db.access {
            sessions.cleanup()
            authorize()
        }
        // Read and parse the clipboard after checking access, outside the shared connection.
        // Recheck the session and role before returning data or writing. Neither route uses RequestKeys.
        val body = readBody()
        val tsv = body["tsv"] as? String ?: fail(400, "Вставьте таблицу из раздела «Контакты».")
        val contacts = parseNeercContacts(tsv)
        val process = {
            authorize()
            neercRoster.process(contacts, body, apply)
        }
        return if (apply) domain.db.transaction(process) else domain.db.access(process)
    }

    fun handle(
        path: String, method: String, token: String?, csrf: String?, requestKey: String?,
        query: Data, body: Data,
    ): Data {
        val post = method == "POST"
        // A busy source database must not hold the tracker's shared connection.
        if (!post && path == "/api/hall-checks") {
            domain.db.access { domain.organizer(sessions.authenticate(token, false, null).userId) }
            return hallChecks?.list() ?: fail(404, "Источник проверок залов не настроен.")
        }
        return domain.db.access {
            sessions.cleanup()
            val session = sessions.authenticate(token, post, csrf)
            val actor = session.userId
            // A volunteer login opens only the personal task workspace.
            if (!session.user.profile.hasWebAccess) {
                val allowed = if (post) taskRoute.matchEntire(path)?.groupValues?.get(2) == "watch" || path in setOf("/api/me/telegram-link", "/api/tasks", "/api/logout", "/api/change-password", "/api/notifications/read", "/api/notifications/unread")
                    else path in setOf("/api/bootstrap", "/api/tasks", "/api/task-suggestions") ||
                        taskRoute.matchEntire(path)?.groupValues?.get(2) == ""
                if (!allowed) fail(403, "Действие недоступно в личном кабинете волонтёра.")
            }
            if (!post) return@access read(path, session, query)
            if (path == "/api/logout") {
                sessions.logout(session)
                return@access ok
            }
            val key = requestKeys.parse(requestKey)
            inboxRoute.matchEntire(path)?.let { route ->
                return@access domain.db.transaction {
                    val user = domain.manager(actor)
                    val taskId = id(route.groupValues[1])
                    val decision = route.groupValues[2]
                    val receipt = requestKeys.apply(actor, key, path, body) {
                        domain.teamInbox.review(user, taskId, decision, body)
                    }
                    domain.teamInbox.verifyReceipt(user, taskId, receipt)
                    receipt
                }
            }
            val editRoute = taskRoute.matchEntire(path)?.takeIf { it.groupValues[2] in listOf("status", "text") }
            if (editRoute != null) {
                val task = id(editRoute.groupValues[1])
                return@access domain.db.transaction {
                    requestKeys.apply(actor, key, path, body) {
                        if (editRoute.groupValues[2] == "text") {
                            domain.taskWorkflow.editText(actor, task, body)
                        } else {
                            domain.taskWorkflow.setStatus(actor, task, TaskStatus.fromInput(body["status"]),
                                TaskStatus.fromInput(body["expectedStatus"]), id(body["generation"]),
                                text(body["reason"] ?: "", "Комментарий", 2000, required = false))
                        }
                        ok
                    }
                    domain.task(actor, task, discussions)
                }
            }
            val resolution = questionRoute.matchEntire(path)?.takeIf { it.groupValues[2] in listOf("close", "reopen") }
            if (resolution != null) {
                val question = id(resolution.groupValues[1])
                return@access domain.db.transaction {
                    requestKeys.apply(actor, key, path, body) {
                        discussions.setResolution(actor, question, resolution.groupValues[2] == "close", body)
                        ok
                    }
                    discussions.resolutionDetail(actor, question)
                }
            }
            val team = teamRoute.matchEntire(path)
            if (team != null || path == "/api/teams") {
                val teamId = team?.let { id(it.groupValues[1]) }
                val action = team?.groupValues?.get(2)
                return@access domain.db.transaction {
                    val user = domain.manager(actor)
                    if (action == "/close-shift") {
                        val target = checkNotNull(teamId)
                        domain.teams.requireManage(user, target)
                        return@transaction requestKeys.apply(actor, key, path, body) {
                            mapOf("archivedCount" to domain.teams.closeShift(target))
                        }
                    }
                    // Cache only a receipt. Pool visibility can change before an authorized retry.
                    val receipt = requestKeys.apply(actor, key, path, body) {
                        if (action == "/delete") {
                            domain.teams.delete(user, checkNotNull(teamId), body)
                            ok
                        } else mapOf("id" to domain.teams.save(user, teamId, body))
                    }
                    if (action == "/delete") receipt else domain.teams.detail(user, receipt.requiredLong("id"))
                }
            }
            if (path == "/api/volunteers/preview") {
                return@access mapOf("volunteers" to domain.pool.preview(actor, AssignmentSelection.parse(body)))
            }
            // Invitation URLs are single-use secrets and never enter the response cache.
            val cacheKey = key?.takeUnless { path == "/api/me/telegram-link" || volunteerRoute.matchEntire(path)?.groupValues?.get(2) == "link" }
            requestKeys.apply(actor, cacheKey, path, body) { mutate(path, actor, body, session) }
        }
    }

    private fun read(path: String, session: Session, query: Data): Data {
        val actor = session.userId
        return when (path) {
            "/api/bootstrap" -> bootstrap(session, query.string("since"))
            "/api/team-inbox" -> mapOf("tasks" to domain.teamInbox.list(domain.manager(actor), query.string("view").ifEmpty { "pending" }))
            "/api/tasks" -> mapOf("tasks" to domain.listTasks(actor, TaskFilter.parse(query)))
            "/api/task-suggestions" -> mapOf("tasks" to domain.taskQueries.suggestions(actor, query.string("q")))
            "/api/volunteers" -> mapOf("volunteers" to domain.pool.list(actor, query["teamId"]?.let(::id)))
            "/api/questions" -> mapOf("questions" to discussions.list(actor, query.string("box").ifEmpty { "incoming" }))
            "/api/deliveries" -> deliveries.list(actor)
            else -> {
                teamRoute.matchEntire(path)?.let { team ->
                    if (team.groupValues[2].isNotEmpty()) fail(404, "Запрос не найден.")
                    return domain.teams.detail(domain.organizer(actor), id(team.groupValues[1]))
                }
                val match = taskRoute.matchEntire(path)
                if (match == null || match.groupValues[2].isNotEmpty()) fail(404, "Запрос не найден.")
                domain.task(actor, id(match.groupValues[1]), discussions)
            }
        }
    }

    // Called after authentication under db.access. A global invalidation may cause an
    // extra refresh, but never requires duplicating the authorization rules per view.
    private fun bootstrap(session: Session, since: String): Data {
        val changes = domain.db.one("SELECT total_changes() AS local, data_version AS external FROM pragma_data_version")!!
        val revision = hashToken("$revisionEpoch:${session.tokenHash}:${changes.requiredLong("local")}:${changes.requiredLong("external")}")
        val status = mapOf("revision" to revision, "telegram" to bot.status())
        if (since == revision) return status + ("unchanged" to true)
        return domain.bootstrap(session.userId) + status + mapOf("csrf" to session.csrf,
            "hallChecksEnabled" to (hallChecks != null && session.user.profile.hasWebAccess))
    }

    private fun mutate(path: String, actor: Long, body: Data, session: Session): Data {
        when (path) {
            "/api/tasks" -> return mapOf("tasks" to domain.taskWorkflow.createTask(actor, TaskDraft.parse(body)))
            "/api/notifications/unread" -> {
                domain.restoreUnread(actor, id(body["id"]), text(body["readAt"], "Время прочтения", 64))
                return ok
            }
            "/api/notifications/read" -> {
                domain.markNotificationsRead(actor, ids(body["ids"]))
                return ok
            }
            "/api/board/tag-sets" -> return domain.saveBoardTagSets(actor, body)
            "/api/me/telegram-link" -> return bot.createLink(actor, actor)
            "/api/admin/settings" -> return eventSettings.settings(actor, body)
            "/api/admin/tags" -> return eventSettings.tag(actor, body)
            "/api/admin/users" -> return accounts.save(actor, body, session.tokenHash).response()
            "/api/change-password" -> {
                sessions.changePassword(session, body["currentPassword"], body["password"])
                return ok
            }
        }
        taskRoute.matchEntire(path)?.let { match ->
            val task = id(match.groupValues[1])
            return when (match.groupValues[2]) {
                "watch" -> TaskWatchers(domain).manage(actor, task, body["userId"]?.let(::id) ?: actor, body["watching"] as? Boolean ?: fail(400, "Укажите состояние подписки."))
                "options" -> domain.taskWorkflow.updateTaskOptions(actor, task, TaskOptions.parse(body))
                "claim" -> domain.taskWorkflow.claim(actor, task)
                "assign" -> domain.taskWorkflow.assign(actor, task, AssignmentSelection.parse(body))
                "reassign" -> {
                    val people = body["volunteerIds"] as? List<*> ?: fail(400, "Укажите полный список исполнителей.")
                    domain.taskWorkflow.reassign(actor, task, id(body["generation"]), people.mapTo(mutableSetOf(), ::id))
                }
                "transfer" -> domain.taskWorkflow.transfer(actor, task, id(body["generation"]), id(body["volunteerId"]),
                    id(body["targetTaskId"]), id(body["targetGeneration"]))
                "complete" -> {
                    domain.taskWorkflow.complete(actor, task)
                    domain.task(actor, task, discussions)
                }
                "cancel" -> domain.taskWorkflow.cancel(actor, task, text(body["reason"], "Причина", 2000))
                "reset" -> domain.taskWorkflow.reset(actor, task, text(body["reason"], "Причина", 2000))
                "questions" -> discussions.create(actor, task, QuestionInput.parse(body))
                else -> fail(404, "Действие не найдено.")
            }
        }
        volunteerRoute.matchEntire(path)?.let { match ->
            val target = id(match.groupValues[1])
            return if (match.groupValues[2] == "tags") domain.pool.savePersonalTags(actor, target, body) else bot.createLink(actor, target)
        }
        questionRoute.matchEntire(path)?.let { match ->
            val question = id(match.groupValues[1])
            return when (match.groupValues[2]) {
                "reply" -> discussions.reply(actor, question, text(body["body"], "Ответ", 10000))
                "forward" -> discussions.forward(actor, question, QuestionInput.parse(body, forwarding = true))
                else -> fail(404, "Действие не найдено.")
            }
        }
        deliveryRoute.matchEntire(path)?.let { return deliveries.retry(actor, id(it.groupValues[1])) }
        fail(404, "Действие не найдено.")
    }
}
