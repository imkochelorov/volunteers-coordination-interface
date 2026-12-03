package coordination

// Keep the predicate identical to the partial index in schema.sql. Queries using it
// join tasks (status) or address questions directly, so state is unambiguous.
internal const val ACTIVE_QUESTIONS = "state IN ('open','answered')"

private enum class QuestionSource(val code: String) { WEB("web"), VOLUNTEER("volunteer") }

private enum class QuestionState(val code: String, val expectedAction: String) {
    OPEN("open", "Ожидается ответ"),
    ANSWERED("answered", "Ожидается подтверждение решения"),
    CLOSED("closed", "Вопрос решён"),
}

internal enum class Urgency(val code: String) { NORMAL("normal"), URGENT("urgent") }

internal data class QuestionInput(
    val body: String,
    val tagIds: List<Long> = emptyList(),
    val blocking: Boolean = false,
    val urgency: Urgency = Urgency.NORMAL,
) {
    companion object {
        fun parse(input: Data, forwarding: Boolean = false): QuestionInput {
            val body = if (forwarding) text(input["body"] ?: "", "Пояснение", 10000, false)
                else text(input["body"], "Вопрос", 10000)
            val urgency = if (input.string("urgency") == "urgent") Urgency.URGENT else Urgency.NORMAL
            return QuestionInput(body, ids(input["tagIds"]), input.booleanOrDefault("blocking", false), urgency)
        }
    }
}

private enum class QuestionBox(val code: String) {
    INCOMING("incoming"), OUTGOING("outgoing"), VOLUNTEER("volunteer"), UNADDRESSED("unaddressed"),
}

private data class Question(
    val id: Long,
    val taskId: Long,
    val taskIdentifier: String,
    val title: String,
    val hallId: Long?,
    val asker: Long,
    val controller: Long,
    val source: QuestionSource,
    val forwarded: Boolean,
    val tagIds: Set<Long>,
    val blocking: Boolean,
    val urgency: Urgency,
    val state: QuestionState,
    val resolutionVersion: Long,
    val createdAt: String,
    val updatedAt: String,
) {
    val shared: Boolean get() = source == QuestionSource.WEB || forwarded
    val closed: Boolean get() = state == QuestionState.CLOSED
    val taskLabel: String get() = "$taskIdentifier «$title»"

    fun includes(actor: Long): Boolean = actor == asker || actor == controller
}

class Discussions(private val domain: Domain) {
    private val db = domain.db
    private val select = """SELECT q.*,t.title AS task_title,t.hall_id,${taskIdentifierSql("t")} AS task_identifier
        FROM questions q JOIN tasks t ON t.id=q.task_id"""
    private val openShared = "$ACTIVE_QUESTIONS AND (q.source='web' OR q.forwarded=1)"
    private val queueOrder = "ORDER BY (q.blocking=1) DESC, (q.urgency='urgent') DESC, q.id DESC"
    // Writers store integer tag IDs. Pass other JSON representations to the same exact check as task visibility.
    private val candidateTags = """EXISTS (SELECT 1 FROM json_each(q.tag_ids) tag
        WHERE tag.type!='integer' OR tag.value IN (SELECT value FROM json_each(?)))"""

    private fun question(id: Long): Question =
        db.one("$select WHERE q.id=?", id)?.let(::read) ?: fail(404, "Вопрос не найден.")

    private fun read(row: Data) = Question(
        id = row.requiredLong("id"),
        taskId = row.requiredLong("task_id"),
        taskIdentifier = row.string("task_identifier"),
        title = row.string("task_title"),
        hallId = row.longOrNull("hall_id"),
        asker = row.requiredLong("asked_by"),
        controller = row.requiredLong("controller_id"),
        source = QuestionSource.entries.first { it.code == row.string("source") },
        forwarded = row.enabled("forwarded"),
        tagIds = row.jsonList("tag_ids").map { it.exactLongOrNull() ?: error("Invalid question tag") }.toSet(),
        blocking = row.enabled("blocking"),
        urgency = Urgency.entries.first { it.code == row.string("urgency") },
        state = QuestionState.entries.first { it.code == row.string("state") },
        resolutionVersion = row.requiredLong("resolution_version"),
        createdAt = row.string("created_at"),
        updatedAt = row.string("updated_at"),
    )

    private inner class Audience {
        private val membersByTag by lazy(LazyThreadSafetyMode.NONE) {
            buildMap<Long, MutableList<Long>> {
                for (row in db.all("SELECT id,tag_ids FROM users WHERE active=1 AND tag_ids!='[]' ORDER BY id")) {
                    val id = row.requiredLong("id")
                    for (tag in row.jsonList("tag_ids")) {
                        val tagId = tag.exactLongOrNull() ?: continue
                        val members = getOrPut(tagId) { mutableListOf() }
                        if (members.lastOrNull() != id) members.add(id)
                    }
                }
            }
        }
        private val byTagSet = mutableMapOf<Set<Long>, List<Long>>()

        fun recipients(question: Question): List<Long> = when {
            !question.shared -> listOf(question.controller)
            question.tagIds.isEmpty() -> emptyList()
            question.tagIds.size == 1 -> membersByTag[question.tagIds.first()].orEmpty()
            else -> byTagSet.getOrPut(question.tagIds) {
                question.tagIds.flatMap { membersByTag[it].orEmpty() }.distinct().sorted()
            }
        }
    }

    private fun addressedTo(user: Member, question: Question): Boolean =
        question.shared && user.profile.tagIds.any { it in question.tagIds }

    private fun visible(user: Member, question: Question): Boolean =
        user.isAdmin || question.includes(user.id) || addressedTo(user, question) ||
            (user.profile.hasWebAccess && question.shared && question.tagIds.isEmpty())

    internal fun canSee(user: Member, id: Long): Boolean = visible(user, question(id))
    internal fun isParticipant(user: Member, id: Long): Boolean = question(id).let {
        it.includes(user.id) || addressedTo(user, it) || db.one(
            "SELECT 1 FROM question_watchers WHERE question_id=? AND user_id=?", id, user.id) != null
    }

    private fun interested(question: Question): List<Long> {
        val thread = db.all("SELECT user_id FROM question_watchers WHERE question_id=?", question.id)
            .map { it.requiredLong("user_id") }
        val subscribers = TaskWatchers(domain).subscribers(domain.rawTask(question.taskId))
        return (thread + subscribers).distinct().filter {
            val user = domain.user(it)
            user.profile.active && visible(user, question)
        }
    }

    private fun subscribeMentions(question: Question, body: String, wholeTask: Boolean) {
        val watchers = TaskWatchers(domain)
        for (person in watchers.mentioned(body)) {
            if (!visible(person, question)) continue
            if (wholeTask && (person.profile.hasWebAccess || domain.rawTask(question.taskId).authorId == person.id ||
                    domain.assigned(question.taskId, person.id))) {
                watchers.set(person.id, question.taskId, true)
            } else {
                db.execute("INSERT OR IGNORE INTO question_watchers(question_id,user_id) VALUES (?,?)", question.id, person.id)
            }
        }
    }

    private fun responses(questions: List<Question>, audience: Audience = Audience()): List<Data> =
        questions.chunked(400).flatMap { batch ->
            val ids = batch.map(Question::id).toTypedArray()
            val placeholders = ids.joinToString(",") { "?" }
            val messages = db.all(
                """SELECT question_id,id,author_id AS authorId,body,created_at AS createdAt FROM question_messages
                    WHERE question_id IN ($placeholders) ORDER BY question_id,id""",
                *ids,
            ).groupBy({ it.requiredLong("question_id") }) { it - "question_id" }
            batch.map { q ->
                mapOf(
                    "id" to q.id, "taskId" to q.taskId, "askedBy" to q.asker, "controllerId" to q.controller,
                    "source" to q.source.code, "forwarded" to q.forwarded, "tagIds" to q.tagIds,
                    "resolutionVersion" to q.resolutionVersion,
                    "blocking" to q.blocking, "urgency" to q.urgency.code, "state" to q.state.code,
                    "createdAt" to q.createdAt, "updatedAt" to q.updatedAt, "recipientIds" to audience.recipients(q),
                    "expectedAction" to q.state.expectedAction, "messages" to messages[q.id].orEmpty(),
                    "taskIdentifier" to q.taskIdentifier, "taskTitle" to q.title, "hallId" to q.hallId,
                )
            }
        }

    private fun response(question: Question, audience: Audience): Data = responses(listOf(question), audience).single()

    fun forTask(user: Member, task: Long): List<Data> = db.access {
        val questions = db.all("$select WHERE q.task_id=? ORDER BY q.id", task).map(::read).filter { visible(user, it) }
        responses(questions)
    }

    fun list(actor: Long, box: String): List<Data> = db.access {
        val user = domain.actor(actor)
        val queue = QuestionBox.entries.firstOrNull { it.code == box } ?: fail(400, "Неизвестная очередь вопросов.")
        if (!user.profile.hasWebAccess && queue != QuestionBox.INCOMING) fail(403, "Эта очередь доступна организаторам.")
        val rows = when (queue) {
            QuestionBox.INCOMING -> {
                if (user.profile.tagIds.isEmpty()) return@access emptyList()
                db.all("$select WHERE $openShared AND $candidateTags $queueOrder", json(user.profile.tagIds))
            }
            QuestionBox.UNADDRESSED -> db.all("$select WHERE $openShared AND json_array_length(q.tag_ids)=0 $queueOrder")
            QuestionBox.OUTGOING -> db.all("$select WHERE q.controller_id=? OR q.asked_by=? $queueOrder", actor, actor)
            QuestionBox.VOLUNTEER -> db.all("$select WHERE q.source='volunteer' AND q.controller_id=? $queueOrder", actor)
        }
        val questions = rows.map(::read)
        responses(if (queue == QuestionBox.INCOMING) questions.filter { addressedTo(user, it) } else questions)
    }

    fun telegramThreads(actor: Long): List<Data> = db.access {
        val user = domain.actor(actor)
        if (user.profile.tagIds.isEmpty()) {
            return@access responses(db.all("$select WHERE $ACTIVE_QUESTIONS AND q.asked_by=? ORDER BY q.id DESC LIMIT 50", actor)
                .map(::read))
        }
        val tags = json(user.profile.tagIds)
        val questions = buildList {
            var before: Long? = null
            while (size < 50) {
                val cursor = if (before == null) "" else "AND q.id < ?"
                val args = listOfNotNull<Any>(actor, tags, before)
                val rows = db.all("""$select WHERE $ACTIVE_QUESTIONS AND
                    (q.asked_by=? OR ((q.source='web' OR q.forwarded=1) AND $candidateTags))
                    $cursor ORDER BY q.id DESC LIMIT 50""", *args.toTypedArray())
                rows.asSequence().map(::read).filter { it.asker == actor || addressedTo(user, it) }
                    .take(50 - size).toCollection(this)
                if (rows.size < 50) break
                before = rows.last().requiredLong("id")
            }
        }
        responses(questions)
    }

    private fun notify(question: Question, users: List<Long>, event: String, summary: String) {
        if (users.isEmpty()) return
        val recipients = users.distinct()

        val now = stamp()
        val telegramText by lazy {
            val latest = db.one("SELECT body FROM question_messages WHERE question_id=? ORDER BY id DESC LIMIT 1", question.id)
                ?.string("body").orEmpty()
            val preview = latest.substring(0, telegramTextEnd(latest, 2800))
            "$summary\nВопрос #${question.id}\n$preview\nОтветить: /reply ${question.id} текст ответа"
        }
        for (recipient in recipients) {
            val count = db.execute(
                "INSERT OR IGNORE INTO notifications(user_id,question_id,event_key,text,created_at) VALUES (?,?,?,?,?)",
                recipient, question.id, event, summary, now,
            )
            if (count == 0) continue
            val member = domain.user(recipient)
            val chat = member.chatId ?: continue
            if (!member.profile.active || chat <= 0 || chat != member.telegramId) continue
            domain.enqueue(
                "message", recipient, question.taskId, mapOf("text" to telegramText, "questionId" to question.id, "chatId" to chat),
                "notification:$recipient:$event",
            )
        }
    }

    private fun message(question: Long, actor: Long, body: String, now: String = stamp()): Long =
        db.insert("INSERT INTO question_messages(question_id,author_id,body,created_at) VALUES (?,?,?,?)", question, actor, body, now)

    internal fun create(actor: Long, taskId: Long, input: QuestionInput, generation: Long? = null): Data = db.transaction {
        val user = domain.actor(actor)
        val task = domain.rawTask(taskId)
        domain.read(user, taskId)
        domain.active(task, generation)
        val volunteer = user.isVolunteer && domain.assigned(taskId, actor) && actor != task.claimedBy &&
            (generation != null || !user.profile.hasWebAccess)
        if (!volunteer && !domain.canModify(user, task)) fail(403, "Вопрос создаёт автор или участник задачи.")
        val controller = if (volunteer) volunteerManager(user) else actor
        val tags = if (volunteer) emptyList() else domain.validateTags(input.tagIds)
        val blocking = !volunteer && input.blocking
        val now = stamp()
        val id = db.insert(
            """INSERT INTO questions(task_id,asked_by,controller_id,source,tag_ids,blocking,urgency,created_at,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?)""",
            taskId, actor, controller, if (volunteer) QuestionSource.VOLUNTEER.code else QuestionSource.WEB.code,
            json(tags), if (blocking) 1 else 0, input.urgency.code, now, now,
        )
        message(id, actor, input.body, now)
        val question = question(id)
        subscribeMentions(question, input.body, wholeTask = true)
        val audience = Audience()
        val label = if (blocking) "Блокирующий вопрос" else "Новый вопрос"
        notify(question, (audience.recipients(question) + interested(question)).filter { it != actor }, "question:$id:created", "$label по задаче ${question.taskLabel}")
        domain.record(taskId, actor, "Задан вопрос", mapOf("questionId" to id, "blocking" to blocking, "tagIds" to tags))
        domain.refresh(taskId)
        response(question, audience)
    }

    private fun volunteerManager(user: Member): Long {
        val manager = user.profile.managerId?.let(domain.members::find)
        if (manager == null || !manager.profile.active || !manager.isManager) {
            fail(409, "У вас не назначен активный менеджер. Обратитесь к администратору.")
        }
        return manager.id
    }

    internal fun reply(actor: Long, id: Long, body: String): Data = db.transaction {
        val question = question(id)
        if (!visible(domain.actor(actor), question)) fail(403, "Обсуждение недоступно.")
        requireOpen(question)
        val now = stamp()
        val messageId = message(id, actor, body, now)
        db.execute("INSERT OR IGNORE INTO question_watchers(question_id,user_id) VALUES (?,?)", id, actor)
        subscribeMentions(question, body, wholeTask = false)
        val state = if (actor == question.asker) QuestionState.OPEN else QuestionState.ANSWERED
        db.execute("UPDATE questions SET state=?,updated_at=? WHERE id=?", state.code, now, id)

        val audience = Audience()
        val managerReply = question.source == QuestionSource.VOLUNTEER && actor == question.controller
        val recipients = (listOf(question.controller, question.asker) + audience.recipients(question) + interested(question))
            .filter { it != actor && !(managerReply && it == question.asker) }
        notify(question, recipients, "question:$id:message:$messageId", "Новый ответ по задаче ${question.taskLabel}")
        if (managerReply) {
            domain.enqueue("message", question.asker, question.taskId, mapOf(
                "text" to "Ответ менеджера · Вопрос #$id\nЗадача ${question.taskLabel}\n$body",
                "questionId" to id, "chatId" to domain.user(question.asker).chatId, "forceReply" to true,
            ))
        }
        domain.record(question.taskId, actor, "Добавлен ответ на вопрос", mapOf("questionId" to id))
        domain.refresh(question.taskId)
        response(question.copy(state = state, updatedAt = now), audience)
    }

    internal fun forward(actor: Long, id: Long, input: QuestionInput): Data = db.transaction {
        domain.organizer(actor)
        val question = question(id)
        if (question.source != QuestionSource.VOLUNTEER || question.controller != actor) {
            fail(403, "Передать вопрос может менеджер, получивший его от волонтёра.")
        }
        requireOpen(question)
        val tags = domain.validateTags(input.tagIds)
        val now = stamp()
        if (input.body.isNotEmpty()) message(id, actor, input.body, now)
        db.execute(
            "UPDATE questions SET forwarded=1,tag_ids=?,blocking=?,urgency=?,state='open',updated_at=? WHERE id=?",
            json(tags), if (input.blocking) 1 else 0, input.urgency.code, now, id,
        )
        val updated = question.copy(forwarded = true, tagIds = tags.toSet(), blocking = input.blocking,
            urgency = input.urgency, state = QuestionState.OPEN, updatedAt = now)
        subscribeMentions(updated, input.body, wholeTask = false)
        val audience = Audience()
        val label = if (input.blocking) "Блокирующий вопрос" else "Вопрос волонтёра"
        notify(updated, (audience.recipients(updated) + interested(updated)).filter { it != actor }, key(), "$label по задаче ${question.taskLabel}")
        domain.record(question.taskId, actor, "Вопрос направлен получателям", mapOf("questionId" to id, "tagIds" to tags, "blocking" to input.blocking))
        domain.refresh(question.taskId)
        response(updated, audience)
    }

    private fun controlledQuestion(actor: Long, id: Long): Question {
        val user = domain.organizer(actor)
        val question = question(id)
        if (!user.isAdmin && question.controller != actor) {
            fail(403, "Изменить решение может автор вопроса или его менеджер.")
        }
        return question
    }

    internal fun resolutionDetail(actor: Long, id: Long): Data = response(controlledQuestion(actor, id), Audience())

    internal fun setResolution(actor: Long, id: Long, close: Boolean, input: Data): Unit = db.transaction {
        val question = controlledQuestion(actor, id)
        // Older clients may close the first round without a precondition. After a reopen
        // their original close request would otherwise be able to close the new round.
        val expected = if (!close || "expectedVersion" in input) id(input["expectedVersion"]) else null
        if (expected != null && expected != question.resolutionVersion ||
            expected == null && !question.closed && question.resolutionVersion > 1) {
            fail(409, "Состояние вопроса изменилось. Обновите обсуждение.")
        }
        val body = if (close) text(input["body"] ?: "", "Итоговое пояснение", 10000, false) else ""
        if (close && question.closed) return@transaction
        if (!close && !question.closed) fail(409, "Вопрос уже открыт.")
        val destination = if (close) QuestionState.CLOSED else QuestionState.OPEN
        val now = stamp()
        if (body.isNotEmpty()) {
            message(id, actor, body, now)
            subscribeMentions(question, body, wholeTask = false)
        }
        db.execute("UPDATE questions SET state=?,resolution_version=resolution_version+1,updated_at=? WHERE id=?",
            destination.code, now, id)
        val recipients = (Audience().recipients(question) + interested(question)).filter { it != actor }
        val event = "question:$id:${destination.code}:${question.resolutionVersion + 1}"
        if (close) {
            val volunteer = question.source == QuestionSource.VOLUNTEER
            val summary = "Вопрос по задаче ${question.taskLabel} решён"
            notify(question, recipients.filter { !volunteer || it != question.asker }, event, summary)
            if (volunteer) {
                val note = if (body.isEmpty()) "$summary." else "$summary.\n$body"
                domain.enqueue("message", question.asker, question.taskId, mapOf("text" to note, "questionId" to id, "chatId" to domain.user(question.asker).chatId))
            }
        } else {
            notify(question, (recipients + question.asker + question.controller).filter { it != actor },
                event, "Вопрос по задаче ${question.taskLabel} снова открыт")
        }
        domain.record(question.taskId, actor, if (close) "Решение вопроса подтверждено" else "Вопрос снова открыт",
            mapOf("questionId" to id))
        domain.refresh(question.taskId)
    }

    private fun requireOpen(question: Question) {
        if (question.closed) fail(409, "Обсуждение уже закрыто.")
    }
}
