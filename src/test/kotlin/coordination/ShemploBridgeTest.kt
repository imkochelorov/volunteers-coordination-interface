package coordination

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Path
import java.sql.DriverManager
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class ShemploBridgeTest {
    @TempDir lateinit var temporary: Path
    private val secret = "local-test-secret-for-shemplo-bridge"
    private val bridge = ShemploBridge.configured("http://127.0.0.1:4320", secret, "sample_bot")!!

    private fun config() = Config(port = 0, database = temporary.resolve("tracker.sqlite").toString(),
        telegramMode = TelegramMode.EXTERNAL, password = "fixture-password", shemploBridge = bridge)

    private fun message(id: Int, sender: Int, text: String) = mapOf("update_id" to id, "message" to mapOf(
        "chat" to mapOf("id" to sender, "type" to "private"), "from" to mapOf("id" to sender), "text" to text))

    private fun callback(id: Int, sender: Int, data: String, chat: Int = sender) = mapOf(
        "update_id" to id, "callback_query" to mapOf("id" to "cb$id", "data" to data, "from" to mapOf("id" to sender),
            "message" to mapOf("chat" to mapOf("id" to chat, "type" to "private"))))

    @Test
    fun committedButtonPressWakesDeliveryAndDrainsTheBacklog() {
        val sending = CountDownLatch(1)
        val release = CountDownLatch(1)
        val screen = CountDownLatch(1)
        val transport = TelegramApi { method, _ ->
            if (method == "screen") screen.countDown() else {
                sending.countDown()
                check(release.await(5, TimeUnit.SECONDS))
            }
            mapOf("message_id" to 10)
        }
        Application(config(), transport).use { app ->
            val actor = app.db.insert("""INSERT INTO users(name,roles,telegram_id,chat_id)
                VALUES ('Volunteer','["volunteer"]',101,101)""")
            app.domain.enqueue("message", actor, null, mapOf("text" to "earlier"), "${bridge.scope}:earlier")
            app.bot.start()
            try {
                assertTrue(sending.await(5, TimeUnit.SECONDS))
                // The screen will be in the next batch after these earlier notifications.
                repeat(20) { index ->
                    app.domain.enqueue("message", actor, null, mapOf("text" to "pending"), "${bridge.scope}:pending:$index")
                }
                app.bot.handleExternal(callback(2, 101, "tr:list:0"))
            } finally {
                release.countDown()
            }
            assertTrue(screen.await(700, TimeUnit.MILLISECONDS), "Screen waited for the one-second fallback")
        }
    }

    @Test
    fun bridgeRequiresLocalDestinationAndAuthenticatesEveryUpdate() {
        for (url in listOf("https://remote.test", "http://127.0.0.1:4320/proxy", "http://user@127.0.0.1:4320"))
            assertThrows(IllegalArgumentException::class.java) { ShemploBridge.configured(url, secret, "sample_bot") }
        val client = HttpClient.newHttpClient()
        Application(config(), TelegramApi { _, _ -> error("no delivery expected") }).use { app ->
            val uri = URI.create("http://127.0.0.1:${app.start()}/internal/shemplo/update")
            fun post(header: String?, payload: Data): Int {
                val request = HttpRequest.newBuilder(uri).header("Content-Type", "application/json")
                header?.let { request.header("Authorization", it) }
                return client.send(request.POST(HttpRequest.BodyPublishers.ofString(json(payload))).build(),
                    HttpResponse.BodyHandlers.discarding()).statusCode()
            }
            assertEquals(401, post(null, message(1, 123, "/tasks")))
            assertEquals(401, post("Bearer bad", message(1, 123, "/tasks")))
            assertEquals(403, post("Bearer $secret", callback(1, 123, "tr:complete:1:1", chat = 456)))
            assertEquals(400, post("Bearer $secret", callback(1, 123, "check:1:1")))
            assertEquals(400, post("Bearer $secret", message(1, 123, "/available")))
            assertNull(app.db.one("SELECT 1 FROM shemplo_updates"))
        }
    }

    @Test
    fun draftRequiresCurrentChoiceAndSurvivesDuplicateUpdates() {
        Application(config(), TelegramApi { _, _ -> mapOf("message_id" to 10) }).use { app ->
            for (chat in listOf(101, 202)) app.db.execute(
                """INSERT INTO users(name,roles,telegram_id,chat_id) VALUES ('Участник','["volunteer"]',?,?)""", chat, chat)
            val team = app.db.one("SELECT id FROM work_teams WHERE name='Hall'")!!.requiredLong("id")
            val start = message(1, 101, "/newtask Проверить розетки")
            repeat(2) { app.bot.handleExternal(start) }
            val draft = app.db.all("SELECT id FROM telegram_task_drafts").single().requiredLong("id")
            fun press(update: Int, version: Int, action: String, sender: Int = 101) =
                app.bot.handleExternal(callback(update, sender, "tr:draft:$draft:$version:$action"))
            assertTrue(press(2, 1, "publish", 202).enabled("show_alert"))
            press(3, 1, "team:$team")
            press(4, 1, "publish")
            assertNull(app.db.one("SELECT id FROM tasks"))
            app.db.execute("DELETE FROM work_teams WHERE id=?", team)
            assertTrue("удалена" in press(5, 2, "publish").string("text"))
            assertNull(app.db.one("SELECT id FROM tasks"))
            val receipt = press(6, 3, "publish")
            assertEquals(receipt, press(6, 3, "publish"))
            assertTrue("Уже опубликовано" in press(7, 3, "publish").string("text"))
            val task = app.db.all("SELECT id FROM tasks").single().requiredLong("id")
            assertNotNull(app.db.one("SELECT 1 FROM team_intake WHERE task_id=?", task))
        }
    }

    @Test
    fun taskDeliveryUsesTheCurrentBotAndCallbackCommitsOnceAcrossRestart() {
        val calls = mutableListOf<Pair<String, Data>>()
        val transport = TelegramApi { method, payload ->
            calls.add(method to payload)
            mapOf("message_id" to 999)
        }
        val config = config()
        var task: Long
        var current: Long
        var volunteer: Long
        lateinit var finish: Data
        Application(config, transport).use { app ->
            val domain = app.domain
            val manager = app.db.insert("""INSERT INTO users(name,roles) VALUES ('Manager','["manager","organizer"]')""")
            volunteer = app.db.insert("""INSERT INTO users(name,roles,manager_id) VALUES ('Volunteer','["volunteer"]',?)""", manager)
            val another = app.db.insert("""INSERT INTO users(name,roles,telegram_id,chat_id) VALUES ('Foreign','["volunteer"]',202,202)""")
            val invite = app.bot.createLink(manager, volunteer).string("url").substringAfter("?start=")
            assertTrue(invite.startsWith("tr_"))
            app.db.execute("INSERT INTO telegram_updates(update_id,created_at) VALUES(1,?)", stamp())
            app.bot.handleExternal(message(1, 101, "/start $invite"))
            assertEquals(101L, domain.user(volunteer).telegramId)
            val selection = AssignmentSelection.parse(mapOf("volunteerIds" to listOf(volunteer)))
            val team = app.db.one("SELECT id FROM work_teams WHERE name='TC'")!!.requiredLong("id")
            task = domain.taskWorkflow.createTask(manager, TaskDraft.parse(mapOf("title" to "Bring a cable", "teamIds" to listOf(team))))
                .single().requiredLong("id")
            val previous = domain.taskWorkflow.assign(manager, task, selection).requiredLong("generation")
            app.db.execute("""INSERT INTO telegram_task_cards(task_id,user_id,generation,scope,message_id)
                VALUES(?,?,?,'standalone',123)""", task, volunteer, previous)
            app.bot.drain()
            val delivered = calls.single { it.first == "sendMessage" && it.second.string("text").contains("Bring a cable") }
            assertEquals("sendMessage", delivered.first)
            assertTrue(delivered.second.string("text").startsWith("Задача TC-$task\n"))
            val keyboard = json(delivered.second["reply_markup"])
            assertTrue(keyboard.contains("tr:accept:$task:$previous"))
            assertFalse(keyboard.contains("question"))
            assertFalse(calls.any { it.second.longOrNull("message_id") == 123L })

            val published = domain.taskWorkflow.createTask(volunteer, TaskDraft.parse(mapOf("title" to "Check plugs", "teamIds" to listOf(team))))
                .single().string("identifier")
            app.bot.handleExternal(message(8, 101, "/tasks"))
            app.bot.drain()
            val summary = calls.last { "Ваши задачи" in it.second.string("text") }.second.string("text")
            assertTrue("TC-$task · Bring a cable" in summary)
            assertTrue("Опубликованные вами\n\n$published · Check plugs" in summary)
            assertFalse(calls.any { it.second.string("text").startsWith("Задача $published") })

            assertTrue(app.bot.handleExternal(callback(2, 202, "tr:accept:$task:$previous")).enabled("show_alert"))
            assertFalse(domain.assigned(task, another))
            assertTrue(app.bot.handleExternal(callback(3, 101, "tr:complete:$task:$previous")).enabled("show_alert"))
            domain.taskWorkflow.reset(manager, task, "New shift")
            current = domain.taskWorkflow.assign(manager, task, selection).requiredLong("generation")
            assertTrue(app.bot.handleExternal(callback(4, 101, "tr:accept:$task:$previous")).enabled("show_alert"))
            assertEquals(TaskStatus.QUEUED, domain.rawTask(task).status)
            assertFalse(app.bot.handleExternal(callback(5, 101, "tr:accept:$task:$current")).enabled("show_alert"))
            finish = app.bot.handleExternal(callback(6, 101, "tr:complete:$task:$current"))
            assertFalse(finish.enabled("show_alert"))
        }
        Application(config, transport).use { app ->
            assertEquals(finish, app.bot.handleExternal(callback(6, 101, "tr:complete:$task:$current")))
            assertTrue(app.bot.handleExternal(callback(7, 101, "tr:complete:$task:$current")).enabled("show_alert"))
            assertEquals(TaskStatus.DONE, app.domain.rawTask(task).status)
            val events = app.db.all("SELECT actor_id FROM audit WHERE task_id=? AND event='Задача выполнена'", task)
            assertEquals(listOf(volunteer), events.map { it.requiredLong("actor_id") })
        }
    }

    @Test
    fun failedDeliveryRemainsRetryableWithoutConsumingStandaloneDiscussions() {
        val sent = mutableListOf<Data>()
        var available = false
        val transport = TelegramApi { _, payload ->
            if (!available) throw DeliveryError("Мост недоступен.")
            sent.add(payload)
            mapOf("message_id" to 55)
        }
        Application(config(), transport).use { app ->
            val manager = app.db.insert("""INSERT INTO users(name,roles) VALUES ('Manager','["manager","organizer"]')""")
            val volunteer = app.db.insert("""INSERT INTO users(name,roles,manager_id,telegram_id,chat_id)
                VALUES ('Volunteer','["volunteer"]',?,404,404)""", manager)
            val task = app.domain.taskWorkflow.createTask(manager, TaskDraft.parse(mapOf("title" to "Bring paper")))
                .single().requiredLong("id")
            app.domain.enqueue("message", volunteer, task, mapOf("text" to "Reply in discussion"), "notification:fixture")
            app.domain.taskWorkflow.assign(manager, task, AssignmentSelection.parse(mapOf("volunteerIds" to listOf(volunteer))))
            app.bot.drain()
            val row = app.db.one("SELECT id,status,next_attempt FROM outbox WHERE kind='task'")!!
            assertEquals("failed", row["status"])
            assertTrue(row.requiredLong("next_attempt") > milliseconds())
            assertEquals(TaskStatus.QUEUED, app.domain.rawTask(task).status)
            available = true
            DeliveryQueue(app.domain).retry(manager, row.requiredLong("id"))
            app.bot.drain()
            assertEquals(404L, sent.single().requiredLong("chat_id"))
            assertEquals("sent", app.db.one("SELECT status FROM outbox WHERE kind='task'")?.get("status"))
            assertEquals("pending", app.db.one("SELECT status FROM outbox WHERE event_key='notification:fixture'")?.get("status"))
        }
    }

    @Test
    fun migrationPreservesLegacyCardAddressesForStandalone() {
        val file = temporary.resolve("old.sqlite").toString()
        Database(file).use { db ->
            val user = db.insert("""INSERT INTO users(name,roles) VALUES ('Staff','["organizer"]')""")
            val task = Domain(db).taskWorkflow.createTask(user, TaskDraft.parse(mapOf("title" to "Old card"))).single().requiredLong("id")
            DriverManager.getConnection("jdbc:sqlite:$file").use { other ->
                other.createStatement().use { sql ->
                    sql.execute("DROP TABLE telegram_task_cards")
                    sql.execute("CREATE TABLE telegram_messages(id INTEGER PRIMARY KEY,task_id INTEGER,user_id INTEGER,generation INTEGER,message_id INTEGER)")
                    sql.execute("INSERT INTO telegram_messages VALUES (77,$task,$user,2,98765)")
                }
            }
        }
        repeat(2) {
            Database(file).use { db ->
                val row = db.one("SELECT scope,message_id FROM telegram_task_cards WHERE id=77")
                assertEquals(mapOf("scope" to "standalone", "message_id" to 98765L), row)
            }
        }
    }
}
