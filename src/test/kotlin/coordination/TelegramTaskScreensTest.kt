package coordination

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class TelegramTaskScreensTest {
    @TempDir lateinit var temp: Path

    @Test
    fun menuReadsCurrentRightsAndRejectsStaleActions() {
        val bridge = ShemploBridge.configured("http://127.0.0.1:4322", "fixture-screens-secret-for-bridge-123", "test_bot")
        val config = Config(port = 0, database = temp.resolve("tracker.sqlite").toString(),
            password = "fixture-password", telegramMode = TelegramMode.EXTERNAL, shemploBridge = bridge)
        val renders = mutableListOf<Data>()
        Application(config, TelegramApi { method, payload ->
            if (method == "screen") renders.add(payload)
            mapOf("message_id" to 10)
        }).use { app ->
            val manager = app.db.insert("""INSERT INTO users(name,roles,telegram_id,chat_id) VALUES ('Manager','["manager"]',101,101)""")
            val volunteer = app.db.insert("""INSERT INTO users(name,roles,manager_id,telegram_id,chat_id)
                VALUES ('Volunteer','["volunteer"]',?,202,202)""", manager)
            val task = app.domain.taskWorkflow.createTask(manager, TaskDraft.parse(mapOf("description" to "Bring cables"))).single().requiredLong("id")
            var seq = 0
            fun press(chat: Int, action: String): Data {
                val n = ++seq
                return app.bot.handleExternal(mapOf("update_id" to n, "callback_query" to mapOf("id" to "cb$n",
                    "data" to "tr:$action", "from" to mapOf("id" to chat), "message" to mapOf("message_id" to 7,
                        "chat" to mapOf("type" to "private", "id" to chat)))))
            }
            fun screen(chat: Int, action: String): Data {
                assertFalse(press(chat, action).enabled("show_alert"))
                app.bot.drain()
                return renders.last { it.longOrNull("update_id") == seq.toLong() }
            }
            fun keys(card: Data) = json(card["reply_markup"])
            assertTrue(press(202, "open:$task").enabled("show_alert"))
            val home = screen(101, "list:0")
            assertTrue(keys(home).contains("tr:open:$task"))
            val detail = screen(101, "open:$task")
            assertTrue(keys(detail).contains("tr:staff:$task:0"))
            val review = screen(101, "review:$task:0")
            val team = app.db.one("SELECT id FROM work_teams ORDER BY sort_order,id LIMIT 1")!!.requiredLong("id")
            assertTrue(keys(review).contains("tr:team:$task:1:0:$team"))
            screen(101, "team:$task:1:0:$team")
            assertTrue(press(101, "reject:$task:1:0").enabled("show_alert"))
            val choices = screen(101, "staff:$task:0")
            val g = app.domain.rawTask(task).generation
            assertTrue(keys(choices).contains("tr:add:$task:$g:$volunteer"))
            screen(101, "add:$task:$g:$volunteer")
            assertTrue(press(101, "add:$task:$g:$volunteer").enabled("show_alert"))
            val active = app.domain.rawTask(task).generation
            val assigned = screen(202, "open:$task")
            assertTrue(keys(assigned).contains("tr:take:$task:$active"))
            assertFalse(keys(assigned).contains("tr:staff:"))
            assertTrue(press(202, "set:$task:$active:0:2").enabled("show_alert"))
            val changed = screen(202, "take:$task:$active")
            assertTrue(keys(changed).contains("tr:finish:$task:$active"))
            assertTrue(keys(changed).contains("ti:ask:$task:$active"))
            val userMessage = mapOf("update_id" to ++seq, "message" to mapOf("chat" to mapOf("id" to 202, "type" to "private"),
                "from" to mapOf("id" to 202), "text" to "/taskinput ti:ask:$task:$active Где взять кабель?"))
            repeat(2) { app.bot.handleExternal(userMessage) }
            val question = app.db.all("SELECT id FROM questions WHERE task_id=?", task).single().requiredLong("id")
            val threads = screen(101, "threads:$task:0")
            assertTrue(keys(threads).contains("ti:reply:$task:$question"))
            screen(101, "close:$task:$question:1")
            screen(101, "reopen:$task:$question:2")
            assertTrue(press(101, "close:$task:$question:1").enabled("show_alert"))
            val completed = screen(202, "finish:$task:$active")
            assertTrue("Выполнена" in completed.string("text"))
            assertFalse(keys(completed).contains("tr:finish:"))
            screen(202, "watch:$task")
            assertTrue(TaskWatchers(app.domain).watching(volunteer, task))
            assertTrue(keys(screen(202, "following:0")).contains("tr:open:$task"))
            screen(202, "unwatch:$task")
            assertFalse(keys(screen(202, "following:0")).contains("tr:open:$task"))
            val hidden = app.domain.taskWorkflow.createTask(manager, TaskDraft.parse(mapOf("description" to "Hidden")))
                .single().requiredLong("id")
            assertFalse(keys(screen(202, "list:0")).contains("tr:open:$hidden"))
            assertTrue(press(202, "open:$hidden").enabled("show_alert"))
            app.bot.drain()
            val denied = renders.last { it.longOrNull("update_id") == seq.toLong() }
            assertFalse("Hidden" in denied.string("text"))
            assertTrue(keys(denied).contains("nav:home"))
        }
    }
}
