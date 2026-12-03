package coordination

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class NotificationTest {
    @Test
    fun authorsGetProgressAndRetryingReadKeepsLaterEventsUnread() {
        Database(":memory:").use { db ->
            val domain = Domain(db)
            fun member(role: String) = db.insert("INSERT INTO users(name,roles) VALUES (?,?)", role, json(listOf(role)))
            val author = member("volunteer")
            val dispatcher = member("manager")
            val stranger = member("volunteer")
            val task = domain.taskWorkflow.createTask(author, TaskDraft.parse(mapOf("title" to "Bring water"))).single().requiredLong("id")
            fun notices(user: Long) = domain.bootstrap(user)["notifications"].objects()
            domain.taskWorkflow.claim(dispatcher, task)
            val notice = notices(author).single()
            assertEquals(task, notice["taskId"])
            assertNull(notice["readAt"])
            val shown = listOf(notice.requiredLong("id"))
            domain.markNotificationsRead(stranger, shown)
            assertNull(notices(author).single()["readAt"])
            domain.markNotificationsRead(author, shown)
            val read = notices(author).single()["readAt"]
            assertNotNull(read)
            domain.taskWorkflow.complete(dispatcher, task)
            domain.markNotificationsRead(author, shown)
            val latest = notices(author)
            assertEquals(listOf(null, read), latest.map { it["readAt"] })
            assertTrue(latest.first().string("text").contains("выполнена"))
            domain.restoreUnread(author, shown.single(), "older read")
            assertEquals(read, notices(author).last()["readAt"])
            domain.restoreUnread(author, shown.single(), read.toString())
            assertTrue(notices(author).all { it["readAt"] == null })
            assertTrue(notices(stranger).isEmpty())
            assertTrue(notices(dispatcher).isEmpty())
        }
    }

    @Test
    fun changesReachLinkedObserversOnceAndRecheckAccessOnRetry() {
        for (scope in listOf(null, "shemplo:test_bot")) Database(":memory:").use { db ->
            val domain = Domain(db)
            fun member(name: String, role: String, chat: Int) = db.insert(
                "INSERT INTO users(name,roles,telegram_id,chat_id) VALUES (?,?,?,?)", name, json(listOf(role)), chat, chat)
            val manager = member("Диспетчер", "admin", 51)
            val author = member("Автор", "volunteer", 52)
            val watcher = member("Наблюдатель", "organizer", 53)
            val former = member("Бывший наблюдатель", "manager", 54)
            val denied = member("Чужой волонтёр", "volunteer", 55)
            val task = domain.taskWorkflow.createTask(author, TaskDraft.parse(mapOf("title" to "Исходное"))).single().requiredLong("id")
            for (id in listOf(author, watcher, former, denied)) db.execute("INSERT OR IGNORE INTO task_watchers(task_id,user_id) VALUES (?,?)", task, id)
            domain.taskWorkflow.editText(manager, task, mapOf("title" to "Кабель", "description" to "", "expectedTextVersion" to 1))
            domain.taskWorkflow.editText(manager, task, mapOf("title" to "Кабель", "description" to "", "expectedTextVersion" to 2))
            db.execute("DELETE FROM task_watchers WHERE user_id=?", former)
            val sent = mutableListOf<Data>()
            val queue = TelegramOutbox(domain, TelegramApi { _, payload -> sent += payload; mapOf("message_id" to sent.size) }, scope)
            repeat(2) { queue.drain() }
            assertEquals(listOf(52L, 53L), sent.map { it.requiredLong("chat_id") }.sorted())
            assertTrue(sent.all { "Кабель" in it.string("text") && "Изменён текст" in it.string("text") })
            assertTrue(sent.all { "open:$task" in json(it["reply_markup"]) })

            val questions = Discussions(domain)
            val privateAuthor = member("Исполнитель", "volunteer", 56)
            db.execute("UPDATE users SET manager_id=? WHERE id=?", manager, privateAuthor)
            db.execute("UPDATE users SET roles=? WHERE id=?", json(listOf("manager","admin")), manager)
            domain.taskWorkflow.assign(manager, task, AssignmentSelection.parse(mapOf("volunteerIds" to listOf(privateAuthor))))
            questions.create(privateAuthor, task, QuestionInput("Личный вопрос"), domain.rawTask(task).generation)
            sent.clear()
            repeat(2) { queue.drain() }
            assertEquals(listOf(51L), sent.filter { "Личный вопрос" in it.string("text") }.map { it.requiredLong("chat_id") })
        }
    }

    @Test
    fun removedAssigneeGetsRemovalWithoutLaterTaskContents() {
        Database(":memory:").use { db ->
            val domain = Domain(db)
            val manager = db.insert("""INSERT INTO users(name,roles) VALUES ('Координатор','["manager"]')""")
            val former = db.insert("""INSERT INTO users(name,roles,manager_id,telegram_id,chat_id)
                VALUES ('Волонтёр','["volunteer"]',?,42,42)""", manager)
            val task = domain.taskWorkflow.createTask(manager, TaskDraft.parse(mapOf("title" to "Исходное"))).single().requiredLong("id")
            val generation = domain.taskWorkflow.assign(manager, task,
                AssignmentSelection.parse(mapOf("volunteerIds" to listOf(former)))).requiredLong("generation")
            val sent = mutableListOf<Data>()
            val queue = TelegramOutbox(domain, TelegramApi { _, payload -> sent += payload; mapOf("message_id" to sent.size) }, "shemplo:test")
            queue.drain()
            sent.clear()
            domain.taskWorkflow.editText(manager, task, mapOf("title" to "До снятия", "description" to "", "expectedTextVersion" to 1))
            domain.taskWorkflow.reassign(manager, task, generation, emptySet())
            domain.taskWorkflow.editText(manager, task, mapOf("title" to "Закрытая правка", "description" to "", "expectedTextVersion" to 2))
            repeat(2) { queue.drain() }
            assertTrue(sent.any { it.string("text").contains("снято") })
            assertTrue(sent.none { it.string("text").contains("правка") || it.string("text").contains("До снятия") })
            assertTrue(sent.none { json(it["reply_markup"]).contains("open:") })
        }
    }

    @Test
    fun mentionsInQuestionsAndRepliesSubscribeAtTheirOwnScope() {
        Database(":memory:").use { db ->
            val domain = Domain(db)
            val manager = db.insert("""INSERT INTO users(name,roles) VALUES ('Координатор','["admin"]')""")
            fun observer(login: String) = db.insert("""INSERT INTO users(name,login,roles) VALUES (?,?,'["organizer"]')""", login, login)
            val first = observer("first")
            val second = observer("second")
            val foreign = db.insert("""INSERT INTO users(name,login,roles) VALUES ('Чужой','third','["volunteer"]')""")
            val task = domain.taskWorkflow.createTask(manager, TaskDraft.parse(mapOf("title" to "Связь"))).single().requiredLong("id")
            val discussion = Discussions(domain)
            val q = discussion.create(manager, task, QuestionInput("@first @third кто возьмёт?")).requiredLong("id")
            discussion.reply(manager, q, "@second @third проверьте")
            assertTrue(TaskWatchers(domain).watching(first, task))
            assertFalse(TaskWatchers(domain).watching(second, task))
            assertFalse(TaskWatchers(domain).watching(foreign, task))
            assertTrue(discussion.isParticipant(domain.user(second), q))
            assertFalse(discussion.isParticipant(domain.user(foreign), q))
            assertTrue(db.one("SELECT 1 FROM notifications WHERE question_id=? AND user_id=?", q, second) != null)
        }
    }

    @Test
    fun retriesDeliverTaskChangesInCommitOrderWithoutHoldingOtherTasks() {
        Database(":memory:").use { db ->
            val domain = Domain(db)
            val manager = db.insert("""INSERT INTO users(name,roles) VALUES ('Координатор','["admin"]')""")
            val author = db.insert("""INSERT INTO users(name,roles,telegram_id,chat_id) VALUES ('Автор','["volunteer"]',19,19)""")
            fun task(name: String) = domain.taskWorkflow.createTask(author, TaskDraft.parse(mapOf("title" to name))).single().requiredLong("id")
            val first = task("Первая")
            val second = task("Вторая")
            domain.taskWorkflow.claim(manager, first)
            domain.taskWorkflow.complete(manager, first)
            domain.taskWorkflow.claim(manager, second)
            val delivered = mutableListOf<String>()
            var failOnce = true
            val outbox = TelegramOutbox(domain, TelegramApi { _, payload ->
                if (failOnce) {
                    failOnce = false
                    throw DeliveryError("Сеть недоступна")
                }
                delivered += payload.string("text")
                mapOf("message_id" to delivered.size)
            }, "shemplo:test")
            repeat(2) { outbox.drain() }
            assertEquals(1, delivered.size)
            assertTrue("Вторая" in delivered.single())
            db.execute("UPDATE outbox SET next_attempt=0 WHERE status='failed'")
            repeat(2) { outbox.drain() }
            assertEquals(3, delivered.size)
            assertTrue("взята в работу" in delivered[1] && "выполнена" in delivered[2])
        }
    }
}
