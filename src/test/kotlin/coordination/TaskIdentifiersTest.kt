package coordination

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class TaskIdentifiersTest {
    @Test
    fun prefixReservationsAreReadableUniqueAndIndependentOfRenames() {
        Database(":memory:").use { db ->
            db.execute("""INSERT INTO users(id,name,roles) VALUES (1,'Администратор','["admin"]')""")
            val domain = Domain(db)
            val admin = domain.actor(1)
            fun add(name: String): Pair<Long, String> {
                val team = domain.teams.save(admin, null, mapOf("name" to name))
                val prefix = db.one("SELECT prefix FROM task_team_keys WHERE team_id=?", team)!!.string("prefix")
                return team to prefix
            }
            val expected = mapOf("Ceremonies" to "CE", "Hall" to "HA", "Logistics" to "LO",
                "Press" to "PR", "Registration" to "RE", "TC" to "TC", "Balloons" to "BA", "Live" to "LI")
            val seeded = db.all("""SELECT t.name,k.prefix FROM work_teams t
                JOIN task_team_keys k ON k.team_id=t.id""").associate { it.string("name") to it.string("prefix") }
            assertEquals(expected, seeded)
            assertEquals("ЁЙ", add("Ёй").second)
            assertEquals("CA", add("Café").second)
            val moreCodes = listOf("Cafe!", "🎈", "会場", "X", "702", "1 Hall", "Ёй!").map { add(it).second }
            val allCodes = seeded.values + listOf("ЁЙ", "CA") + moreCodes
            assertTrue(allCodes.all { it.matches(Regex("[A-ZА-ЯЁ]{2}")) })
            assertEquals(allCodes.size, allCodes.distinct().size)
        }
    }

    @Test
    fun firstIntakeRoutesRefreshEachExistingTelegramRecipientOnce() {
        Database(":memory:").use { db ->
            db.execute("""INSERT INTO users(id,name,roles) VALUES (1,'Менеджер','["manager"]'),
                (2,'Исполнитель','["volunteer"]'),(3,'Прежний исполнитель','["volunteer"]')""")
            val domain = Domain(db)
            val manager = domain.actor(1)
            val earlier = domain.teams.save(manager, null, mapOf("name" to "Сцена"))
            val later = domain.teams.save(manager, null, mapOf("name" to "Видео"))
            db.execute("""INSERT INTO task_groups(id,title,description,author_id,created_at) VALUES (1,'Первая','',1,'now')""")
            db.execute("""INSERT INTO tasks(id,group_id,title,description,author_id,status,created_at,updated_at)
                VALUES (11,1,'Первая','',1,'done','now','now')""")
            val task = domain.taskWorkflow.createTask(1, TaskDraft.parse(mapOf("title" to "Микрофон")))
                .single().requiredLong("id")
            assertEquals(12L, task)
            db.execute("INSERT INTO assignments(task_id,volunteer_id) VALUES (?,2)", task)
            db.execute("""INSERT INTO telegram_task_cards(task_id,user_id,generation,scope,message_id)
                VALUES (?,2,1,'standalone',17),(?,3,1,'standalone',18)""", task,task)
            val body = mapOf("teamIds" to listOf(later, earlier))
            val receipt = domain.teamInbox.review(manager, task, "take", body)
            assertEquals("СЦ-12", domain.rawTask(task).identifier)
            for (term in listOf("сц-12", "#12")) {
                assertEquals(task, domain.taskQueries.suggestions(1,term).single().requiredLong("id"))
            }
            domain.teamInbox.review(manager, task, "reject", mapOf("reviewVersion" to receipt["reviewVersion"]))
            assertEquals("СЦ-12", domain.rawTask(task).identifier)
            assertEquals(listOf(2L,3L), db.all("SELECT user_id FROM outbox WHERE kind='task' ORDER BY user_id")
                .map { it.requiredLong("user_id") })
        }
    }

    @Test
    fun firstTeamDeterminesPermanentKeyAcrossDashboardChanges() {
        Database(":memory:").use { db ->
            db.execute("""INSERT INTO users(id,name,roles) VALUES (1,'Автор','["admin"]')""")
            val domain = Domain(db)
            val admin = domain.actor(1)
            fun team(name: String) = domain.teams.save(admin, null, mapOf("name" to name))
            val earlier = team("Сцена")
            val later = team("Медиа")
            val task = domain.taskWorkflow.createTask(1, TaskDraft.parse(mapOf("title" to "Свет",
                "teamIds" to listOf(later, earlier)))).single().requiredLong("id")
            val label = "СЦ-$task"
            assertEquals(label, domain.rawTask(task).identifier)
            fun version(id: Long) = domain.teams.detail(admin, id)["version"]
            domain.teams.save(admin, earlier, mapOf("name" to "Stage", "version" to version(earlier)))
            domain.teams.delete(admin, earlier, mapOf("version" to version(earlier)))
            val replacement = team("Сцена")
            assertEquals(label, domain.rawTask(task).identifier)
            assertNotEquals("СЦ", db.one("SELECT prefix FROM task_team_keys WHERE team_id=?", replacement)!!["prefix"])
            val general = domain.taskWorkflow.createTask(1,TaskDraft.parse(mapOf("title" to "Подсветка"))).single().requiredLong("id")
            assertEquals("#$general", domain.rawTask(general).identifier)
            domain.teams.save(admin, later, mapOf("name" to "Медиа", "version" to version(later),
                "curatedTaskIds" to listOf(general)))
            assertEquals("МЕ-$general", domain.rawTask(general).identifier)
        }
    }

    @Test
    fun upgradeShortensOldPrefixesAndPreservesSearchForActiveAndDeletedTeams(@TempDir dir: Path) {
        val path = dir.resolve("long-keys.sqlite").toString()
        val numbers = Database(path).use { db ->
            db.execute("""INSERT INTO users(id,name,roles) VALUES (1,'Автор','["admin"]'),(2,'Читатель','["volunteer"]')""")
            val domain = Domain(db)
            val admin = domain.actor(1)
            fun publish(team: Long) = domain.taskWorkflow.createTask(1, TaskDraft.parse(
                mapOf("title" to "Проверка", "teamIds" to listOf(team)))).single().requiredLong("id")
            val hall = db.one("SELECT id FROM work_teams WHERE name='Hall'")!!.requiredLong("id")
            val old = domain.teams.save(admin, null, mapOf("name" to "Stage"))
            val hallTask = publish(hall)
            val stageTask = publish(old)
            domain.teams.delete(admin, old, mapOf("version" to domain.teams.detail(admin, old)["version"]))
            db.execute("ALTER TABLE tasks DROP COLUMN legacy_identifier_prefix")
            for ((team, task, prefix) in listOf(Triple(hall, hallTask, "HALL"), Triple(old, stageTask, "STAGE"))) {
                db.execute("UPDATE task_team_keys SET prefix=? WHERE team_id=?", prefix, team)
                db.execute("UPDATE tasks SET identifier_prefix=? WHERE id=?", prefix, task)
            }
            listOf(hallTask, stageTask)
        }
        repeat(2) {
            Database(path).use { db ->
                val domain = Domain(db)
                for ((id, previous, current) in listOf(Triple(numbers[0], "HALL", "HA"), Triple(numbers[1], "STAGE", "ST"))) {
                    val identifier = "$current-$id"
                    assertEquals(identifier, domain.rawTask(id).identifier)
                    for (term in listOf("$previous-$id", identifier, "#$id")) {
                        assertEquals(listOf(identifier), domain.taskQueries.suggestions(1,term).map { it["identifier"] })
                        assertEquals(listOf(identifier), domain.listTasks(1, TaskFilter.parse(mapOf("q" to term))).map { it["identifier"] })
                        assertEquals(emptyList<Data>(), domain.taskQueries.suggestions(2,term))
                    }
                }
            }
        }
    }

    @Test
    fun upgradeBackfillsEarliestLinkedTeamAndPreservesLegacyNumber(@TempDir dir: Path) {
        val path = dir.resolve("old.sqlite").toString()
        val numbers = Database(path).use { db ->
            db.execute("""INSERT INTO users(id,name,roles) VALUES (1,'Автор','["admin"]')""")
            val domain = Domain(db)
            val teams = db.all("SELECT id FROM work_teams ORDER BY id DESC LIMIT 2").map { it.requiredLong("id") }
            fun publish(teamIds: List<Long>) = domain.taskWorkflow.createTask(1, TaskDraft.parse(
                mapOf("title" to "Замена", "teamIds" to teamIds))).single().requiredLong("id")
            val ids = listOf(publish(teams), publish(emptyList()))
            db.execute("INSERT INTO assignments(task_id,volunteer_id) VALUES (?,1)", ids.first())
            db.execute("DROP TRIGGER refresh_task_prefix")
            db.execute("DROP TRIGGER set_task_prefix")
            db.execute("ALTER TABLE tasks DROP COLUMN identifier_prefix")
            db.execute("DROP TABLE task_team_keys")
            ids
        }
        repeat(2) {
            Database(path).use { db ->
                val key = db.one("""SELECT k.prefix FROM work_team_tasks t JOIN task_team_keys k ON k.team_id=t.team_id
                    WHERE t.task_id=? ORDER BY t.team_id LIMIT 1""", numbers[0])!!.string("prefix")
                assertEquals("$key-${numbers[0]}", Domain(db).rawTask(numbers[0]).identifier)
                assertEquals("#${numbers[1]}", Domain(db).rawTask(numbers[1]).identifier)
                assertEquals(0L, db.one("SELECT count(*) AS n FROM outbox")!!.requiredLong("n"))
            }
        }
    }
}
