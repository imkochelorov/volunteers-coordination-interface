package coordination

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.sql.SQLException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch

class TaskCompletionTest {
    @Test
    fun telegramOnlyAuthorReceivesEachCommittedOutcomeInBothModes() {
        for (scope in listOf(null, "shemplo:local_test_bot")) Database(":memory:").use { db ->
            val owner = db.insert("""INSERT INTO users(name,roles) VALUES ('Manager','["admin","manager"]')""")
            val author = db.insert("""INSERT INTO users(name,roles,manager_id,telegram_id,chat_id)
                VALUES ('Author','["volunteer"]',?,42,42)""", owner)
            val domain = Domain(db)
            val workflow = domain.taskWorkflow
            val task = workflow.createTask(author, TaskDraft.parse(mapOf("title" to "Нужен кабель"))).single().requiredLong("id")
            val messages = mutableListOf<String>()
            val outbox = TelegramOutbox(domain, TelegramApi { _, payload ->
                assertEquals(42L, payload.longOrNull("chat_id"))
                messages += payload.string("text")
                mapOf("message_id" to messages.size)
            }, scope)
            workflow.claim(owner, task)
            workflow.complete(owner, task)
            repeat(2) { outbox.drain() }
            assertEquals(2, messages.size)
            assertEquals(true, listOf("Нужен кабель", domain.rawTask(task).identifier, "Выполнена").all { it in messages.last() })

            fun correct(to: TaskStatus) {
                val state = domain.rawTask(task)
                workflow.setStatus(owner, task, to, state.status, state.generation, "По просьбе зала")
            }
            correct(TaskStatus.QUEUED)
            outbox.drain()
            assertEquals(true, "В очереди" in messages.last() && "По просьбе зала" in messages.last())
            workflow.cancel(owner, task, "Запасной кабель найден")
            outbox.drain()
            assertEquals(true, "Отменена" in messages.last() && "Запасной кабель найден" in messages.last())
            correct(TaskStatus.IN_PROGRESS)
            correct(TaskStatus.DONE)
            outbox.drain()
            assertEquals(6, messages.size)
            assertEquals(true, "Выполнена" in messages.last())

            correct(TaskStatus.QUEUED)
            workflow.assign(owner, task, AssignmentSelection.parse(mapOf("volunteerIds" to listOf(author))))
            outbox.drain()
            val ownNotices = messages.count { "Manager ·" in it }
            workflow.accept(author, task, domain.rawTask(task).generation)
            workflow.complete(author, task, domain.rawTask(task).generation)
            outbox.drain()
            assertEquals(ownNotices, messages.count { "Manager ·" in it })
        }
    }

    @Test
    fun claimantMustStillSeeTaskAndWebCompletionReturnsItsDetail() {
        Database(":memory:").use { db ->
            val actor = db.insert("""INSERT INTO users(name,roles) VALUES ('Staff','["organizer"]')""")
            val domain = Domain(db)
            val task = domain.taskWorkflow.createTask(actor, TaskDraft.parse(mapOf("title" to "Setup")))
                .single().requiredLong("id")
            domain.taskWorkflow.claim(actor, task)
            db.execute("UPDATE users SET roles=? WHERE id=?", json(listOf("volunteer")), actor)
            val error = assertThrows(AppError::class.java) { domain.taskWorkflow.complete(actor, task, 1) }
            assertEquals(403, error.status)
            assertEquals(TaskStatus.IN_PROGRESS, domain.rawTask(task).status)
            assertEquals(2L, db.one("SELECT count(*) AS n FROM audit WHERE task_id=?", task)?.get("n"))

            db.execute("UPDATE users SET roles=? WHERE id=?", json(listOf("organizer")), actor)
            db.execute("INSERT INTO sessions(token_hash,user_id,csrf,expires_at) VALUES (?,?,?,?)",
                hashToken("test-session"), actor, "test-csrf", Long.MAX_VALUE)
            val discussions = Discussions(domain)
            Telegram(domain, discussions, Config(), null).use { bot ->
                val response = Api(domain, discussions, bot).handle("/api/tasks/$task/complete", "POST",
                    "test-session", "test-csrf", "complete-once", emptyMap(), emptyMap())
                assertEquals("done", response["status"])
                assertEquals(3, response["history"].listOrEmpty().size)
                assertEquals(domain.task(actor, task), response)
            }
        }
    }

    @Test
    fun directCorrectionSupportsEveryPairAndNoOpWithoutInventingAnExecutor() {
        Database(":memory:").use { db ->
            val owner = db.insert("""INSERT INTO users(name,roles) VALUES ('Owner','["manager"]')""")
            val person = db.insert("""INSERT INTO users(name,roles,manager_id) VALUES ('Helper','["volunteer"]',?)""", owner)
            val domain = Domain(db)
            val workflow = domain.taskWorkflow
            for (from in TaskStatus.entries) for (to in TaskStatus.entries) {
                val task = workflow.createTask(owner, TaskDraft.parse(mapOf("title" to "Status"))).single().requiredLong("id")
                val before = if (from == TaskStatus.QUEUED) 1L else {
                    workflow.setStatus(owner, task, from, TaskStatus.QUEUED, 1, "")
                    2L
                }
                val historySize = domain.task(owner, task)["history"].listOrEmpty().size
                workflow.setStatus(owner, task, to, from, before, "Исправлено по журналу")
                val detail = domain.task(owner, task)
                assertEquals(to.code, detail["status"])
                val increment = if (to == from) 0 else 1
                assertEquals(before + increment, detail["generation"])
                assertEquals(historySize + increment, detail["history"].listOrEmpty().size)
                assertEquals(null, detail["claimedBy"])
                if (to != from) {
                    val entry = detail["history"].objects().first()
                    assertEquals("Статус исправлен", entry["event"])
                    assertEquals(owner, entry.requiredLong("actorId"))
                    assertEquals(mapOf("from" to from.code, "to" to to.code, "reason" to "Исправлено по журналу"), entry["data"])
                }
                if (to == TaskStatus.IN_PROGRESS) {
                    assertEquals(true, detail["canAssign"])
                    assertEquals(true, detail["canClaim"])
                    val free = domain.listTasks(owner, TaskFilter.parse(mapOf("assignment" to "free")))
                    assertEquals(true, free.any { it.requiredLong("id") == task })
                    val assigned = workflow.assign(owner, task, AssignmentSelection.parse(mapOf("volunteerIds" to listOf(person))))
                    assertEquals("in_progress", assigned["status"])
                    assertEquals(listOf(Assignment(person, null)), assigned["assignments"])
                }
            }
        }
    }

    @Test
    fun correctionsRequireAWorkingResponsibleWebAccountAndReleaseOldPersonalClaims() {
        Database(":memory:").use { db ->
            val hall = db.one("SELECT id FROM tags WHERE kind='hall' LIMIT 1")!!.requiredLong("id")
            fun user(name: String, role: String) = db.insert("INSERT INTO users(name,roles,home_hall_id) VALUES (?,?,?)",
                name, json(listOf(role)), hall)
            val author = user("Author", "organizer")
            val claimant = user("Claimant", "organizer")
            val manager = user("Manager", "manager")
            val volunteer = user("Volunteer", "volunteer")
            val admin = user("Admin", "admin")
            val domain = Domain(db)
            val workflow = domain.taskWorkflow
            val task = workflow.createTask(author, TaskDraft.parse(mapOf("title" to "Setup", "hallIds" to listOf(hall)))).single().requiredLong("id")
            fun canSet(who: Long) = domain.task(who, task)["canSetStatus"]
            fun correct(who: Long, destination: TaskStatus) {
                val current = domain.rawTask(task)
                workflow.setStatus(who, task, destination, current.status, current.generation, "")
            }
            assertEquals(false, canSet(manager))
            assertEquals(403, assertThrows(AppError::class.java) { correct(manager, TaskStatus.DONE) }.status)
            workflow.claim(claimant, task)
            assertEquals(true, canSet(claimant))
            correct(claimant, TaskStatus.DONE)
            assertEquals(true, canSet(claimant))
            correct(claimant, TaskStatus.QUEUED)
            assertEquals(null, domain.rawTask(task).claimedBy)
            assertEquals(false, canSet(claimant))
            val history = domain.task(author, task)["history"].objects()
            assertEquals(claimant, history.first()["data"].objectOrEmpty().requiredLong("previousClaimedBy"))
            workflow.claim(claimant, task)
            correct(author, TaskStatus.CANCELLED)
            db.execute("UPDATE users SET active=0 WHERE id=?", claimant)
            assertEquals(403, assertThrows(AppError::class.java) { correct(claimant, TaskStatus.QUEUED) }.status)
            correct(admin, TaskStatus.IN_PROGRESS)
            assertEquals(null, domain.rawTask(task).claimedBy)
            db.execute("UPDATE users SET manager_id=? WHERE id=?", manager, volunteer)
            workflow.assign(manager, task, AssignmentSelection.parse(mapOf("volunteerIds" to listOf(volunteer))))
            assertEquals(true, canSet(manager))
            assertEquals(false, canSet(volunteer))
            assertEquals(403, assertThrows(AppError::class.java) { correct(volunteer, TaskStatus.DONE) }.status)
            correct(manager, TaskStatus.CANCELLED)
            db.execute("UPDATE users SET home_hall_id=NULL WHERE id IN (?,?)", author, manager)
            for (who in listOf(author, manager)) {
                assertEquals(false, canSet(who))
                assertEquals(403, assertThrows(AppError::class.java) { correct(who, TaskStatus.QUEUED) }.status)
            }
            correct(admin, TaskStatus.QUEUED)
            assertEquals(true, domain.listTasks(admin, TaskFilter.parse(emptyMap())).single()["canSetStatus"])
        }
    }

    @Test
    fun concurrentTextAndResolutionCorrectionsRejectTheSecondWriter(@TempDir dir: Path) {
        val path = dir.resolve("edits.sqlite").toString()
        Database(path).use { db ->
            val owner = db.insert("""INSERT INTO users(name,roles) VALUES ('Owner','["admin"]')""")
            val domain = Domain(db)
            val task = domain.taskWorkflow.createTask(owner, TaskDraft.parse(mapOf("title" to "Исходное"))).single().requiredLong("id")
            val discussions = Discussions(domain)
            val qid = discussions.create(owner, task, QuestionInput("Как найти холл?")).requiredLong("id")
            discussions.setResolution(owner, qid, true, emptyMap())
            Database(path).use { second ->
                fun race(action: (Domain, Int) -> Unit): List<Int> {
                    val gate = CountDownLatch(1)
                    val calls = listOf(domain, Domain(second)).mapIndexed { index, writer -> CompletableFuture.supplyAsync {
                        gate.await()
                        try {
                            action(writer, index)
                            200
                        } catch (error: AppError) {
                            error.status
                        }
                    } }
                    gate.countDown()
                    return calls.map { it.join() }.sorted()
                }
                assertEquals(listOf(200, 409), race { writer, i ->
                    writer.taskWorkflow.editText(owner, task, mapOf("title" to "Правка $i", "description" to "", "expectedTextVersion" to 1))
                })
                assertEquals(listOf(200, 409), race { writer, _ ->
                    Discussions(writer).setResolution(owner, qid, false, mapOf("expectedVersion" to 2))
                })
            }
            val detail = domain.task(owner, task)
            val events = detail["history"].objects().map { it["event"] }
            assertEquals(1, events.count { it == "Изменён текст задачи" })
            assertEquals(1, events.count { it == "Вопрос снова открыт" })
            assertEquals(2L, detail["textVersion"])
        }
    }

    @Test
    fun editedLongDescriptionsRefreshExistingTelegramCardsAndReplacePendingContinuation() {
        Database(":memory:").use { db ->
            val owner = db.insert("""INSERT INTO users(name,roles) VALUES ('Owner','["manager"]')""")
            val volunteer = db.insert("""INSERT INTO users(name,roles,manager_id,chat_id) VALUES ('Person','["volunteer"]',?,42)""", owner)
            val domain = Domain(db)
            val workflow = domain.taskWorkflow
            val task = workflow.createTask(owner, TaskDraft.parse(mapOf("title" to "Лекция",
                "description" to "О".repeat(9000) + "Старый конец"))).single().requiredLong("id")
            workflow.assign(owner, task, AssignmentSelection.parse(mapOf("volunteerIds" to listOf(volunteer))))
            val messages = mutableListOf<Pair<String, String>>()
            val outbox = TelegramOutbox(domain, TelegramApi { method, payload ->
                messages += method to payload.string("text")
                mapOf("message_id" to messages.size)
            })
            outbox.drain() // The original card exists; the long tail is still queued.
            messages.clear()
            val edit = mapOf("title" to "Лекция 2", "description" to "Н".repeat(9500) + "Новый конец", "expectedTextVersion" to 1)
            workflow.editText(owner, task, edit)
            repeat(3) { outbox.drain() }
            assertEquals(1, messages.count { (method, text) -> method == "editMessageText" && "Лекция 2" in text })
            assertEquals(0, messages.count { (_, text) -> "Старый конец" in text })
            assertEquals(1, messages.count { (method, text) -> method == "sendMessage" && "Новый конец" in text })
            domain.refresh(task)
            repeat(2) { outbox.drain() }
            assertEquals(1, messages.count { (method, text) -> method == "sendMessage" && "Новый конец" in text })
        }
    }

    @Test
    fun reopeningLegacyUnroutedTasksEntersInboxAndPreservesPreviousReviews() {
        Database(":memory:").use { db ->
            val owner = db.insert("""INSERT INTO users(name,roles) VALUES ('Owner','["manager"]')""")
            val domain = Domain(db)
            val team = domain.teams.list(domain.manager(owner)).first().requiredLong("id")
            val workflow = domain.taskWorkflow
            fun seed(status: TaskStatus, teamIds: List<Long> = emptyList()): Long {
                val task = workflow.createTask(owner, TaskDraft.parse(mapOf("title" to "Setup", "teamIds" to teamIds))).single().requiredLong("id")
                workflow.setStatus(owner, task, status, TaskStatus.QUEUED, 1, "")
                db.execute("DELETE FROM team_intake WHERE task_id=?", task)
                return task
            }
            val done = seed(TaskStatus.DONE)
            val cancelled = seed(TaskStatus.CANCELLED)
            val linked = seed(TaskStatus.DONE, listOf(team))
            workflow.setStatus(owner, done, TaskStatus.QUEUED, TaskStatus.DONE, 2, "")
            workflow.setStatus(owner, cancelled, TaskStatus.IN_PROGRESS, TaskStatus.CANCELLED, 2, "")
            workflow.setStatus(owner, linked, TaskStatus.IN_PROGRESS, TaskStatus.DONE, 2, "")
            fun inbox(view: String) = domain.teamInbox.list(domain.manager(owner), view).map { it.requiredLong("id") }.toSet()
            assertEquals(setOf(done, cancelled), inbox("pending"))
            domain.teamInbox.review(domain.manager(owner), done, "reject", emptyMap())
            workflow.setStatus(owner, done, TaskStatus.DONE, TaskStatus.QUEUED, 3, "")
            workflow.setStatus(owner, done, TaskStatus.QUEUED, TaskStatus.DONE, 4, "")
            assertEquals(setOf(cancelled), inbox("pending"))
            assertEquals(setOf(done), inbox("reviewed"))
            assertEquals("reject", db.one("SELECT decision FROM team_intake_reviews WHERE task_id=? AND manager_id=?", done, owner)?.get("decision"))
        }
    }

    @Test
    fun correctionRollsBackOnOutboxFailureAndSimultaneousCorrectionsHaveOneWinner(@TempDir dir: Path) {
        val path = dir.resolve("status.sqlite").toString()
        Database(path).use { db ->
            val owner = db.insert("""INSERT INTO users(name,roles) VALUES ('Owner','["manager"]')""")
            val helper = db.insert("""INSERT INTO users(name,roles,manager_id) VALUES ('Helper','["volunteer"]',?)""", owner)
            val domain = Domain(db)
            val workflow = domain.taskWorkflow
            val task = workflow.createTask(owner, TaskDraft.parse(mapOf("title" to "Status"))).single().requiredLong("id")
            val assigned = workflow.assign(owner, task, AssignmentSelection.parse(mapOf("volunteerIds" to listOf(helper))))
            val generation = assigned.requiredLong("generation")
            workflow.accept(helper, task, generation)
            db.execute("INSERT INTO telegram_state(user_id,task_id,generation) VALUES (?,?,?)", helper, task, generation)
            val before = domain.task(owner, task)
            db.execute("""CREATE TRIGGER reject_refresh BEFORE INSERT ON outbox
                BEGIN SELECT RAISE(FAIL,'fixture storage error'); END""")
            assertThrows(SQLException::class.java) {
                workflow.setStatus(owner, task, TaskStatus.QUEUED, TaskStatus.IN_PROGRESS, generation, "")
            }
            assertEquals(before, domain.task(owner, task))
            assertEquals(generation, db.one("SELECT generation FROM telegram_state WHERE task_id=?", task)?.requiredLong("generation"))
            db.execute("DROP TRIGGER reject_refresh")
            Database(path).use { second ->
                val ready = CountDownLatch(1)
                val changes = listOf(workflow to TaskStatus.DONE, Domain(second).taskWorkflow to TaskStatus.CANCELLED)
                    .map { (work, target) -> CompletableFuture.supplyAsync {
                        ready.await()
                        try {
                            work.setStatus(owner, task, target, TaskStatus.IN_PROGRESS, generation, "")
                            200
                        } catch (error: AppError) {
                            error.status
                        }
                    } }
                ready.countDown()
                assertEquals(listOf(200, 409), changes.map { it.join() }.sorted())
            }
            val after = domain.task(owner, task)
            assertEquals(generation + 1, after["generation"])
            assertEquals(1, after["history"].objects().count { it["event"] == "Статус исправлен" })
            assertEquals(null, db.one("SELECT 1 FROM telegram_state WHERE task_id=?", task))
        }
    }
}
