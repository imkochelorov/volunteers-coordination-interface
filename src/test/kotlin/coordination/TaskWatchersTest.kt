package coordination

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class TaskWatchersTest {
    @TempDir lateinit var directory: Path

    @Test
    fun subscriptionsSurviveRestartAndNeverGrantTaskAccess() {
        val path = directory.resolve("test.sqlite").toString()
        var author = 0L
        var issue = 0L
        var observer = 0L
        Database(path).use { db ->
            val domain = Domain(db)
            val watchers = TaskWatchers(domain)
            fun person(login: String, role: String) = db.insert("INSERT INTO users(name,login,roles) VALUES (?,?,?)",
                login, login, json(listOf(role)))
            author = person("author", "organizer")
            observer = person("observer", "manager")
            val outsider = person("outsider", "volunteer")
            issue = domain.taskWorkflow.createTask(author, TaskDraft.parse(mapOf("title" to "Проектор",
                "description" to "Проверьте @observer. Копия почты foo@outsider.ru."))).single().requiredLong("id")
            assertEquals(setOf(author, observer), watchers.subscribers(domain.rawTask(issue)).toSet())
            watchers.set(author, issue, false)
            watchers.set(observer, issue, false)
            domain.taskWorkflow.editText(author, issue, mapOf("title" to "Кабель", "description" to "Всё ещё @observer.",
                "expectedTextVersion" to 1))
            assertTrue(watchers.subscribers(domain.rawTask(issue)).isEmpty())
            assertEquals(403, assertThrows(AppError::class.java) { watchers.manage(author, issue, outsider, true) }.status)
            watchers.manage(author, issue, observer, true)
            watchers.manage(author, issue, observer, true)
            val watched = domain.listTasks(observer, TaskFilter.parse(mapOf("scope" to "watching")))
            assertEquals(listOf(issue), watched.map { it.requiredLong("id") })
            assertTrue(domain.listTasks(outsider, TaskFilter.parse(mapOf("scope" to "watching"))).isEmpty())
        }
        Database(path).use { db ->
            val watchers = TaskWatchers(Domain(db))
            assertFalse(watchers.watching(author, issue))
            assertTrue(watchers.watching(observer, issue))
        }
    }
}
