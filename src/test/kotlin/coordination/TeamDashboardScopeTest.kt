package coordination

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.sql.SQLException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class TeamDashboardScopeTest {
    private class Fixture(path: String = ":memory:") {
        val db = Database(path)
        val domain = Domain(db)
        val discussions = Discussions(domain)
        val bot = Telegram(domain, discussions, Config(), null)
        val api = Api(domain, discussions, bot)
        val owner = user("Manager", "manager")
        val organizer = user("Publisher", "organizer")
        val admin = user("Admin", "admin")

        fun user(name: String, role: String, manager: Long? = null): Long {
            val person = db.insert("INSERT INTO users(name,roles,manager_id) VALUES (?,?,?)", name, json(listOf(role)), manager)
            db.execute("INSERT INTO sessions(token_hash,user_id,csrf,expires_at) VALUES (?,?,?,?)",
                hashToken("session-$person"), person, "csrf", Long.MAX_VALUE)
            return person
        }

        fun get(path: String, actor: Long = owner, query: Data = emptyMap()) =
            api.handle(path, "GET", "session-$actor", null, null, query, emptyMap())

        fun post(path: String, body: Data, actor: Long = owner, key: String? = null) =
            api.handle(path, "POST", "session-$actor", "csrf", key, emptyMap(), body)

        fun createTeam(name: String) = post("/api/teams", mapOf("name" to name)).requiredLong("id")
        fun createTask(name: String, team: Long? = null): Long =
            post("/api/tasks", mapOf("title" to name, "teamId" to team), organizer)["tasks"].objects().single().requiredLong("id")

        fun assign(task: Long, person: Long) {
            db.execute("INSERT INTO assignments(task_id,volunteer_id) VALUES (?,?)", task, person)
        }

        fun taskIds(team: Long? = null, vararg filters: Pair<String, Any>) =
            get("/api/tasks", query = mapOf("teamId" to team) + mapOf(*filters))["tasks"].objects().map { it.requiredLong("id") }.toSet()
    }

    private fun test(block: Fixture.() -> Unit) {
        val f = Fixture()
        f.db.use { f.bot.use { f.block() } }
    }

    private fun rejects(status: Int, block: () -> Unit) =
        assertEquals(status, assertThrows(AppError::class.java, block).status)

    @Test
    fun closeShiftHidesOnlyThisTeamsCurrentCompletionsAndTheLastTeamClearsTheCommonBoard() = test {
        val first = createTeam("One")
        val second = createTeam("Two")
        val shared = post("/api/tasks", mapOf("title" to "Both", "teamIds" to listOf(first, second)), organizer)
            .get("tasks").objects().single().requiredLong("id")
        val unscoped = createTask("No team")
        val queued = createTask("Pending", first)
        val cancelled = createTask("Cancelled", first)
        val later = createTask("Next shift", first)
        fun changeStatus(task: Long, status: String) {
            val before = get("/api/tasks/$task")
            post("/api/tasks/$task/status", mapOf("expectedStatus" to before["status"], "generation" to before["generation"],
                "status" to status), admin)
        }
        fun close(team: Long, actor: Long, key: String) =
            post("/api/teams/$team/close-shift", emptyMap(), actor, key).requiredLong("archivedCount")
        fun current(team: Long? = null) = taskIds(team, "shift" to "current")
        val volunteer = user("Helper", "volunteer", owner)
        assign(shared, volunteer)
        changeStatus(shared, "done")
        changeStatus(unscoped, "done")
        changeStatus(cancelled, "cancelled")
        val original = get("/api/tasks/$shared")
        val version = get("/api/teams/$first")["version"]
        val foreign = user("Observer", "manager")
        rejects(403) { close(first, foreign, "cannot") }
        rejects(403) { close(first, organizer, "cannot") }
        val outbox = db.all("SELECT * FROM outbox ORDER BY id")
        val revision = get("/api/bootstrap").string("revision")
        assertEquals(1L, close(first, owner, "one"))
        assertEquals(setOf(queued, cancelled, later), current(first))
        assertEquals(setOf(shared), current(second))
        assertEquals(setOf(shared, unscoped, queued, cancelled, later), current())
        assertEquals(setOf(shared), taskIds(first, "status" to "done"))
        assertEquals(original, get("/api/tasks/$shared"))
        assertEquals(outbox, db.all("SELECT * FROM outbox ORDER BY id"))
        assertEquals(version, get("/api/teams/$first")["version"])
        assertEquals(null, get("/api/bootstrap", query = mapOf("since" to revision))["unchanged"])
        assertEquals(0L, close(first, owner, "again"))
        assertEquals(1L, close(second, admin, "two"))
        assertEquals(setOf(unscoped, queued, cancelled, later), current())

        changeStatus(later, "done")
        assertEquals(1L, close(first, owner, "one"))
        assertEquals(setOf(queued, cancelled, later), current(first))
        changeStatus(shared, "in_progress")
        assertEquals(setOf(shared, queued, cancelled, later), current(first))
        changeStatus(shared, "done")
        assertEquals(setOf(shared, queued, cancelled, later), current(first))
        assertEquals(setOf(shared, unscoped, queued, cancelled, later), current())
        assertEquals(2L, close(first, owner, "new"))
        assertEquals(setOf(shared, later), taskIds(first, "status" to "done"))
        assertEquals(setOf(shared), current(second))
    }

    @Test
    fun existingLinksMigrateAndTwoSimultaneousClosuresSurviveRestart(@TempDir dir: Path) {
        val path = dir.resolve("team.sqlite").toString()
        val (team, done, manager) = Fixture(path).run {
            db.use { bot.use {
                val team = createTeam("Closing")
                val task = createTask("Done", team)
                post("/api/tasks/$task/status", mapOf("status" to "done", "expectedStatus" to "queued", "generation" to 1), admin)
                db.execute("ALTER TABLE work_team_tasks DROP COLUMN closed_generation")
                Triple(team, task, owner)
            } }
        }
        fun <T> open(block: Fixture.() -> T): T = Fixture(path).run { db.use { bot.use { block() } } }
        open {
            val first = this
            open {
                assertEquals(setOf(done), taskIds(team, "shift" to "current"))
                val start = CountDownLatch(1)
                val closures = listOf(first, this).mapIndexed { index, client ->
                    CompletableFuture.supplyAsync {
                        start.await()
                        client.post("/api/teams/$team/close-shift", emptyMap(), manager, "close-$index").requiredLong("archivedCount")
                    }
                }
                start.countDown()
                assertEquals(listOf(0L, 1L), closures.map { it.get(10, TimeUnit.SECONDS) }.sorted())
            }
        }
        open {
            assertEquals(emptySet<Long>(), taskIds(team, "shift" to "current"))
            assertEquals(setOf(done), taskIds(team, "status" to "done"))
            assertEquals(listOf(done), get("/api/teams/$team")["curatedTaskIds"])
        }
    }

    @Test
    fun publicationLinksEachHallOnceAndRemovalPreservesTasks() = test {
        val first = createTeam("First")
        val second = createTeam("Second")
        val firstBefore = get("/api/teams/$first").requiredLong("version")
        val secondBefore = get("/api/teams/$second").requiredLong("version")
        val halls = domain.tags().filter { it.string("kind") == "hall" }.take(2).map { it.requiredLong("id") }
        val body = mapOf("title" to "Across halls", "teamId" to first, "hallIds" to halls)
        fun publish() = post("/api/tasks", body, organizer, "publication-1")["tasks"].objects().map { it.requiredLong("id") }
        val children = publish()
        assertEquals(2, children.distinct().size)
        assertEquals(children, publish())
        assertEquals(firstBefore + 1, get("/api/teams/$first").requiredLong("version"))
        assertEquals(secondBefore, get("/api/teams/$second").requiredLong("version"))
        rejects(409) { post("/api/teams/$first", mapOf("name" to "First", "version" to firstBefore, "taskIds" to emptyList<Long>())) }
        assertEquals(children.toSet(), taskIds(first))
        assertEquals(setOf(children.first()), taskIds(first, "q" to "across", "status" to "queued", "hallId" to halls.first()))
        assertEquals(emptySet<Long>(), taskIds(second))

        // One hall task can be shared without importing the rest of the publication.
        post("/api/teams/$second", mapOf("name" to "Second", "taskIds" to listOf(children.last()), "version" to secondBefore))
        val standalone = createTask("General")
        assertEquals(setOf(children.last()), taskIds(second))
        assertEquals(children.toSet() + standalone, taskIds())
        assertEquals(1, children.map { domain.rawTask(it).groupId }.distinct().size)
        post("/api/teams/$first/delete", mapOf("version" to firstBefore + 1))
        assertEquals(children.toSet() + standalone, taskIds())
        assertEquals(setOf(children.last()), taskIds(second))
        rejects(404) { get("/api/tasks", query = mapOf("teamId" to first)) }
        rejects(404) { get("/api/volunteers", query = mapOf("teamId" to first)) }
        rejects(404) { post("/api/tasks", body, organizer, "new-publication") }
        rejects(400) { get("/api/tasks", query = mapOf("teamId" to "")) }
        rejects(400) { get("/api/volunteers", query = mapOf("teamId" to "bad")) }
        rejects(400) { post("/api/tasks", body + ("teamId" to 0), organizer) }
        assertEquals(children.toSet() + standalone, taskIds())
    }

    @Test
    fun failedHallLinkRollsBackWholePublicationAndAllowsRetry() = test {
        val team = createTeam("Stage")
        val before = get("/api/teams/$team").requiredLong("version")
        val halls = domain.tags().filter { it.string("kind") == "hall" }.take(2).map { it.requiredLong("id") }
        val body = mapOf("title" to "Staging", "teamId" to team, "hallIds" to halls)
        db.execute("""CREATE TRIGGER reject_second_link BEFORE INSERT ON work_team_tasks
            WHEN EXISTS (SELECT 1 FROM work_team_tasks WHERE team_id=NEW.team_id)
            BEGIN SELECT RAISE(ABORT,'test link failure'); END""")
        assertThrows(SQLException::class.java) { post("/api/tasks", body, organizer, "try-twice") }
        for (table in listOf("tasks", "task_groups", "work_team_tasks", "audit", "request_keys")) {
            assertEquals(0L, db.one("SELECT count(*) AS n FROM $table")!!.requiredLong("n"), table)
        }
        assertEquals(before, get("/api/teams/$team").requiredLong("version"))
        db.execute("DROP TRIGGER reject_second_link")
        post("/api/tasks", body, organizer, "try-twice")
        assertEquals(2, taskIds(team).size)
        assertEquals(before + 1, get("/api/teams/$team").requiredLong("version"))
    }

    @Test
    fun multiTeamPublicationProjectsMembershipAndEnqueuesOnlyUnroutedChildren() = test {
        val first = createTeam("Lights")
        val second = createTeam("Crew")
        val halls = domain.tags().filter { it.string("kind") == "hall" }.take(2).map { it.requiredLong("id") }
        val body = mapOf("title" to "Across desks", "hallIds" to halls, "teamIds" to listOf(second, first, second))
        fun publish(body: Data, key: String) = post("/api/tasks", body, organizer, key)["tasks"].objects()
        fun queued() = db.all("SELECT task_id FROM team_intake ORDER BY task_id").map { it.requiredLong("task_id") }
        val children = publish(body, "multi")
        val childIds = children.map { it.requiredLong("id") }
        val teams = listOf(first, second)
        assertEquals(2, childIds.distinct().size)
        for (row in children + get("/api/tasks")["tasks"].objects()) assertEquals(teams, row["teamIds"])
        val detail = get("/api/tasks/${childIds.first()}")
        for (row in listOf(detail) + detail["siblings"].objects()) assertEquals(teams, row["teamIds"])
        assertEquals(childIds, publish(body, "multi").map { it.requiredLong("id") })
        for (team in teams) {
            assertEquals(2L, get("/api/teams/$team").requiredLong("version"))
            assertEquals(childIds.toSet(), taskIds(team))
        }
        assertEquals(emptyList<Long>(), queued())

        val noTeams = body + ("teamIds" to emptyList<Long>())
        val intakeChildren = publish(noTeams, "intake")
        assertEquals(2, intakeChildren.size)
        assertEquals(intakeChildren.map { it.requiredLong("id") }, queued())
        assertEquals(queued(), publish(noTeams, "intake").map { it.requiredLong("id") })
        assertEquals(2, queued().size)
        for (row in intakeChildren) assertEquals(emptyList<Long>(), row["teamIds"])
        val omitted = publish(mapOf("title" to "General intake"), "no-fields").single()
        assertEquals(omitted.requiredLong("id"), queued().last())
        val singular = publish(mapOf("title" to "Solo", "teamIds" to listOf(first)), "one-team").single()
        assertEquals(listOf(first), singular["teamIds"])
        val compatible = publish(mapOf("title" to "Legacy client", "teamId" to first, "teamIds" to listOf(first)), "both").single()
        assertEquals(listOf(first), compatible["teamIds"])
        assertEquals(4L, get("/api/teams/$first").requiredLong("version"))
        assertEquals(2L, get("/api/teams/$second").requiredLong("version"))
        assertEquals(3, queued().size)
    }

    @Test
    fun invalidOrDeletedTeamInSelectionLeavesEverythingUnchanged() = test {
        val first = createTeam("Stays")
        val deleted = createTeam("Deleted")
        post("/api/teams/$deleted/delete", mapOf("version" to 1))
        val body = mapOf("title" to "Routed")
        for (bad in listOf(null, "all", listOf(0), listOf("invalid"))) {
            rejects(400) { post("/api/tasks", body + ("teamIds" to bad), organizer, "invalid") }
        }
        for (conflicting in listOf(emptyList(), listOf(first, deleted), listOf(deleted))) {
            rejects(400) { post("/api/tasks", body + mapOf("teamId" to first, "teamIds" to conflicting), organizer) }
        }
        rejects(400) { post("/api/tasks", body + mapOf("teamId" to null, "teamIds" to listOf(first)), organizer) }
        for (missing in listOf(deleted, 987654L)) {
            rejects(404) { post("/api/tasks", body + ("teamIds" to listOf(first, missing)), organizer, "missing") }
        }
        assertEquals(1L, get("/api/teams/$first").requiredLong("version"))
        for (table in listOf("tasks", "task_groups", "work_team_tasks", "team_intake", "audit", "request_keys")) {
            assertEquals(0L, db.one("SELECT count(*) AS n FROM $table")!!.requiredLong("n"), table)
        }
    }

    @Test
    fun publicationAcceptsAllCurrentTeamsInOneSelection() = test {
        db.execute("""WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<2001)
            INSERT INTO work_teams(name,name_key) SELECT 'Crew '||n,'crew '||n FROM seq""")
        val teams = db.all("SELECT id FROM work_teams ORDER BY id").map { it.requiredLong("id") }
        val task = post("/api/tasks", mapOf("title" to "Whole event", "teamIds" to teams), organizer)["tasks"].objects().single()
        assertEquals(teams, task["teamIds"])
        assertEquals(teams.size.toLong(), db.one("SELECT count(*) AS n FROM work_teams WHERE version=2")!!.requiredLong("n"))
    }

    @Test
    fun poolLimitsPeopleAndTasksButPreservesGlobalWorkloadAndRoles() = test {
        val a = createTeam("A")
        val b = createTeam("B")
        val outside = user("On another team", "volunteer", owner)
        val both = user("On both teams", "volunteer", owner)
        val idle = user("Included but free", "volunteer", owner)
        val hidden = user("Outside my pool", "volunteer", admin)
        val inactive = user("Deactivated", "volunteer", owner)
        val finished = user("Finished all team work", "volunteer", owner)
        db.execute("UPDATE users SET active=0 WHERE id=?", inactive)
        for (person in listOf(outside, idle, inactive)) {
            db.execute("INSERT INTO work_team_members(team_id,user_id) VALUES (?,?)", a, person)
        }
        val taskA = createTask("Only A", a)
        val taskB = createTask("Only B", b)
        val shared = createTask("Shared", b)
        db.execute("INSERT INTO work_team_tasks(team_id,task_id) VALUES (?,?)", a, shared)
        val done = createTask("Finished", a)
        for (p in listOf(both, hidden)) assign(taskA, p)
        for (p in listOf(both, outside)) assign(taskB, p)
        assign(shared, both)
        assign(done, finished)
        db.execute("UPDATE tasks SET status='done' WHERE id=?", done)

        fun pool(actor: Long, team: Long?) = get("/api/volunteers", actor, mapOf("teamId" to team))["volunteers"]
            .objects().associateBy { it.requiredLong("id") }
        fun Data.work() = get("tasks").objects().map { it.requiredLong("id") }.toSet()
        val fromA = pool(owner, a)
        assertEquals(setOf(both, idle, outside), fromA.keys)
        assertEquals(setOf(taskA, shared), fromA.getValue(both).work())
        assertEquals(3L, fromA.getValue(both).requiredLong("activeTaskCount"))
        assertEquals(false, fromA.getValue(outside)["free"])
        assertEquals(1L, fromA.getValue(outside).requiredLong("activeTaskCount"))
        assertEquals(emptySet<Long>(), fromA.getValue(outside).work())
        assertEquals(true, fromA.getValue(idle)["free"])
        assertEquals(setOf(both, outside), pool(owner, b).keys)
        assertEquals(setOf(shared, taskB), pool(owner, b).getValue(both).work())
        assertEquals(fromA.keys + hidden, pool(admin, a).keys)
        assertEquals(setOf(both, idle, outside, finished), pool(owner, null).keys)
        assertEquals(setOf(taskA, taskB, shared), pool(owner, null).getValue(both).work())
        rejects(403) { pool(organizer, a) }
        val scoped = domain.listTasks(outside, TaskFilter.parse(mapOf("teamId" to a)))
        assertEquals(emptyList<Data>(), scoped)
        assertEquals(listOf(taskB), domain.listTasks(outside, TaskFilter.parse(mapOf("teamId" to b))).map { it.requiredLong("id") })
        val publication = domain.taskWorkflow.createTask(idle, TaskDraft.parse(mapOf("title" to "Need batteries", "teamId" to b))).single()
        assertEquals(listOf(b), publication["teamIds"])
        assertEquals(idle, publication["authorId"])
    }
}
