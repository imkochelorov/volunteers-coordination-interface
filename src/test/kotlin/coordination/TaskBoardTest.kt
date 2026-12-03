package coordination

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test

class TaskBoardTest {
    @Test
    fun commandSearchReturnsBoundedTitlesIncludingClosedTasks() {
        Database(":memory:").use { db ->
            db.execute("""INSERT INTO users(id,name,roles) VALUES (1,'Автор','["organizer"]'),(2,'Волонтёр','["volunteer"]')""")
            db.execute("INSERT INTO task_groups(id,title,description,author_id,created_at) VALUES (1,'Зал','',1,'now')")
            repeat(12) {
                db.execute("""INSERT INTO tasks(group_id,title,description,author_id,status,created_at,updated_at)
                    VALUES (1,?,'',1,'done','now','now')""", "СтОйКа $it")
            }
            val queries = Domain(db).taskQueries
            val matches = queries.suggestions(1,"  сТоЙкА ")
            assertEquals((12L downTo 5L).toList(), matches.map { it.requiredLong("id") })
            assertEquals(setOf("title","id","status","identifier"), matches.first().keys)
            assertEquals("#12", matches.first()["identifier"])
            assertEquals("done", matches.first()["status"])
            assertEquals(2L, queries.suggestions(1,"#002").single().requiredLong("id"))
            for (query in listOf("#999","#", " ", "%")) assertEquals(emptyList<Data>(), queries.suggestions(1,query))
            assertEquals(emptyList<Data>(), queries.suggestions(2,"#2"))
        }
    }

    @Test
    fun identifiersResolveOnlyVisibleTasksAcrossReadModels() {
        Database(":memory:").use { db ->
            db.execute("""INSERT INTO users(id,name,roles,manager_id) VALUES (1,'Staff','["manager"]',null),
                (2,'Worker','["volunteer"]',1),(3,'Other','["volunteer"]',1)""")
            val domain = Domain(db)
            val tc = db.one("SELECT id FROM work_teams WHERE name='TC'")!!.requiredLong("id")
            val draft = TaskDraft.parse(mapOf("title" to "Check cables", "teamIds" to listOf(tc)))
            val own = domain.taskWorkflow.createTask(2, draft).single()
            val other = domain.taskWorkflow.createTask(1, draft).single()
            val id = own.requiredLong("id")
            val identifier = "TC-$id"
            val otherId = other.requiredLong("id")
            assertEquals(identifier, own["identifier"])
            fun board(who: Long, q: String, vararg fields: Pair<String, String>) =
                domain.listTasks(who, TaskFilter.parse(mapOf("q" to q, *fields))).map { it["identifier"] }
            for (term in listOf(identifier.lowercase(), "ＴＣ-$id", "#00$id", "cAbLeS")) {
                assertEquals(listOf(identifier), domain.taskQueries.suggestions(2, term).map { it["identifier"] })
                assertEquals(listOf(identifier), board(2, term))
            }
            for (term in listOf("PR-$id", "TC-$otherId", "#$otherId", "TC-999999999999999999999")) {
                assertEquals(emptyList<String>(), domain.taskQueries.suggestions(2, term).map { it["identifier"] })
                assertEquals(emptyList<String>(), board(2, term))
            }
            assertEquals(emptyList<String>(), board(2, identifier, "status" to "done"))
            assertEquals(emptyList<String>(), board(2, identifier, "scope" to "assigned"))
            assertEquals(identifier, domain.task(2, id)["siblings"].objects().single()["identifier"])
            assertEquals(403, assertThrows(AppError::class.java) { domain.task(2, otherId) }.status)
            domain.taskWorkflow.assign(1, id, AssignmentSelection.parse(mapOf("volunteerIds" to listOf(3))))
            assertEquals(listOf(identifier), board(3, identifier, "scope" to "assigned"))
            assertEquals(identifier, domain.pool.list(1).single { it.requiredLong("id") == 3L }["tasks"].objects().single()["identifier"])
            assertEquals(identifier, DeliveryQueue(domain).list(1)["deliveries"].objects().single()["taskIdentifier"])
            val question = Discussions(domain).create(3, id, QuestionInput("Which cable?"))
            assertEquals(identifier, question["taskIdentifier"])
            val notice = domain.bootstrap(1)["notifications"].objects().single { it["questionId"] == question["id"] }
            assertEquals(identifier, notice["taskIdentifier"])
            domain.record(id, 1, "Перевод", mapOf("targetTaskId" to otherId))
            val managerHistory = domain.task(1, id)["history"].objects().first()["data"].objectOrEmpty()
            assertEquals(other["identifier"], managerHistory["targetTaskIdentifier"])
            val volunteerHistory = domain.task(3, id)["history"].objects().first()["data"].objectOrEmpty()
            assertEquals(null, volunteerHistory["targetTaskIdentifier"])
            val media = domain.teams.save(domain.manager(1), null, mapOf("name" to "Медиа"))
            val production = domain.taskWorkflow.createTask(2, TaskDraft.parse(mapOf("title" to "Пульт", "teamIds" to listOf(media)))).single()
            val mediaQuery = "мЕ-${production["id"]}"
            assertEquals(listOf(production["identifier"]), board(2, mediaQuery))
            assertEquals(production["identifier"], domain.taskQueries.suggestions(2, mediaQuery).single()["identifier"])
            val wrongTeam = "СЦ-${production["id"]}"
            assertEquals(emptyList<String>(), board(2, wrongTeam))
            assertEquals(emptyList<Data>(), domain.taskQueries.suggestions(2, wrongTeam))
            val halls = db.all("SELECT id FROM tags WHERE kind='hall' ORDER BY id LIMIT 2").map { it.requiredLong("id") }
            val pair = domain.taskWorkflow.createTask(1, TaskDraft.parse(mapOf("title" to "Пол", "hallIds" to halls)))
            val visibleId = pair.first().requiredLong("id")
            db.execute("INSERT INTO assignments(task_id,volunteer_id) VALUES (?,3)", visibleId)
            assertEquals(listOf(visibleId), domain.task(3, visibleId)["siblings"].objects().map { it.requiredLong("id") })
            assertEquals(403, assertThrows(AppError::class.java) { domain.task(3, pair.last().requiredLong("id")) }.status)
        }
    }

    @Test
    fun filteredBoardPreservesVisibilityOrderingAndCompleteSummaries() {
        Database(":memory:").use { db ->
            db.execute("""INSERT INTO users(id,name,roles) VALUES
                (1,'Manager','["manager"]'),(2,'First','["volunteer"]'),(3,'Second','["volunteer"]')""")
            db.execute("INSERT INTO task_groups(id,title,description,author_id,created_at) VALUES (1,'Board','',1,'now')")
            fun task(id: Int, status: String, priority: String, claimedBy: Int? = null, assignedBy: Int? = null) {
                db.execute("""INSERT INTO tasks(id,group_id,title,description,author_id,status,priority,claimed_by,assigned_by,created_at,updated_at)
                    VALUES (?,1,'Сцена','',1,?,?,?,?, 'now','now')""", id, status, priority, claimedBy, assignedBy)
            }
            task(1, "queued", "high")
            task(2, "queued", "normal", assignedBy = 1)
            task(3, "in_progress", "high", claimedBy = 1)
            task(4, "done", "normal", assignedBy = 1)
            task(5, "queued", "normal", assignedBy = 1)
            task(6, "cancelled", "normal")
            task(7, "queued", "low")
            db.execute("""INSERT INTO assignments(task_id,volunteer_id,accepted_at) VALUES
                (2,3,NULL),(2,2,NULL),(4,3,'now'),(6,2,'now'),(7,2,'now')""")
            fun question(task: Int, state: String, blocking: Boolean) {
                db.execute("""INSERT INTO questions(task_id,asked_by,controller_id,source,state,blocking,created_at,updated_at)
                    VALUES (?,1,1,'web',?,?,'now','now')""", task, state, if (blocking) 1 else 0)
            }
            question(1, "closed", true)
            question(2, "answered", true)
            question(2, "open", false)
            question(2, "closed", true)
            question(3, "open", true)
            question(4, "answered", false)
            question(4, "closed", true)
            question(5, "open", false)
            question(6, "answered", true)

            val domain = Domain(db)
            fun board(vararg query: Pair<String, String>, actor: Long = 1) =
                domain.listTasks(actor, TaskFilter.parse(mapOf(*query)))
            fun ids(vararg query: Pair<String, String>, actor: Long = 1) =
                board(*query, actor = actor).map { it.requiredLong("id") }

            assertEquals(listOf(3L, 6L, 2L, 1L, 5L, 4L, 7L), ids())
            assertEquals(listOf(3L, 6L, 2L), ids("blocked" to "true"))
            assertEquals(listOf(3L, 6L, 2L, 5L, 4L), ids("openQuestions" to "1"))
            assertEquals(listOf(1L), ids("assignment" to "free"))
            assertEquals(listOf(3L, 6L, 2L, 5L, 4L, 7L), ids("assignment" to "assigned"))
            assertEquals(listOf(2L, 7L), ids("assignment" to "waiting"))
            assertEquals(listOf(3L), ids("scope" to "assigned"))
            assertEquals(emptyList<Long>(), ids("blocked" to "1", "assignment" to "free"))
            assertEquals(listOf(6L, 2L, 7L), ids(actor = 2))
            assertEquals(listOf(2L, 4L), ids("openQuestions" to "1", actor = 3))

            val task = board("assignment" to "waiting", "blocked" to "1", "openQuestions" to "1",
                "status" to "queued", "q" to "СЦЕНА", actor = 2).single()
            assertEquals(2L, task.requiredLong("id"))
            assertEquals(listOf(Assignment(2, null), Assignment(3, null)), task["assignments"])
            assertEquals(2L, task.requiredLong("openQuestions"))
            for (field in listOf("awaitingAcceptance", "awaitingReply", "awaitingConfirmation", "blocked")) {
                assertEquals(true, task[field], field)
            }
        }
    }
}
