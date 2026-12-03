package coordination

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.util.concurrent.CopyOnWriteArrayList

class TelegramModeTest {
    @Test
    fun externalOwnershipLeavesTelegramAndQueuedWorkUntouched() {
        val calls = CopyOnWriteArrayList<String>()
        val transport = TelegramApi { method, _ ->
            calls.add(method)
            emptyList<Data>()
        }
        val config = Config(port = 0, database = ":memory:", password = "fixture-password",
            telegramMode = TelegramMode.EXTERNAL, telegramToken = "fixture", telegramUsername = "fixture_bot")
        Application(config, transport).use { app ->
            val volunteer = app.db.insert("""INSERT INTO users(name,roles,chat_id) VALUES ('Recipient','["volunteer"]',987)""")
            app.domain.enqueue("message", volunteer, null, mapOf("text" to "pending"))
            app.domain.enqueue("message", volunteer, null, mapOf("text" to "retry"), "previous-failure")
            app.db.execute("UPDATE outbox SET status='failed', attempts=2, last_error='previous failure' WHERE event_key='previous-failure'")

            val base = URI.create("http://127.0.0.1:${app.start()}")
            val client = HttpClient.newHttpClient()
            var cookie = ""
            var csrf = ""
            fun request(path: String, data: Data? = null): HttpResponse<String> {
                val builder = HttpRequest.newBuilder(base.resolve(path))
                if (cookie.isNotEmpty()) builder.header("Cookie", cookie)
                if (data != null) {
                    builder.header("Content-Type", "application/json").POST(HttpRequest.BodyPublishers.ofString(json(data)))
                    if (csrf.isNotEmpty()) builder.header("X-CSRF-Token", csrf)
                }
                return client.send(builder.build(), HttpResponse.BodyHandlers.ofString())
            }
            val health = request("/health")
            assertEquals(200, health.statusCode())
            assertEquals(mapOf("ok" to true, "telegramConfigured" to false, "telegramMode" to "external"),
                decode(health.body()).objectOrEmpty())
            app.bot.start()
            app.bot.drain()
            app.bot.handle(mapOf("update_id" to 4, "callback_query" to mapOf("id" to "test")))
            val login = request("/api/login", mapOf("login" to config.login, "password" to config.password))
            assertEquals(200, login.statusCode())
            cookie = login.headers().firstValue("Set-Cookie").get().substringBefore(';')
            csrf = decode(login.body()).objectOrEmpty().string("csrf")
            val bootstrap = request("/api/bootstrap")
            assertEquals(200, bootstrap.statusCode())
            val status = decode(bootstrap.body()).objectOrEmpty()["telegram"].objectOrEmpty()
            assertEquals(false, status["configured"])
            assertEquals(false, status["running"])
            assertEquals("external", status["mode"])
            assertNull(status["username"])
            assertNull(status["lastPollAt"])
            assertNull(status["error"])
            assertTrue(status.string("deliveryPausedReason").contains("Shemplo"))
            val link = request("/api/volunteers/$volunteer/link", emptyMap())
            assertEquals(503, link.statusCode())
            assertEquals(status["deliveryPausedReason"], decode(link.body()).objectOrEmpty()["error"])
            assertNull(app.db.one("SELECT 1 FROM link_tokens"))
            assertNull(app.db.one("SELECT 1 FROM telegram_updates"))
            val queue = request("/api/deliveries")
            assertEquals(200, queue.statusCode())
            val deliveries = decode(queue.body()).objectOrEmpty()["deliveries"].objects()
            assertEquals(listOf("failed", "pending"), deliveries.map { it.string("status") })
            assertEquals(listOf(2L, 0L), deliveries.map { it.requiredLong("attempts") })
            assertEquals("previous failure", deliveries.first()["error"])
        }
        assertTrue(calls.isEmpty(), calls.toString())
    }

    @Test
    fun deliveryProgressIncludesHandledJobsOnlyForTheVisiblePool() {
        Database(":memory:").use { db ->
            db.execute("""INSERT INTO users(id,name,roles,manager_id) VALUES
                (1,'Admin','["admin"]',NULL),(2,'Dispatch','["manager"]',NULL),
                (3,'Other','["manager"]',NULL),(4,'First','["volunteer"]',2),(5,'Second','["volunteer"]',3)""")
            db.execute("""INSERT INTO outbox(event_key,kind,user_id,status,created_at) VALUES
                ('a','task',4,'sent','now'),('b','task',4,'failed','now'),('c','task',5,'sent','now')""")
            val queue = DeliveryQueue(Domain(db))
            fun counts(id: Long): Pair<Long?, Long?> {
                val summary = queue.list(id)["progress"].objectOrEmpty()
                return summary.longOrNull("handled") to summary.longOrNull("total")
            }
            assertEquals(1L to 2L, counts(2))
            assertEquals(2L to 3L, counts(1))
            assertEquals(1L to 1L, counts(3))
        }
    }

    @Test
    fun standaloneIsTheDefaultAndInvalidModesFail() {
        assertEquals(TelegramMode.STANDALONE, Config().telegramMode)
        assertEquals(TelegramMode.EXTERNAL, TelegramMode.parse("external"))
        assertThrows(IllegalStateException::class.java) { TelegramMode.parse("externl") }
    }
}
