package coordination

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Path
import java.util.concurrent.CompletableFuture

private const val fixturePassword = "fixture-password-2026"

class ApplicationTest {
    @TempDir lateinit var temporary: Path

    private data class Response(val status: Int, val body: Data, val cookie: String, val headers: java.net.http.HttpHeaders)
    private class Web(port: Int) {
        private val base = "http://127.0.0.1:$port"
        private val client = HttpClient.newHttpClient()
        private var cookie = ""
        private var csrf = ""

        fun get(path: String, status: Int = 200): Response = request(path, null, status)
        fun post(path: String, data: Data = emptyMap(), status: Int = 200, extra: Map<String, String> = emptyMap()): Data =
            request(path, data, status, extra).body

        fun postStatus(path: String, data: Data): Int = request(path, data, null).status

        fun login(login: String = "admin", expected: Int = 200) {
            val response = request("/api/login", mapOf("login" to login, "password" to fixturePassword), expected)
            if (expected == 200) {
                cookie = response.cookie
                csrf = response.body.string("csrf")
            }
        }

        private fun request(path: String, data: Data?, expected: Int?, extra: Map<String, String> = emptyMap()): Response {
            val builder = HttpRequest.newBuilder(URI.create(base + path))
            if (cookie.isNotEmpty()) builder.header("Cookie", cookie)
            if (data != null) {
                builder.POST(HttpRequest.BodyPublishers.ofString(json(data))).header("Content-Type", "application/json")
                if ("X-CSRF-Token" !in extra && csrf.isNotEmpty()) builder.header("X-CSRF-Token", csrf)
            }
            extra.forEach(builder::setHeader)
            val response = client.send(builder.build(), HttpResponse.BodyHandlers.ofString())
            if (expected != null) assertEquals(expected, response.statusCode(), "$path: ${response.body()}")
            val cookie = response.headers().firstValue("set-cookie").orElse("").substringBefore(';')
            return Response(response.statusCode(), runCatching { decode(response.body()).objectOrEmpty() }.getOrDefault(emptyMap()), cookie, response.headers())
        }

        fun task(title: String, vararg halls: Long): List<Data> =
            post("/api/tasks", mapOf("title" to title, "hallIds" to halls.toList()))["tasks"].objects()

        fun user(name: String, role: String, hall: Long? = null, manager: Long? = null, tags: List<Long> = emptyList()): Long =
            post("/api/admin/users", mapOf("name" to name, "roles" to listOf(role), "login" to name,
                "homeHallId" to hall, "managerId" to manager, "tagIds" to tags,
                "password" to if (role == "volunteer") null else fixturePassword)).requiredLong("id")
    }

    private fun config() = Config(port = 0, database = temporary.resolve("event.sqlite").toString(), password = fixturePassword)

    @Test
    fun anyActiveParticipantCanPublishInAnyCombinationOfTeams() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).apply { login() }
            val authorId = admin.post("/api/admin/users", mapOf("name" to "Участник", "roles" to listOf("volunteer"),
                "login" to "member", "password" to fixturePassword)).requiredLong("id")
            val volunteer = Web(port).apply { login("member") }
            val bootstrap = volunteer.get("/api/bootstrap").body
            assertEquals(listOf(authorId), bootstrap["users"].objects().map { it.requiredLong("id") })
            val teams = bootstrap["teams"].objects().take(2).map { it.requiredLong("id") }
            assertEquals(2, teams.size)
            val unrelated = admin.task("Чужая задача").single().requiredLong("id")
            val created = listOf(emptyList(), teams.take(1), teams).map { selection ->
                val published = volunteer.post("/api/tasks", mapOf("title" to "Участник публикует", "teamIds" to selection))["tasks"].objects().single()
                val taskId = published.requiredLong("id")
                val detail = volunteer.get("/api/tasks/$taskId").body
                assertEquals(authorId, detail["authorId"])
                assertEquals(selection.sorted(), detail["teamIds"])
                assertEquals(published["identifier"], detail["identifier"])
                if (selection.isEmpty()) assertEquals("#$taskId", detail["identifier"])
                else assertTrue(detail.string("identifier").endsWith("-$taskId"))
                for (team in selection) {
                    assertTrue(admin.get("/api/tasks?teamId=$team").body["tasks"].objects().any { it["id"] == taskId })
                }
                taskId
            }
            assertEquals(created.toSet(), volunteer.get("/api/tasks").body["tasks"].objects().map { it.requiredLong("id") }.toSet())
            volunteer.get("/api/tasks/$unrelated", 403)
            volunteer.get("/api/volunteers", 403)
            volunteer.post("/api/teams", mapOf("name" to "Новая команда"), 403)
            volunteer.post("/api/tasks/${created.last()}/assign", mapOf("volunteerIds" to listOf(authorId)), 403)
            Web(port).post("/api/tasks", mapOf("description" to "Без входа"), 401)
            admin.post("/api/admin/users", mapOf("id" to authorId, "active" to false))
            volunteer.post("/api/tasks", mapOf("description" to "После отключения"), 401)
        }
    }

    private val contactsHeader = "id\tfirst_name_ru\tlast_name_ru\tpatronymic_ru\tfirst_name_en\tlast_name_en\titmo_group\temail\tphone\ttelegram_username\tgender\tis_registered\tcancelled"
    private fun contact(id: Int, first: String, last: String, registered: Boolean = true, cancelled: Boolean = false) =
        listOf(id, first, last, "", "", "", "GROUP", "private@example.test", "123456789", "private_handle", "", registered, cancelled)
            .joinToString("\t")

    @Test
    fun neercPreviewShowsOnlyRosterFieldsAndWritesNothing() {
        Application(config()).use { app ->
            val admin = Web(app.start()).also { it.login() }
            val rows = listOf(contactsHeader, contact(101, "Ирина", "Петрова"), contact(102, "Лев", "Морозов", cancelled = true))
            val key = mapOf("Idempotency-Key" to "preview-roster")
            val before = admin.get("/api/bootstrap").body
            val preview = admin.post("/api/admin/neerc/preview", mapOf("tsv" to rows.joinToString("\n")), extra = key)
            assertEquals(1L, preview["added"])
            assertEquals(0L, preview["existing"])
            assertEquals(1L, preview["skipped"])
            val shown = preview["rows"].objects()
            assertEquals(mapOf("externalId" to 101L, "name" to "Петрова Ирина", "status" to "new"), shown.first())
            assertEquals("skipped", shown.last()["status"])
            assertTrue(shown.last().string("reason").isNotBlank())
            assertFalse(json(preview).contains("private"))
            assertEquals(before["revision"], admin.get("/api/bootstrap").body["revision"])
            assertNull(app.db.one("SELECT 1 FROM request_keys WHERE request_key='preview-roster'"))
        }
    }

    @Test
    fun neercImportKeepsSeparateSourceIdsAndPreservesLocalEditsAcrossRestart() {
        val first = contact(1, "Лев", "Морозов")
        val source = listOf(contactsHeader, first, first, contact(2, "Лев", "Морозов"), contact(3, "Ада", "Белова"),
            contact(4, "Мая", "Рощина", registered = false)).joinToString("\n")
        var savedId: Long
        var other: Long
        Application(config()).use { app ->
            val admin = Web(app.start()).also { it.login() }
            val manager = admin.user("Координатор", "manager")
            other = admin.user("Другой", "manager")
            admin.user("БЕЛОВА   Ада", "volunteer")
            val input = mapOf("tsv" to source, "managerId" to manager, "expectedNewIds" to listOf(1, 2))
            val key = mapOf("Idempotency-Key" to "apply-roster")
            val response = admin.post("/api/admin/neerc/import", input, extra = key)
            assertEquals(2L, response["added"])
            assertEquals(2L, response["skipped"])
            val rows = response["rows"].objects()
            assertEquals(listOf("added", "added", "skipped", "skipped"), rows.map { it["status"] })
            assertTrue(rows[2].string("reason").isNotBlank())
            val users = admin.get("/api/bootstrap").body["users"].objects()
            val twins = users.filter { it["name"] == "Морозов Лев" }
            assertEquals(2, twins.size)
            assertTrue(twins.all { it["roles"] == listOf("volunteer") && it["managerId"] == manager && it["login"] == null &&
                it["chatId"] == null && it["telegramId"] == null && it.enabled("active") })
            savedId = twins.first().requiredLong("id")
            admin.post("/api/admin/users", mapOf("id" to savedId, "name" to "Новое имя", "managerId" to other, "active" to false))
            assertNull(app.db.one("SELECT 1 FROM request_keys WHERE request_key='apply-roster'"))
            assertNull(app.db.one("SELECT 1 FROM outbox"))
            assertNull(app.db.one("SELECT 1 FROM link_tokens"))
        }
        Application(config()).use { app ->
            val admin = Web(app.start()).also { it.login() }
            val response = admin.post("/api/admin/neerc/import", mapOf("tsv" to source, "managerId" to other))
            assertEquals(0L, response["added"])
            assertEquals(2L, response["existing"])
            assertEquals(2L, response["skipped"])
            val users = admin.get("/api/bootstrap").body["users"].objects()
            val edited = users.single { it["id"] == savedId }
            assertEquals("Новое имя", edited["name"])
            assertFalse(edited.enabled("active"))
            assertEquals(other, edited["managerId"])
            assertEquals(1, users.count { it["name"] == "Морозов Лев" && it["managerId"] != other })
        }
    }

    @Test
    fun neercImportValidatesAccessAndDestinationBeforeWriting() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val manager = admin.user("Manager", "manager")
            val guest = Web(port)
            val staff = Web(port).also { it.login("Manager") }
            val input = mapOf("tsv" to contactsHeader + "\n" + contact(15, "Test", "Person"))
            for (endpoint in listOf("preview", "import")) {
                val path = "/api/admin/neerc/$endpoint"
                guest.post(path, input, 401)
                staff.post(path, emptyMap(), 403)
                staff.post(path, input, 403, mapOf("Content-Type" to "text/plain"))
                admin.post(path, input, 403, mapOf("X-CSRF-Token" to "wrong"))
                admin.post(path, input + ("managerId" to 1), 400)
                admin.post(path, input + ("managerId" to 999999), 400)
            }
            admin.post("/api/admin/neerc/import", input, 400)
            admin.post("/api/admin/neerc/preview", input + ("managerId" to manager))
            admin.post("/api/admin/users", mapOf("id" to manager, "active" to false))
            admin.post("/api/admin/neerc/import", input + ("managerId" to manager), 400)
            assertTrue(admin.get("/api/volunteers").body["volunteers"].objects().isEmpty())
        }
    }

    @Test
    fun neercImportRechecksPreviewAndRollsBackUnexpectedNewRows() {
        Application(config()).use { app ->
            val admin = Web(app.start()).also { it.login() }
            val manager = admin.user("Manager", "manager")
            val local = admin.user("Семёнов Павел", "volunteer")
            val input = mapOf("tsv" to listOf(contactsHeader, contact(41, "Ада", "Орлова"), contact(42, "Павел", "Семёнов"))
                .joinToString("\n"), "managerId" to manager)
            val preview = admin.post("/api/admin/neerc/preview", input)
            assertEquals(listOf("new", "skipped"), preview["rows"].objects().map { it["status"] })
            admin.post("/api/admin/users", mapOf("id" to local, "name" to "Другое имя"))
            admin.post("/api/admin/neerc/import", input + ("expectedNewIds" to listOf(41)), 409)
            assertEquals(listOf(local), admin.get("/api/volunteers").body["volunteers"].objects().map { it["id"] })
            assertEquals(2L, admin.post("/api/admin/neerc/import", input + ("expectedNewIds" to listOf(41, 42)))["added"])
        }
    }

    @Test
    fun neercSimultaneousImportsCommitOneProfile() {
        Application(config()).use { first ->
            Application(config()).use { second ->
                val admins = listOf(first, second).map { app -> Web(app.start()).also { it.login() } }
                val manager = admins.first().user("Manager", "manager")
                val input = mapOf("tsv" to contactsHeader + "\n" + contact(51, "Лев", "Морозов"), "managerId" to manager,
                    "expectedNewIds" to listOf(51))
                val started = java.util.concurrent.CountDownLatch(1)
                val requests = admins.map { admin -> CompletableFuture.supplyAsync {
                    started.await()
                    admin.post("/api/admin/neerc/import", input)
                } }
                started.countDown()
                val results = requests.map { it.join() }
                assertEquals(listOf(0L, 1L), results.map { it.requiredLong("added") }.sorted())
                assertEquals(1L, results.sumOf { it.requiredLong("existing") })
                assertEquals(1, admins.first().get("/api/volunteers").body["volunteers"].objects().size)
            }
        }
    }

    @Test
    fun ordinaryPostRejectsOneByteAbove64KiB() {
        Application(config()).use { app ->
            val admin = Web(app.start()).also { it.login() }
            val requestBytes = 64 * 1024 + 1
            val envelopeBytes = json(mapOf("name" to "")).toByteArray().size
            val body = mapOf("name" to "a".repeat(requestBytes - envelopeBytes))
            assertEquals(requestBytes, json(body).toByteArray().size)
            admin.post("/api/admin/users", body, 413)
        }
    }

    @Test
    fun neercImportUpgradesExistingTrackerAndAcceptsContactsAboveOrdinaryPostLimit() {
        var manager: Long
        Application(config()).use { app ->
            val admin = Web(app.start()).also { it.login() }
            manager = admin.user("Manager", "manager")
            admin.user("Прежний профиль", "volunteer", manager = manager)
            // This models the prior schema with existing accounts and without any NEERC mapping.
            app.db.execute("DROP TABLE neerc_volunteers")
        }
        Application(config()).use { app ->
            val admin = Web(app.start()).also { it.login() }
            val ids = 1001..11000
            val tsv = (listOf(contactsHeader) + ids.map { contact(it, "Имя", "Тестовое") }).joinToString("\n")
            val input = mapOf("tsv" to tsv, "managerId" to manager)
            assertTrue(tsv.toByteArray().size < 1024 * 1024)
            assertTrue(json(input).toByteArray().size > 1024 * 1024)
            assertEquals(10000L, admin.post("/api/admin/neerc/preview", input)["added"])
            val malformed = input + ("tsv" to tsv + "\ninvalid")
            admin.post("/api/admin/neerc/import", malformed, 400)
            assertEquals(listOf("Прежний профиль"), admin.get("/api/volunteers").body["volunteers"].objects().map { it["name"] })
            val confirmed = input + ("expectedNewIds" to ids.toList())
            assertTrue(json(confirmed).toByteArray().size > 1024 * 1024)
            assertEquals(10000L, admin.post("/api/admin/neerc/import", confirmed)["added"])
            val oversized = input + ("tsv" to "Ж".repeat(512 * 1024 + 1))
            admin.post("/api/admin/neerc/preview", oversized, 413)
            admin.post("/api/admin/neerc/import", oversized, 413)
        }
    }

    @Test
    fun managerRevisesOnlyPersonalTeamChoicesAndSupersededReceiptsCannotChangeThem() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).apply { login() }
            admin.user("one-manager", "manager")
            admin.user("another-manager", "manager")
            val manager = Web(port).apply { login("one-manager") }
            val peer = Web(port).apply { login("another-manager") }
            val teams = admin.get("/api/bootstrap").body["teams"].objects().take(3)
            val (a, b, c) = teams.map { it.requiredLong("id") }
            val task = admin.task("Выбор команд").single().requiredLong("id")
            val path = "/api/team-inbox/$task"
            fun Web.choice(view: String = "reviewed") = get("/api/team-inbox?view=$view").body["tasks"].objects().single()
            fun Web.current() = choice().string("reviewVersion")
            val original = manager.choice("pending")
            assertEquals(emptyList<Long>(), original["myTeamIds"])
            val takeKey = mapOf("Idempotency-Key" to "my-initial-accept")
            val take = mapOf("teamIds" to listOf(a,b), "reviewVersion" to original["reviewVersion"])
            manager.post("$path/take", take, extra = takeKey)
            manager.post("$path/take", take, extra = takeKey)
            peer.post("$path/take", mapOf("teamIds" to listOf(b), "reviewVersion" to peer.choice("pending")["reviewVersion"]))
            val choice = manager.choice()
            assertEquals(listOf(a,b), choice["myTeamIds"])
            assertEquals(listOf(b), choice["otherTeamIds"])
            manager.post("$path/take", mapOf("teamIds" to listOf(b,c), "reviewVersion" to choice["reviewVersion"]))
            manager.post("$path/take", take, 409, takeKey)
            manager.post("$path/reject", mapOf("reviewVersion" to choice["reviewVersion"]), 409)
            val dashboard = admin.get("/api/teams/$c").body
            assertEquals(emptyList<Long>(), dashboard["curatedTaskIds"])
            admin.post("/api/teams/$c", mapOf("name" to "Explicit C", "version" to dashboard["version"],
                "curatedTaskIds" to listOf(task)))
            val rejectionKey = mapOf("Idempotency-Key" to "my-rejection")
            val reject = mapOf("reviewVersion" to manager.current())
            manager.post("$path/reject", reject, extra = rejectionKey)
            manager.post("$path/reject", reject, extra = rejectionKey)
            assertEquals(emptyList<Long>(), manager.choice()["myTeamIds"])
            assertEquals(listOf(b,c), admin.get("/api/tasks/$task").body["teamIds"])
            manager.post("$path/take", take, 409, takeKey)
            manager.post("$path/take", mapOf("teamIds" to listOf(a), "reviewVersion" to manager.current()))
            manager.post("$path/reject", reject, 409, rejectionKey)
            assertEquals(listOf(a,b,c), admin.get("/api/tasks/$task").body["teamIds"])
            assertEquals(listOf(a), manager.choice()["myTeamIds"])
            assertEquals(listOf(b), peer.choice()["myTeamIds"])
            peer.post("$path/reject", mapOf("reviewVersion" to peer.current()))
            manager.post("$path/reject", mapOf("reviewVersion" to manager.current()))
            val detail = admin.get("/api/tasks/$task").body
            assertEquals(listOf(c), detail["teamIds"])
            assertEquals(mapOf("accepted" to 0L,"rejected" to 2L,"pending" to 1L,"total" to 3L), detail["teamIntake"])
        }
    }

    @Test
    fun migrationPreservesAmbiguousLegacyRoutesWhenAManagerChangesTheirAnswer() {
        val config = config()
        var task = 0L
        var team = 0L
        Application(config).use { app ->
            val web = Web(app.start()).apply { login() }
            val manager = web.user("legacy-reviewer", "manager")
            team = web.get("/api/bootstrap").body["teams"].objects().first().requiredLong("id")
            task = web.task("Старое решение").single().requiredLong("id")
            app.db.transaction {
                app.db.execute("DROP TABLE team_intake_claims")
                app.db.execute("DROP TABLE team_intake_history")
                app.db.execute("ALTER TABLE work_team_tasks DROP COLUMN curated")
                app.db.execute("ALTER TABLE team_intake_reviews DROP COLUMN version")
                app.db.execute("ALTER TABLE team_intake DROP COLUMN round")
                app.db.execute("INSERT INTO work_team_tasks(task_id,team_id) VALUES (?,?)", task, team)
                app.db.execute("INSERT INTO team_intake_reviews(task_id,manager_id,decision) VALUES (?,?,'take')", task, manager)
            }
        }
        Application(config).use { app ->
            val web = Web(app.start()).apply { login("legacy-reviewer") }
            val row = web.get("/api/team-inbox?view=reviewed").body["tasks"].objects().single()
            assertEquals("take", row["myReview"])
            assertTrue(row.list("myTeamIds").isEmpty())
            assertEquals(listOf(team), row.list("otherTeamIds"))
            web.post("/api/team-inbox/$task/reject", mapOf("reviewVersion" to row["reviewVersion"]))
            assertEquals(listOf(team), web.get("/api/tasks/$task").body["teamIds"])
            assertEquals(listOf(task), web.get("/api/teams/$team").body["curatedTaskIds"])
        }
    }

    @Test
    fun dashboardDeletionRefreshesOnlyLostChoicesAndLastPersonalWithdrawalPreservesRefusals() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).apply { login() }
            admin.user("review-a", "manager")
            admin.user("review-b", "manager")
            val a = Web(port).apply { login("review-a") }
            val b = Web(port).apply { login("review-b") }
            val (one, two) = admin.get("/api/bootstrap").body["teams"].objects().take(2).map { it.requiredLong("id") }
            val task = admin.task("Смена команды").single().requiredLong("id")
            val path = "/api/team-inbox/$task"
            fun Web.row(view: String) = get("/api/team-inbox?view=$view").body["tasks"].objects().single()
            val first = a.row("pending").string("reviewVersion")
            a.post("$path/take", mapOf("teamIds" to listOf(one), "reviewVersion" to first))
            b.post("$path/take", mapOf("teamIds" to listOf(one,two), "reviewVersion" to b.row("pending")["reviewVersion"]))
            val old = b.row("reviewed").string("reviewVersion")
            admin.post("$path/reject")
            val team = admin.get("/api/teams/$one").body
            admin.post("/api/teams/$one/delete", mapOf("version" to team["version"]))
            assertTrue(a.row("pending").list("myTeamIds").isEmpty())
            assertNotEquals(first, a.row("pending")["reviewVersion"])
            a.post("$path/reject", mapOf("reviewVersion" to first), 409)
            b.post("$path/reject", mapOf("reviewVersion" to old), 409)
            val remaining = b.row("reviewed")
            assertEquals(listOf(two), remaining.list("myTeamIds"))
            assertEquals("reject", admin.row("reviewed")["myReview"])
            b.post("$path/reject", mapOf("reviewVersion" to remaining["reviewVersion"]))
            val detail = admin.get("/api/tasks/$task").body
            assertTrue(detail.list("teamIds").isEmpty())
            assertEquals(mapOf("accepted" to 0L,"rejected" to 2L,"pending" to 1L,"total" to 3L), detail["teamIntake"])
            assertEquals("reject", b.row("reviewed")["myReview"])
        }
    }

    @Test
    fun concurrentCorrectionsByTheSameManagerCommitOnlyOneCurrentVersion() {
        val config = config()
        Application(config).use { app ->
            val port = app.start()
            val admin = Web(port).apply { login() }
            val managerId = admin.user("corrections-manager", "manager")
            val manager = Web(port).apply { login("corrections-manager") }
            val teams = admin.get("/api/bootstrap").body["teams"].objects().take(2)
            val (one, two) = teams.map { it.requiredLong("id") }
            val task = admin.task("Два окна").single().requiredLong("id")
            val path = "/api/team-inbox/$task"
            manager.post("$path/take", mapOf("teamIds" to listOf(one)))
            val choice = manager.get("/api/team-inbox?view=reviewed").body["tasks"].objects().single()
            val version = mapOf("reviewVersion" to choice["reviewVersion"])
            Application(config).use { second ->
                val otherSession = Web(second.start()).apply { login("corrections-manager") }
                val start = java.util.concurrent.CountDownLatch(1)
                val move = CompletableFuture.supplyAsync { start.await(); manager.postStatus("$path/take", version + ("teamIds" to listOf(two))) }
                val reject = CompletableFuture.supplyAsync { start.await(); otherSession.postStatus("$path/reject", version) }
                start.countDown()
                assertEquals(listOf(200,409), listOf(move.join(),reject.join()).sorted())
            }
            val updated = manager.get("/api/team-inbox?view=reviewed").body["tasks"].objects().single()
            assertEquals(if (updated["myReview"] == "take") listOf(two) else emptyList<Long>(), updated["myTeamIds"])
            assertEquals(updated["myTeamIds"], admin.get("/api/tasks/$task").body["teamIds"])
            val history = app.db.all("SELECT previous_decision,decision,team_ids FROM team_intake_history WHERE task_id=? AND manager_id=? ORDER BY id", task, managerId)
            assertEquals(listOf("take", updated["myReview"]), history.map { it["decision"] })
            assertEquals(listOf(null,"take"), history.map { it["previous_decision"] })
        }
    }

    @Test
    fun teamInboxKeepsEachManagerDecisionAndBootstrapCountIndependent() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).apply { login() }
            val first = admin.user("first-reader", "manager")
            admin.user("second-reader", "manager")
            admin.user("publisher", "organizer")
            val manager = Web(port).apply { login("first-reader") }
            val peer = Web(port).apply { login("second-reader") }
            val organizer = Web(port).apply { login("publisher") }
            val task = organizer.task("Нужна команда").single().requiredLong("id")
            val path = "/api/team-inbox/$task"
            val teams = admin.get("/api/bootstrap").body["teams"].objects().take(2)
            val (one, two) = teams.map { it.requiredLong("id") }
            val directed = organizer.post("/api/tasks", mapOf("title" to "Сразу в команду", "teamId" to one))["tasks"]
                .objects().single().requiredLong("id")
            val beforeVersion = admin.get("/api/teams/$one").body.requiredLong("version")
            fun Web.inbox(view: String = "pending") = get("/api/team-inbox?view=$view").body["tasks"].objects()
            fun Web.pending() = get("/api/bootstrap").body.requiredLong("teamInboxPending")
            assertEquals(1L, manager.pending())
            assertEquals(1L, peer.pending())
            assertFalse("teamInboxPending" in organizer.get("/api/bootstrap").body)
            organizer.get("/api/team-inbox", 403)
            organizer.post("$path/take", mapOf("teamIds" to listOf(one)), 403)
            manager.get("/api/team-inbox?view=wrong", 400)
            assertEquals(task, manager.inbox().single().requiredLong("id"))
            assertNull(manager.inbox().single()["myReview"])
            manager.post("$path/take", mapOf("teamIds" to emptyList<Long>()), 400)
            manager.post("$path/take", mapOf("teamIds" to listOf(one, 999999)), 404)
            manager.post("/api/team-inbox/$directed/reject", emptyMap(), 409)
            fun totals(accepted: Long, rejected: Long, pending: Long) {
                assertEquals(mapOf("accepted" to accepted, "rejected" to rejected, "pending" to pending,
                    "total" to accepted + rejected + pending), organizer.get("/api/tasks/$task").body["teamIntake"])
            }
            assertFalse("teamIntake" in organizer.get("/api/tasks/$directed").body)
            assertFalse("teamIntake" in manager.get("/api/tasks/$task").body)
            totals(0, 0, 3)
            val rejectionKey = mapOf("Idempotency-Key" to "my-initial-rejection")
            for (recipient in listOf(admin, manager, peer)) recipient.post("$path/reject", extra = rejectionKey)
            totals(0, 3, 0)
            assertEquals("queued", organizer.get("/api/tasks/$task").body.string("status"))
            val another = admin.user("third-reader", "manager")
            totals(0, 3, 1)
            admin.post("/api/admin/users", mapOf("id" to another, "active" to false))
            totals(0, 3, 0)
            val key = mapOf("Idempotency-Key" to "first-choice")
            val take = mapOf("teamIds" to listOf(one, one), "reviewVersion" to manager.inbox("reviewed").single()["reviewVersion"])
            manager.post("$path/take", take, extra = key)
            manager.post("$path/reject", emptyMap(), 409)
            manager.post("$path/reject", emptyMap(), 409, rejectionKey)
            totals(1, 2, 0)
            val after = admin.get("/api/tasks/$task").body
            assertEquals(beforeVersion + 1, admin.get("/api/teams/$one").body.requiredLong("version"))
            manager.post("$path/take", take, extra = key)
            manager.post("$path/take", take + ("reviewVersion" to manager.inbox("reviewed").single()["reviewVersion"]))
            assertEquals(after, admin.get("/api/tasks/$task").body)
            assertEquals(0L, manager.pending())
            assertEquals("take", manager.inbox("reviewed").single().string("myReview"))
            assertEquals(0L, peer.pending())
            val incoming = peer.inbox("reviewed").single()
            assertEquals(listOf(one), incoming.list("teamIds"))
            assertEquals("reject", incoming["myReview"])
            peer.post("$path/reject")
            assertEquals(0L, peer.pending())
            assertEquals("reject", peer.inbox("reviewed").single().string("myReview"))
            assertEquals(0L, admin.pending())
            peer.post("$path/take", mapOf("teamIds" to listOf(one, two), "reviewVersion" to peer.inbox("reviewed").single()["reviewVersion"]))
            assertEquals("take", peer.inbox("reviewed").single().string("myReview"))
            totals(2, 1, 0)
            assertEquals(listOf(one, two), admin.inbox("reviewed").single().list("teamIds"))
            assertNull(admin.get("/api/tasks/$task").body["assignedBy"])
            assertTrue(admin.get("/api/tasks/$task").body["assignments"].objects().isEmpty())
            admin.post("/api/tasks/$task/cancel", mapOf("reason" to "Окончена смена"))
            assertEquals(0L, admin.pending())
            assertTrue(manager.inbox("reviewed").isEmpty())
            peer.post("$path/take", mapOf("teamIds" to listOf(one)), 409)
            admin.post("/api/admin/users", mapOf("id" to first, "roles" to listOf("organizer")))
            manager.login("first-reader")
            manager.post("$path/take", take, 403, key)
        }
    }

    @Test
    fun onlyLosingTheLastTeamReopensAnActiveTaskForAllManagers() {
        val config = config()
        var general = 0L
        Application(config).use { app ->
            val port = app.start()
            val admin = Web(port).apply { login() }
            admin.user("peer", "manager")
            val peer = Web(port).apply { login("peer") }
            val (one, two) = listOf("Одна", "Другая").map { admin.post("/api/teams", mapOf("name" to it)).requiredLong("id") }
            general = admin.task("Общая").single().requiredLong("id")
            fun directed(name: String) = admin.post("/api/tasks", mapOf("title" to name, "teamId" to one))["tasks"]
                .objects().single().requiredLong("id")
            val directed = directed("В команду")
            val cancelled = directed("Закрытая")
            admin.post("/api/tasks/$cancelled/cancel", mapOf("reason" to "Снята"))
            fun Web.pending() = get("/api/team-inbox").body["tasks"].objects().map { it.requiredLong("id") }.toSet()
            admin.post("/api/team-inbox/$general/take", mapOf("teamIds" to listOf(one, two)))
            assertEquals(setOf(general), peer.pending())
            peer.post("/api/team-inbox/$general/reject")
            val histories = admin.get("/api/tasks/$general").body["history"]
            val first = admin.get("/api/teams/$one").body
            admin.post("/api/teams/$one", mapOf("name" to first["name"], "version" to first["version"],
                "taskIds" to emptyList<Long>()))
            assertEquals(setOf(directed), admin.pending())
            assertEquals(setOf(directed), peer.pending())
            val second = admin.get("/api/teams/$two").body
            admin.post("/api/teams/$two/delete", mapOf("version" to second["version"]))
            assertEquals(setOf(directed), admin.pending())
            val last = admin.get("/api/teams/$one").body
            admin.post("/api/teams/$one/delete", mapOf("version" to last["version"]))
            assertEquals(setOf(directed, general), admin.pending())
            assertEquals(setOf(directed, general), peer.pending())
            assertTrue(peer.get("/api/team-inbox?view=reviewed").body["tasks"].objects().isEmpty())
            val history = admin.get("/api/tasks/$general").body["history"].objects()
            assertEquals(listOf("Одна", "Другая"), history.take(2).flatMap { it["data"].objectOrEmpty().list("removedTeamNames") })
            assertEquals(histories, history.drop(2))
            assertEquals(mapOf("accepted" to 0L,"rejected" to 0L,"total" to 2L,"pending" to 2L),
                admin.get("/api/tasks/$general").body["teamIntake"])
        }
        Application(config).use { app ->
            val peer = Web(app.start()).apply { login("peer") }
            assertTrue(peer.get("/api/team-inbox").body["tasks"].objects().any { it.requiredLong("id") == general })
        }
    }

    @Test
    fun failedPersonalReviewRollsBackAllTeamLinksVersionsHistoryAndRetryKey() {
        Application(config()).use { app ->
            val web = Web(app.start()).apply { login() }
            val teams = web.get("/api/bootstrap").body["teams"].objects().take(2)
            val task = web.task("Без частичного принятия").single().requiredLong("id")
            val path = "/api/team-inbox/$task/take"
            val detail = web.get("/api/tasks/$task").body
            val body = mapOf("teamIds" to teams.map { it.requiredLong("id") })
            val key = mapOf("Idempotency-Key" to "recover-review")
            app.db.execute("""CREATE TEMP TRIGGER fail_personal_review BEFORE INSERT ON team_intake_reviews
                BEGIN SELECT RAISE(ABORT,'artificial storage failure'); END""")
            web.post(path, body, 500, key)
            assertEquals(detail, web.get("/api/tasks/$task").body)
            assertEquals(teams, web.get("/api/bootstrap").body["teams"].objects().take(2))
            assertEquals(1L, web.get("/api/bootstrap").body.requiredLong("teamInboxPending"))
            app.db.execute("DROP TRIGGER fail_personal_review")
            web.post(path, body, extra = key)
            assertEquals(body["teamIds"], web.get("/api/tasks/$task").body["teamIds"])
            assertEquals(0L, web.get("/api/bootstrap").body.requiredLong("teamInboxPending"))
        }
    }

    @Test
    fun simultaneousManagersTakeIntoOverlappingTeamsThroughIndependentConnections() {
        val config = config()
        Application(config).use { app ->
            val port = app.start()
            val admin = Web(port).apply { login() }
            admin.user("alice", "manager")
            admin.user("bob", "manager")
            val teams = admin.get("/api/bootstrap").body["teams"].objects().take(3)
            val (a, shared, b) = teams.map { it.requiredLong("id") }
            val task = admin.task("Общий запрос").single().requiredLong("id")
            val oldHistory = admin.get("/api/tasks/$task").body["history"].objects().size
            Application(config).use { second ->
                val clients = listOf(Web(port).apply { login("alice") }, Web(second.start()).apply { login("bob") })
                val gate = java.util.concurrent.CountDownLatch(1)
                val requests = clients.zip(listOf(listOf(a, shared), listOf(shared, b))).map { (client, selection) ->
                    CompletableFuture.supplyAsync {
                        gate.await()
                        val body = mapOf("teamIds" to selection)
                        val key = mapOf("Idempotency-Key" to "my-take")
                        repeat(2) { client.post("/api/team-inbox/$task/take", body, extra = key) }
                    }
                }
                gate.countDown()
                requests.forEach { it.join() }
            }
            val detail = admin.get("/api/tasks/$task").body
            assertEquals(listOf(a,shared,b).sorted(), detail.list("teamIds"))
            assertEquals(oldHistory + 2, detail["history"].objects().size)
            assertEquals(mapOf("accepted" to 2L, "rejected" to 0L, "pending" to 1L, "total" to 3L), detail["teamIntake"])
            for (team in teams) {
                val current = admin.get("/api/teams/${team["id"]}").body
                assertEquals(team.requiredLong("version") + 1, current.requiredLong("version"))
                assertEquals(listOf(task), current.list("taskIds"))
            }
        }
    }

    @Test
    fun teamsHaveStableSharedDashboardsAndPreserveRecordsAfterDeletion() {
        val config = config()
        var lastId = 0L
        Application(config).use { app ->
            val web = Web(app.start()).apply { login() }
            val defaults = web.get("/api/bootstrap").body["teams"].objects()
            assertEquals(listOf("Ceremonies", "Hall", "Logistics", "Press", "Registration", "TC", "Balloons", "Live"), defaults.map { it.string("name") })
            assertTrue(defaults.all { it.enabled("canManage") })
            val task = web.task("Сводка").single().requiredLong("id")
            val person = web.user("person", "volunteer")
            val create = mapOf("name" to "  Ёлки　 и   люди  ", "taskIds" to listOf(task), "volunteerIds" to listOf(person))
            val key = mapOf("Idempotency-Key" to "team-create")
            val team = web.post("/api/teams", create, extra = key)
            assertEquals("Ёлки и люди", team.string("name"))
            assertEquals(listOf(task), team.list("taskIds"))
            assertEquals(listOf(person), team.list("volunteerIds"))
            assertEquals(team, web.post("/api/teams", create, extra = key))
            web.post("/api/teams", mapOf("name" to "е\u0308ЛКИ И ЛЮДИ"), 409)
            web.post("/api/teams", mapOf("name" to "a".repeat(81)), 400)
            val second = web.post("/api/teams", mapOf("name" to "Вторая", "taskIds" to listOf(task), "volunteerIds" to listOf(person)))
            val path = "/api/teams/${team.requiredLong("id")}"
            val edit = mapOf("name" to "Новая", "version" to team["version"])
            val renamed = web.post(path, edit)
            assertEquals(listOf(task), renamed.list("taskIds"))
            web.post(path, edit, 409)
            web.post("$path/delete", mapOf("version" to team["version"]), 409)
            val deleteKey = mapOf("Idempotency-Key" to "team-delete")
            repeat(2) { assertTrue(web.post("$path/delete", mapOf("version" to renamed["version"]), extra = deleteKey).enabled("ok")) }
            web.get(path, 404)
            assertEquals(task, web.get("/api/tasks/$task").body.requiredLong("id"))
            assertTrue(web.get("/api/tasks/$task").body["history"].objects().isNotEmpty())
            assertTrue(web.get("/api/volunteers").body["volunteers"].objects().any { it.requiredLong("id") == person })
            val other = web.get("/api/teams/${second.requiredLong("id")}").body
            assertEquals(listOf(task), other.list("taskIds"))
            assertEquals(listOf(person), other.list("volunteerIds"))
            for (row in defaults + second) {
                lastId = maxOf(lastId, row.requiredLong("id"))
                web.post("/api/teams/${row.requiredLong("id")}/delete", mapOf("version" to row["version"]))
            }
        }
        Application(config).use { app ->
            val web = Web(app.start()).apply { login() }
            assertTrue(web.get("/api/bootstrap").body["teams"].objects().isEmpty())
            val team = web.post("/api/teams", mapOf("name" to "TC"))
            assertTrue(team.requiredLong("id") > lastId)
        }
    }

    @Test
    fun teamOwnershipAndVisiblePoolAreCheckedOnEveryEditAndRetry() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).apply { login() }
            val owner = admin.user("owner", "manager")
            val peer = admin.user("peer", "manager")
            admin.user("reader", "organizer")
            val own = admin.user("owned", "volunteer", manager = owner)
            val external = admin.user("external", "volunteer", manager = peer)
            val manager = Web(port).apply { login("owner") }
            val other = Web(port).apply { login("peer") }
            val visitor = Web(port).apply { login("reader") }
            val defaults = manager.get("/api/bootstrap").body["teams"].objects()
            assertTrue(defaults.none { it.enabled("canManage") })
            val first = defaults.first()
            manager.post("/api/teams/${first.requiredLong("id")}/delete", mapOf("version" to first["version"]), 403)
            visitor.post("/api/teams", mapOf("name" to "X"), 403)
            manager.post("/api/teams", mapOf("name" to "X", "volunteerIds" to listOf(own, external)), 403)
            manager.post("/api/teams", mapOf("name" to "X", "taskIds" to listOf(99999)), 400)
            val input = mapOf("name" to "X", "volunteerIds" to listOf(own))
            manager.post("/api/teams", input, 403, mapOf("X-CSRF-Token" to "wrong"))
            val key = mapOf("Idempotency-Key" to "filtered-create")
            val main = manager.post("/api/teams", input, extra = key)
            val path = "/api/teams/${main.requiredLong("id")}"
            val version = main.requiredLong("version")
            assertFalse(visitor.get(path).body.enabled("canManage"))
            assertTrue(visitor.get(path).body.list("volunteerIds").isEmpty())
            assertTrue(other.get(path).body.list("volunteerIds").isEmpty())
            other.post(path, mapOf("version" to version, "name" to "Y"), 403)
            val expanded = admin.post(path, mapOf("version" to version, "name" to "X", "volunteerIds" to listOf(own,external)))
            manager.post(path, mapOf("version" to expanded["version"], "name" to "Oops", "volunteerIds" to listOf(external)), 403)
            assertEquals("X", admin.get(path).body.string("name"))
            val cleared = manager.post(path, mapOf("version" to expanded["version"], "name" to "My team", "volunteerIds" to emptyList<Long>()))
            assertTrue(cleared.list("volunteerIds").isEmpty())
            assertEquals(listOf(external), admin.get(path).body.list("volunteerIds"))
            assertEquals(listOf(external), other.get(path).body.list("volunteerIds"))
            assertTrue(manager.post("/api/teams", input, extra = key).list("volunteerIds").isEmpty())
            assertEquals(peer, admin.get("/api/volunteers").body["volunteers"].objects().first { it.requiredLong("id") == external }.requiredLong("managerId"))
        }
    }

    @Test
    fun teamEditsDoNotRemoveAMemberWhoJoinedTheVisiblePoolAfterOpening() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).apply { login() }
            val owner = admin.user("manager-a", "manager")
            val other = admin.user("manager-b", "manager")
            val person = admin.user("member", "volunteer", manager = other)
            val manager = Web(port).apply { login("manager-a") }
            val affected = manager.post("/api/teams", mapOf("name" to "Membership"))
            val untouched = manager.post("/api/teams", mapOf("name" to "Unrelated"))
            val affectedPath = "/api/teams/${affected.requiredLong("id")}"
            val untouchedPath = "/api/teams/${untouched.requiredLong("id")}"
            admin.post(affectedPath, mapOf("name" to "Membership", "version" to affected["version"], "volunteerIds" to listOf(person)))
            val preview = manager.get(affectedPath).body
            assertEquals(emptyList<Long>(), preview.list("volunteerIds"))
            admin.post("/api/admin/users", mapOf("id" to person, "managerId" to owner))
            manager.post(affectedPath, mapOf("name" to "Membership", "version" to preview["version"],
                "volunteerIds" to emptyList<Long>()), 409)
            val visible = manager.get(affectedPath).body
            assertEquals(listOf(person), visible.list("volunteerIds"))
            admin.post("/api/admin/users", mapOf("id" to person, "name" to "Новое имя"))
            assertEquals(visible["version"], manager.get(affectedPath).body["version"])
            admin.post("/api/admin/users", mapOf("id" to person, "active" to false))
            assertEquals(emptyList<Long>(), manager.get(affectedPath).body.list("volunteerIds"))
            manager.post(affectedPath, mapOf("name" to "Membership", "version" to visible["version"]), 409)
            assertEquals(untouched["version"], manager.get(untouchedPath).body["version"])
        }
    }

    @Test
    fun teamMigrationCopiesExistingTagAndHallLinksOnlyOnce() {
        val config = config()
        var task = 0L
        var volunteer = 0L
        Application(config).use { app ->
            val web = Web(app.start()).apply { login() }
            val tags = web.get("/api/bootstrap").body["tags"].objects().associate { it.string("name") to it.requiredLong("id") }
            val directions = listOf("TC Assistant", "Baloons", "Live", "Ceremony", "Press", "Registration").map(tags::getValue)
            val hall = tags.getValue("Hall 1")
            task = web.post("/api/tasks", mapOf("title" to "Исходная", "tagIds" to directions, "hallIds" to listOf(hall)))["tasks"]
                .objects().single().requiredLong("id")
            volunteer = web.user("legacy-person", "volunteer", hall = hall, tags = directions)
            web.user("legacy-organizer", "organizer", hall = hall, tags = directions)
        }
        java.sql.DriverManager.getConnection("jdbc:sqlite:${config.database}").use { legacy ->
            legacy.createStatement().use { sql ->
                for (table in listOf("work_team_members","work_team_tasks","work_teams")) sql.execute("DROP TABLE $table")
                sql.execute("DELETE FROM meta WHERE key='work_teams_seeded'")
            }
        }
        Application(config).use { app ->
            val web = Web(app.start()).apply { login() }
            val teams = web.get("/api/bootstrap").body["teams"].objects()
            assertEquals(8, teams.size)
            for (team in teams) {
                val path = "/api/teams/${team.requiredLong("id")}"
                val detail = web.get(path).body
                assertEquals(if (team.string("name") == "Logistics") emptyList() else listOf(task), detail.list("taskIds"))
                assertEquals(if (team.string("name") == "Logistics") emptyList() else listOf(volunteer), detail.list("volunteerIds"))
                web.post(path, mapOf("name" to team.string("name"), "version" to team["version"],
                    "taskIds" to emptyList<Long>(), "volunteerIds" to emptyList<Long>()))
            }
        }
        Application(config).use { app ->
            val web = Web(app.start()).apply { login() }
            val teams = web.get("/api/bootstrap").body["teams"].objects()
            for (team in teams) {
                val detail = web.get("/api/teams/${team.requiredLong("id")}").body
                assertEquals(emptyList<Long>(), detail.list("taskIds"))
                assertEquals(emptyList<Long>(), detail.list("volunteerIds"))
            }
        }
    }

    @Test
    fun browserRevalidatesBundledAssets() {
        Application(config()).use { app ->
            val client = HttpClient.newHttpClient()
            val base = "http://127.0.0.1:${app.start()}"
            fun fetch(path: String, validator: String? = null): HttpResponse<ByteArray> {
                val request = HttpRequest.newBuilder(URI.create(base + path))
                validator?.let { request.header("If-None-Match", it) }
                return client.send(request.build(), HttpResponse.BodyHandlers.ofByteArray())
            }
            val first = fetch("/")
            val etag = first.headers().firstValue("ETag").orElseThrow()
            val cached = fetch("/index.html", "W/$etag")
            assertEquals(304, cached.statusCode())
            assertEquals(0, cached.body().size)
            assertEquals(200, fetch("/app.js", etag).statusCode())
        }
    }

    @Test
    fun pollingRevisionTracksVisibleChangesAndRequiresAnActiveSession() {
        Application(config()).use { app ->
            val web = Web(app.start())
            web.login()
            val initial = web.get("/api/bootstrap").body
            val poll = "/api/bootstrap?since=${initial.string("revision")}"
            assertEquals(setOf("revision", "unchanged", "telegram"), web.get(poll).body.keys)
            web.task("Обновление доски")
            val changed = web.get(poll).body
            assertNotEquals(initial["revision"], changed["revision"])
            assertTrue("users" in changed)
            val afterWrite = "/api/bootstrap?since=${changed.string("revision")}"
            java.sql.DriverManager.getConnection("jdbc:sqlite:${config().database}").use { other ->
                other.createStatement().use { it.executeUpdate("UPDATE tags SET color='#000000' WHERE id=1") }
            }
            assertTrue("users" in web.get(afterWrite).body)
            web.post("/api/logout")
            web.get(afterWrite, 401)
        }
    }

    @Test
    fun sessionAndIdempotency() {
        Application(config()).use { app ->
            val web = Web(app.start())
            assertTrue(web.get("/health").body.enabled("ok"))
            assertEquals("DENY", web.get("/").headers.firstValue("X-Frame-Options").get())
            web.get("/api/bootstrap", 401)
            assertEquals("text/javascript; charset=utf-8", web.get("/ui.js").headers.firstValue("Content-Type").get())
            assertEquals("image/jpeg", web.get("/assets/lidia-perovskaya.jpg").headers.firstValue("Content-Type").get())
            assertEquals("font/ttf", web.get("/assets/manrope.ttf").headers.firstValue("Content-Type").get())
            assertEquals("image/svg+xml", web.get("/assets/nerc-logo.svg").headers.firstValue("Content-Type").get())
            web.login()
            web.post("/api/tasks", mapOf("title" to "Открыть вход"), 403, mapOf("X-CSRF-Token" to "wrong"))
            web.post("/api/tasks", mapOf("title" to "Открыть вход"), 403, mapOf("Origin" to "https://other.test"))
            val header = mapOf("Idempotency-Key" to "task-create-1")
            val first = web.post("/api/tasks", mapOf("title" to "Открыть вход"), extra = header)
            assertEquals(first, web.post("/api/tasks", mapOf("title" to "Открыть вход"), extra = header))
            web.post("/api/tasks", mapOf("title" to "Другое действие"), 409, header)
            val queued = web.get("/api/tasks").body["tasks"].objects().single()
            assertTrue(queued.enabled("canClaim"))
            assertTrue(queued.enabled("canAssign"))
            val id = queued.requiredLong("id")
            val inProgress = web.post("/api/tasks/$id/claim")
            assertFalse(inProgress.enabled("canClaim"))
            assertTrue(inProgress.enabled("canComplete"))
            assertFalse(web.post("/api/tasks/$id/complete").enabled("canComplete"))
            web.post("/api/tasks", mapOf("description" to "  "), 400)
            val description = "Подготовить аппаратуру\nМикрофоны на стойке"
            val created = web.post("/api/tasks", mapOf("description" to description))["tasks"].objects().single()
            assertEquals(description, created.string("description"))
            assertEquals("Подготовить аппаратуру", created.string("title"))
            web.post("/api/logout")
            web.get("/api/bootstrap", 401)
        }
    }

    @Test
    fun volunteerTargetAcceptsExactCountsAndRangesAndPersistsPerTask() {
        var taskId = 0L
        Application(config()).use { app ->
            val admin = Web(app.start()).also { it.login() }
            val halls = admin.get("/api/bootstrap").body["tags"].objects()
                .filter { it.string("kind") == "hall" }.take(2).map { it.requiredLong("id") }
            val tasks = admin.post("/api/tasks", mapOf("description" to "Расставить столы",
                "hallIds" to halls, "volunteerTarget" to "2 - 3"))["tasks"].objects()
            assertEquals(listOf("2–3", "2–3"), tasks.map { it.string("volunteerTarget") })
            taskId = tasks.first().requiredLong("id")
            val secondId = tasks.last().requiredLong("id")
            admin.post("/api/tasks/$taskId/options", mapOf("volunteerTarget" to "3–2"), 400)
            val updated = admin.post("/api/tasks/$taskId/options", mapOf("volunteerTarget" to 4))
            assertEquals("4", updated.string("volunteerTarget"))
            assertEquals("2–3", admin.get("/api/tasks/$secondId").body.string("volunteerTarget"))
            val previous = admin.task("Задача без количества").single()
            assertEquals("", previous.string("volunteerTarget"))
        }
        Application(config().copy(password = null)).use { app ->
            val admin = Web(app.start()).also { it.login() }
            assertEquals("4", admin.get("/api/tasks/$taskId").body.string("volunteerTarget"))
            val cleared = admin.post("/api/tasks/$taskId/options", mapOf("volunteerTarget" to ""))
            assertEquals("", cleared.string("volunteerTarget"))
        }
    }

    @Test
    fun hallPermissionsIndependentTasksAndPersistence() {
        var first = 0L
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val halls = admin.get("/api/bootstrap").body["tags"].objects().filter { it.string("kind") == "hall" }
            assertTrue(halls.any { it.string("name") == "Hall 5" })
            val a = halls[0].requiredLong("id")
            val b = halls[1].requiredLong("id")
            admin.user("hall-manager", "manager", hall = a)
            val manager = Web(port).also { it.login("hall-manager") }
            val pair = admin.task("Разложить материалы", a, b)
            assertEquals(1, pair.map { it.longOrNull("groupId") }.distinct().size)
            first = pair.first().requiredLong("id")
            val second = pair.last().requiredLong("id")
            assertEquals(1, manager.get("/api/tasks?scope=home").body["tasks"].listOrEmpty().size)
            assertEquals(2, manager.get("/api/tasks").body["tasks"].listOrEmpty().size)
            val specificHall = manager.get("/api/tasks?scope=hall&hallId=$b&status=queued&assignment=free")
                .body["tasks"].objects().single()
            assertEquals(second, specificHall.requiredLong("id"))
            assertFalse(manager.get("/api/tasks/$second").body.enabled("canWork"))
            manager.post("/api/tasks/$second/claim", status = 403)
            assertEquals("in_progress", manager.post("/api/tasks/$first/claim").string("status"))
            val mine = manager.get("/api/tasks?scope=mine&status=in_progress&assignment=assigned")
                .body["tasks"].objects().single()
            assertEquals(first, mine.requiredLong("id"))
            assertEquals("queued", manager.get("/api/tasks/$second").body.string("status"))
            admin.post("/api/admin/settings", mapOf("crossHall" to true))
            assertEquals("in_progress", manager.post("/api/tasks/$second/claim").string("status"))
            manager.post("/api/tasks/$first/complete")
        }
        Application(config().copy(password = null)).use { app ->
            val web = Web(app.start()).also { it.login() }
            val task = web.get("/api/tasks/$first").body
            assertEquals("done", task.string("status"))
            assertEquals(3, task["history"].listOrEmpty().size)
        }
    }

    @Test
    fun concurrentClaimHasOneWinner() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val id = admin.task("Дежурство").single().requiredLong("id")
            val people = listOf("one", "two").map { name ->
                admin.user(name, "organizer")
                Web(port).also { it.login(name) }
            }
            val claims = people.map { web ->
                CompletableFuture.supplyAsync { runCatching { web.post("/api/tasks/$id/claim") }.isSuccess }
            }
            assertEquals(1, claims.count { it.get() })
            assertEquals(2, admin.get("/api/tasks/$id").body["history"].listOrEmpty().size)
        }
    }

    @Test
    fun individualTextEditsPreserveHallSourceSiblingsAndLiveAssignment() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val halls = admin.get("/api/bootstrap").body["tags"].objects().filter { it["kind"] == "hall" }.take(2)
                .map { it.requiredLong("id") }
            val managerId = admin.user("Редактор", "manager", hall = halls.first())
            val volunteer = admin.user("Исполнитель", "volunteer", manager = managerId)
            val manager = Web(port).also { it.login("Редактор") }
            admin.user("Посторонний", "organizer", hall = halls.first())
            val peer = Web(port).also { it.login("Посторонний") }
            val team = admin.get("/api/bootstrap").body["teams"].objects().first()["id"]
            val source = "Проверка Shemplo #tid17 · зал Лекторий"
            val original = "Старый текст\n\n$source"
            val children = admin.post("/api/tasks", mapOf("title" to "Исходное", "description" to original,
                "hallIds" to halls, "teamIds" to listOf(team)))["tasks"].objects()
            val path = "/api/tasks/${children.first()["id"]}"
            val sibling = "/api/tasks/${children.last()["id"]}"
            val personTask = manager.post("$path/assign", mapOf("volunteerIds" to listOf(volunteer)))
            val input = mapOf("title" to "Новый заголовок", "description" to "Новое описание",
                "expectedTextVersion" to 1, "reason" to "Уточнили место")
            manager.post("$sibling/text", input, 403)
            peer.post("$path/text", input, 403)
            manager.post("$path/text", input - "expectedTextVersion", 400)
            manager.post("$path/text", input + ("title" to " "), 400)
            manager.post("$path/text", input + ("description" to "ю".repeat(15000)), 400)
            val originalDetail = admin.get(path).body
            assertEquals(source, originalDetail["descriptionSource"])
            assertEquals("Старый текст", originalDetail["editableDescription"])
            app.db.execute("UPDATE users SET chat_id=9001 WHERE id=?", volunteer)
            val messages = mutableListOf<Pair<String, Data>>()
            val outbox = TelegramOutbox(app.domain, TelegramApi { method, payload ->
                messages.add(method to payload)
                mapOf("message_id" to messages.size)
            })
            outbox.drain()
            messages.clear()
            val key = mapOf("Idempotency-Key" to "edit-copy")
            val updated = manager.post("$path/text", input, extra = key)
            assertEquals(2L, updated["textVersion"])
            assertEquals("Новое описание\n\n$source", updated["description"])
            assertEquals(listOf(team), updated["teamIds"])
            for (field in listOf("id", "groupId", "assignments", "generation", "status", "assignedBy"))
                assertEquals(personTask[field], updated[field], field)
            val event = updated["history"].objects().first()
            assertEquals("Изменён текст задачи", event["event"])
            assertEquals(managerId, event["actorId"])
            assertEquals(listOf("title", "description"), event["data"].objectOrEmpty()["fields"])
            assertEquals("Уточнили место", event["data"].objectOrEmpty()["reason"])
            assertEquals(original, admin.get(sibling).body["description"])
            assertEquals(1L, admin.get(sibling).body["textVersion"])
            val board = manager.get("/api/tasks?teamId=$team").body["tasks"].objects()
            assertEquals(setOf("Исходное", "Новый заголовок"), board.map { it.string("title") }.toSet())
            assertEquals(setOf("Исходное"), board.map { it.string("publicationTitle") }.toSet())
            outbox.drain()
            assertTrue(messages.any { (method, p) -> method == "editMessageText" && p.string("text").contains("Новое описание") &&
                p.string("text").contains("Новый заголовок") && json(p["reply_markup"]).contains("accept:") })
            fun outboxSize() = app.db.one("SELECT count(*) AS n FROM outbox")!!.requiredLong("n")
            val count = outboxSize()
            assertEquals(updated, manager.post("$path/text", input, extra = key))
            assertEquals(updated, manager.post("$path/text", input + ("expectedTextVersion" to 2)))
            assertEquals(count, outboxSize())
            manager.post("$path/text", input + ("description" to "Поздняя правка"), 409)
            val closed = admin.post("$path/status", mapOf("status" to "done", "expectedStatus" to "queued", "generation" to updated["generation"]))
            val late = manager.post("$path/text", input + mapOf("expectedTextVersion" to 2, "description" to ""))
            assertEquals("", late["editableDescription"])
            assertEquals(closed["completion"], late["completion"])
            assertEquals(late, manager.post("$path/text", input, extra = key))
        }
    }

    @Test
    fun reopeningQuestionRestoresActiveBlockerAndNotifiesEachResolutionRound() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val tag = admin.get("/api/bootstrap").body["tags"].objects().first().requiredLong("id")
            val managerId = admin.user("Координатор", "manager")
            val manager = Web(port).also { it.login("Координатор") }
            val volunteer = admin.user("Помощник", "volunteer", manager = managerId)
            val peerId = admin.user("Получатель", "organizer", tags = listOf(tag))
            val peer = Web(port).also { it.login("Получатель") }
            app.db.execute("UPDATE users SET chat_id=7001,telegram_id=7001 WHERE id=?", volunteer)
            val task = manager.task("Терминальная задача").single().requiredLong("id")
            val assignment = manager.post("/api/tasks/$task/assign", mapOf("volunteerIds" to listOf(volunteer)))
            val question = Discussions(app.domain).create(volunteer, task, QuestionInput("Как найти зал?"), assignment.requiredLong("generation"))
            val qid = question.requiredLong("id")
            val path = "/api/questions/$qid"
            manager.post("$path/forward", mapOf("tagIds" to listOf(tag), "blocking" to true))
            val closed = manager.post("$path/close", mapOf("body" to "Решено"))
            manager.post("/api/tasks/$task/status", mapOf("status" to "done", "expectedStatus" to "queued", "generation" to assignment["generation"]))
            val version = closed.requiredLong("resolutionVersion")
            val request = mapOf("expectedVersion" to version)
            val key = mapOf("Idempotency-Key" to "reopen-discussion")
            peer.post("$path/reopen", request, 403)
            manager.post("$path/reopen", emptyMap(), 400)
            manager.post("$path/reopen", mapOf("expectedVersion" to version - 1), 409)
            val fresh = manager.post("$path/reopen", request, extra = key)
            assertEquals("open", fresh["state"])
            assertEquals(version + 1, fresh["resolutionVersion"])
            assertEquals(closed["messages"], fresh["messages"])
            assertEquals(fresh, manager.post("$path/reopen", request, extra = key))
            val detail = manager.get("/api/tasks/$task").body
            assertEquals("done", detail["status"])
            assertTrue(detail.enabled("blocked"))
            assertEquals(1L, detail["openQuestions"])
            assertEquals(listOf(qid), peer.get("/api/questions").body["questions"].objects().map { it.requiredLong("id") })
            manager.post("$path/close", mapOf("expectedVersion" to version), 409)
            manager.post("$path/close", emptyMap(), 409)
            val again = admin.post("$path/close", mapOf("expectedVersion" to version + 1))
            assertEquals(again, manager.post("$path/reopen", request, extra = key))
            manager.post("$path/reopen", request, 409)
            admin.post("$path/reopen", mapOf("expectedVersion" to version + 2))
            val notices = app.db.all("SELECT text FROM notifications WHERE question_id=? AND user_id=?", qid, peerId)
            assertEquals(2, notices.count { it.string("text").contains("снова открыт") })
            assertEquals(2, notices.count { it.string("text").contains("решён") })
            val sent = mutableListOf<String>()
            val outbox = TelegramOutbox(app.domain, TelegramApi { _, payload ->
                sent.add(payload.string("text"))
                mapOf("message_id" to sent.size)
            })
            repeat(3) { outbox.drain() }
            assertEquals(2, sent.count { "снова открыт" in it })
            assertEquals(2, sent.count { "решён" in it })
            val audit = manager.get("/api/tasks/$task").body["history"].objects().filter { it["event"] == "Вопрос снова открыт" }
            assertEquals(2, audit.size)
            assertEquals(qid, audit.first()["data"].objectOrEmpty()["questionId"])
        }
    }

    @Test
    fun manualStatusChecksSnapshotAndRefreshesRealAssignmentsOnReopen() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val managerId = admin.user("Координатор", "manager")
            val manager = Web(port).also { it.login("Координатор") }
            val person = admin.user("Исполнитель", "volunteer", manager = managerId)
            val former = admin.user("Бывший исполнитель", "volunteer", manager = managerId)
            for (who in listOf(person, former)) app.db.execute("UPDATE users SET chat_id=? WHERE id=?", 1000 + who, who)
            val task = manager.task("Экран").single().requiredLong("id")
            val path = "/api/tasks/$task"
            val generation = manager.post("$path/assign", mapOf("volunteerIds" to listOf(person, former))).requiredLong("generation")
            val messages = mutableListOf<Pair<String, Data>>()
            val outbox = TelegramOutbox(app.domain, TelegramApi { method, payload ->
                messages.add(method to payload)
                mapOf("message_id" to messages.size)
            })
            outbox.drain()
            val version = manager.post("$path/reassign", mapOf("generation" to generation, "volunteerIds" to listOf(person)))
                .requiredLong("generation")
            outbox.drain()
            val change = mapOf("status" to "done", "expectedStatus" to "queued", "generation" to version)
            for (field in change.keys) manager.post("$path/status", change - field, 400)
            manager.post("$path/status", change + ("status" to "garbage"), 400)
            manager.post("$path/status", change + ("reason" to "а".repeat(2001)), 400)
            val pendingTeam = admin.get("/api/bootstrap").body["teams"].objects().first().requiredLong("id")
            manager.post("/api/team-inbox/$task/take", mapOf("teamIds" to listOf(pendingTeam)))
            val reviewBefore = app.db.all("SELECT * FROM team_intake_reviews WHERE task_id=?", task)
            val linksBefore = app.db.all("SELECT * FROM work_team_tasks WHERE task_id=?", task)
            app.domain.taskWorkflow.accept(person, task, version)
            manager.post("$path/status", change, 409)
            app.domain.taskWorkflow.complete(person, task, version)
            val completed = manager.get(path).body["completion"].objectOrEmpty()
            assertEquals("completed", completed["kind"])
            assertEquals(person, completed["actorId"])
            outbox.drain()
            manager.post("$path/status", change + ("expectedStatus" to "in_progress"), 409)
            app.db.execute("INSERT INTO telegram_state(user_id,task_id,generation) VALUES (?,?,?)", person, task, version)
            val reopen = mapOf("status" to "queued", "expectedStatus" to "done", "generation" to version, "reason" to "Проверить ещё раз")
            val key = mapOf("Idempotency-Key" to "reopen-once")
            val before = app.db.one("SELECT max(id) AS id FROM outbox")!!.requiredLong("id")
            val fresh = manager.post("$path/status", reopen, extra = key)
            assertEquals(fresh, manager.post("$path/status", reopen, extra = key))
            assertEquals(null, fresh["completion"])
            assertEquals(true, fresh["awaitingAcceptance"])
            assertEquals(listOf(mapOf("volunteerId" to person, "acceptedAt" to null)), fresh["assignments"])
            assertEquals(version + 1, fresh["generation"])
            assertEquals(managerId, fresh["assignedBy"])
            assertNull(app.db.one("SELECT 1 FROM telegram_state WHERE task_id=?", task))
            assertEquals(reviewBefore, app.db.all("SELECT * FROM team_intake_reviews WHERE task_id=?", task))
            assertEquals(linksBefore, app.db.all("SELECT * FROM work_team_tasks WHERE task_id=?", task))
            manager.post("$path/status", reopen, 409)
            manager.post("$path/status", reopen + ("status" to "cancelled"), 409, key)
            val noOp = mapOf("status" to "queued", "expectedStatus" to "queued", "generation" to version + 1)
            assertEquals(fresh, manager.post("$path/status", noOp))
            assertEquals(listOf(person, former).sorted(), app.db.all("SELECT user_id FROM outbox WHERE id>? AND kind='task' ORDER BY user_id", before)
                .map { it.requiredLong("user_id") })
            assertEquals(409, assertThrows(AppError::class.java) { app.domain.taskWorkflow.accept(person, task, version) }.status)
            messages.clear()
            outbox.drain()
            for (who in listOf(person, former)) assertTrue(messages.any { (method, p) ->
                method == "editMessageText" && p["chat_id"] == 1000 + who && p["reply_markup"].objectOrEmpty().list("inline_keyboard").isEmpty()
            })
            assertTrue(messages.any { (method, p) -> method == "sendMessage" && p["chat_id"] == 1000 + person &&
                json(p["reply_markup"]).contains("accept:$task:${version + 1}") })
            assertFalse(messages.any { (method, p) -> method == "sendMessage" && p["chat_id"] == 1000 + former })
            val corrected = manager.post("$path/status", noOp + ("status" to "done"))
            val attribution = corrected["completion"].objectOrEmpty()
            assertEquals("corrected", attribution["kind"])
            assertEquals(managerId, attribution["actorId"])
            assertEquals(corrected["history"].objects().first()["createdAt"], attribution["createdAt"])
            assertEquals(corrected, manager.post("$path/status", reopen, extra = key))
        }
    }

    @Test
    fun reassignmentPreservesAcceptanceAndReissuesOnlyCurrentTelegramButtons() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val owner = admin.user("Координатор", "manager")
            val manager = Web(port).also { it.login("Координатор") }
            fun volunteer(name: String) = admin.user(name, "volunteer", manager = owner)
            val kept = volunteer("Первый")
            val removed = volunteer("Второй")
            val added = volunteer("Третий")
            val task = manager.task("Проверить экраны").single().requiredLong("id")
            val path = "/api/tasks/$task"
            val assigned = manager.post("$path/assign", mapOf("volunteerIds" to listOf(kept, removed)))
            val generation = assigned.requiredLong("generation")
            for (person in listOf(kept, removed, added)) app.db.execute("UPDATE users SET chat_id=? WHERE id=?", 1000 + person, person)
            val messages = mutableListOf<Pair<String, Data>>()
            val outbox = TelegramOutbox(app.domain, TelegramApi { method, payload ->
                messages.add(method to payload)
                mapOf("message_id" to messages.size)
            })
            app.domain.taskWorkflow.accept(kept, task, generation)
            outbox.drain()
            messages.clear()
            val before = manager.get(path).body
            val accepted = before["assignments"].objects().single { it["volunteerId"] == kept }["acceptedAt"]
            val body = mapOf("volunteerIds" to listOf(kept, added), "generation" to generation)
            val key = mapOf("Idempotency-Key" to "team-change")
            val changed = manager.post("$path/reassign", body, extra = key)
            assertEquals(changed, manager.post("$path/reassign", body, extra = key))
            assertTrue(changed.enabled("canReassign"))
            assertEquals("in_progress", changed["status"])
            assertEquals(generation + 1, changed["generation"])
            val team = changed["assignments"].objects().associate { it["volunteerId"] to it["acceptedAt"] }
            assertNotNull(accepted)
            assertEquals(mapOf(kept to accepted, added to null), team)
            outbox.drain()
            for (person in listOf(kept, removed)) {
                assertTrue(messages.any { (method, p) -> method == "editMessageText" && p["chat_id"] == 1000 + person &&
                    p["reply_markup"].objectOrEmpty().list("inline_keyboard").isEmpty() })
            }
            for (person in listOf(kept, added)) {
                assertTrue(messages.any { (method, p) -> method == "sendMessage" && p["chat_id"] == 1000 + person &&
                    json(p["reply_markup"]).contains(":$task:${generation + 1}") })
            }
            assertEquals(409, assertThrows(AppError::class.java) { app.domain.taskWorkflow.complete(kept, task, generation) }.status)
            val now = body + ("generation" to generation + 1)
            assertEquals(changed["history"], manager.post("$path/reassign", now)["history"])
            manager.post("$path/reassign", body, 409)
            val roster = manager.get("/api/volunteers").body["volunteers"].objects()
            val card = roster.single { it["id"] == kept }["tasks"].objects().single()
            assertTrue(card.enabled("canReassign"))
            assertEquals(changed["generation"], card["generation"])
            manager.post("$path/reassign", mapOf("generation" to generation + 1), 400)
            val empty = manager.post("$path/reassign", now + ("volunteerIds" to emptyList<Long>()))
            assertEquals("queued", empty["status"])
            assertNull(empty["assignedBy"])
            assertTrue(empty.enabled("canAssign"))
            assertFalse(empty.enabled("canReassign"))
        }
    }

    @Test
    fun transferMovesOneVolunteerAtomicallyAndPreservesBothTeamsAndHistory() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val owner = admin.user("Manager", "manager")
            val manager = Web(port).also { it.login("Manager") }
            val moving = admin.user("А", "volunteer", manager = owner)
            val remaining = admin.user("Б", "volunteer", manager = owner)
            val occupied = admin.user("В", "volunteer", manager = owner)
            val source = manager.task("Источник").single().requiredLong("id")
            val target = manager.task("Назначение").single().requiredLong("id")
            val first = manager.post("/api/tasks/$source/assign", mapOf("volunteerIds" to listOf(moving, remaining)))
            val free = manager.get("/api/tasks/$target").body
            val second = manager.post("/api/tasks/$target/assign", mapOf("volunteerIds" to listOf(occupied)))
            val original = first.requiredLong("generation")
            val current = second.requiredLong("generation")
            app.domain.taskWorkflow.accept(moving, source, original)
            app.domain.taskWorkflow.accept(occupied, target, current)
            val saved = manager.get("/api/tasks/$target").body["assignments"].objects().single()["acceptedAt"]
            val input = mapOf("volunteerId" to moving, "targetTaskId" to target, "generation" to original, "targetGeneration" to current)
            val path = "/api/tasks/$source/transfer"
            manager.post(path, input + ("targetGeneration" to free["generation"]), 409)
            assertTrue(app.domain.assigned(source, moving))
            val before = app.db.one("SELECT max(id) AS id FROM outbox")!!.requiredLong("id")
            val key = mapOf("Idempotency-Key" to "move-person")
            val response = manager.post(path, input, extra = key)
            assertEquals(response, manager.post(path, input, extra = key))
            val from = response["source"].objectOrEmpty()
            val to = response["target"].objectOrEmpty()
            assertEquals(original + 1, from["generation"])
            assertEquals(current + 1, to["generation"])
            assertEquals("queued", from["status"])
            assertEquals(owner, from["assignedBy"])
            assertEquals(listOf(remaining), from["assignments"].objects().map { it["volunteerId"] })
            assertEquals("in_progress", to["status"])
            assertEquals(mapOf(occupied to saved, moving to null), to["assignments"].objects().associate { it["volunteerId"] to it["acceptedAt"] })
            for (task in listOf(from, to)) assertTrue(task["history"].objects().first()["data"].objectOrEmpty()["volunteerId"] == moving)
            val refreshed = app.db.all("SELECT task_id,user_id FROM outbox WHERE id>? AND kind='task'", before)
            assertEquals(setOf(source to remaining, source to moving, target to occupied, target to moving),
                refreshed.map { it["task_id"] to it["user_id"] }.toSet())
            manager.post(path, input, 409)
            val last = manager.task("Чистая цель").single()
            val final = manager.post(path, mapOf("volunteerId" to remaining, "targetTaskId" to last["id"],
                "generation" to from["generation"], "targetGeneration" to last["generation"]))
            assertTrue(final["source"].objectOrEmpty().enabled("canAssign"))
            assertNull(final["source"].objectOrEmpty()["assignedBy"])
            assertEquals(owner, final["target"].objectOrEmpty()["assignedBy"])
        }
    }

    @Test
    fun transferAndReassignmentRespectManagerPoolHallAndTaskOwnership() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val halls = admin.get("/api/bootstrap").body["tags"].objects().filter { it["kind"] == "hall" }.take(2)
            val owner = admin.user("Manager", "manager", hall = halls[0].requiredLong("id"))
            val other = admin.user("Other", "manager")
            val manager = Web(port).also { it.login("Manager") }
            val outsider = Web(port).also { it.login("Other") }
            val person = admin.user("Volunteer", "volunteer", manager = owner)
            val foreign = admin.user("Foreign", "volunteer", manager = other)
            val source = manager.task("Команда").single().requiredLong("id")
            val path = "/api/tasks/$source"
            val assignment = manager.post("$path/assign", mapOf("volunteerIds" to listOf(person)))
            val version = assignment.requiredLong("generation")
            val desired = mapOf("generation" to version, "volunteerIds" to listOf(person, foreign))
            manager.post("$path/reassign", desired, 403)
            for (notOwner in listOf(admin, outsider)) {
                assertFalse(notOwner.get(path).body.enabled("canReassign"))
                notOwner.post("$path/reassign", desired + ("volunteerIds" to emptyList<Long>()), 403)
            }
            fun transfer(target: Data, status: Int) = manager.post("$path/transfer", mapOf("volunteerId" to person, "generation" to version,
                "targetTaskId" to target["id"], "targetGeneration" to target["generation"]), status)
            transfer(assignment, 400)
            val remoteHall = admin.task("Другой холл", halls[1].requiredLong("id")).single()
            transfer(remoteHall, 403)
            fun newPath() = "/api/tasks/" + admin.task("Проверка состава").single().requiredLong("id")
            val assignedToOther = newPath()
            transfer(outsider.post("$assignedToOther/assign", mapOf("volunteerIds" to listOf(foreign))), 403)
            val claimed = newPath()
            val self = manager.post("$claimed/claim")
            transfer(self, 409)
            manager.post("$claimed/reassign", mapOf("generation" to self["generation"], "volunteerIds" to listOf(person)), 409)
            val ended = newPath()
            transfer(admin.post("$ended/cancel", mapOf("reason" to "Задача больше не нужна")), 409)
            val duplicate = newPath()
            transfer(manager.post("$duplicate/assign", mapOf("volunteerIds" to listOf(person))), 409)
            val free = manager.task("Свободная задача").single()
            val before = manager.get(path).body
            admin.post("/api/admin/users", mapOf("id" to person, "managerId" to other))
            transfer(free, 403)
            assertEquals(before, manager.get(path).body)
            manager.post("$path/reassign", desired + ("volunteerIds" to listOf(person)))
            assertEquals(assignment["generation"], manager.get(path).body["generation"])
            val cancelled = manager.post("$path/cancel", mapOf("reason" to "Окончание смены"))
            manager.post("$path/reassign", desired + ("generation" to cancelled["generation"]), 409)
            assertFalse(cancelled.enabled("canReassign"))
        }
    }

    @Test
    fun transferRollsBackBothTasksOnAStorageFailureAndConcurrentMovesHaveOneWinner() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val owner = admin.user("Manager", "manager")
            val volunteer = admin.user("Volunteer", "volunteer", manager = owner)
            val manager = Web(port).also { it.login("Manager") }
            val source = manager.task("Источник").single().requiredLong("id")
            val assigned = manager.post("/api/tasks/$source/assign", mapOf("volunteerIds" to listOf(volunteer)))
            val version = assigned.requiredLong("generation")
            val destinations = listOf("Одна цель", "Вторая цель").map { manager.task(it).single() }
            val target = destinations.first()
            val input = mapOf("volunteerId" to volunteer, "generation" to version, "targetTaskId" to target["id"],
                "targetGeneration" to target["generation"])
            val outboxBefore = app.db.all("SELECT * FROM outbox")
            app.db.execute("""CREATE TEMP TRIGGER simulate_error BEFORE INSERT ON assignments WHEN NEW.task_id=${target.requiredLong("id")}
                BEGIN SELECT RAISE(ABORT,'artificial storage failure'); END""")
            manager.post("/api/tasks/$source/transfer", input, 500)
            assertEquals(assigned, manager.get("/api/tasks/$source").body)
            assertEquals(target["generation"], manager.get("/api/tasks/${target["id"]}").body["generation"])
            assertEquals(outboxBefore, app.db.all("SELECT * FROM outbox"))
            app.db.execute("DROP TRIGGER simulate_error")
            Database(config().database).use { otherConnection ->
                val workflows = listOf(app.domain.taskWorkflow, Domain(otherConnection).taskWorkflow)
                val start = java.util.concurrent.CountDownLatch(1)
                val moves = workflows.zip(destinations).map { (workflow, to) ->
                    CompletableFuture.supplyAsync {
                        start.await()
                        try {
                            workflow.transfer(owner, source, version, volunteer, to.requiredLong("id"), to.requiredLong("generation"))
                            200
                        } catch (error: AppError) { error.status }
                    }
                }
                start.countDown()
                assertEquals(listOf(200, 409), moves.map { it.join() }.sorted())
                assertFalse(app.domain.assigned(source, volunteer))
                assertEquals(1, destinations.count { app.domain.assigned(it.requiredLong("id"), volunteer) })
            }
        }
    }

    @Test
    fun telegramGroupAndDiscussionRoundTrip() {
        val api = TestBot()
        val cfg = config().copy(telegramToken = "fixture", telegramUsername = "fixture_bot")
        Application(cfg, api).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val direction = admin.get("/api/bootstrap").body["tags"].objects().first { it.string("kind") == "direction" }.requiredLong("id")
            val managerId = admin.user("manager", "manager")
            val one = admin.user("volunteer-one", "volunteer", manager = managerId)
            val two = admin.user("volunteer-two", "volunteer", manager = managerId)
            admin.user("outside", "volunteer", manager = admin.user("another", "manager"))
            val reader = admin.user("reader", "organizer", tags = listOf(direction))
            val receiver = Web(port).also { it.login("reader") }
            val manager = Web(port).also { it.login("manager") }
            Web(port).login("volunteer-one", 401)
            val task = manager.task("Доставка комплектов").single().requiredLong("id")
            val generation = manager.post("/api/tasks/$task/assign", mapOf("volunteerIds" to listOf(one, two))).requiredLong("generation")
            assertTrue(manager.get("/api/tasks/$task").body.enabled("awaitingAcceptance"))
            assertTrue(manager.get("/api/volunteers").body["volunteers"].objects().none { it.enabled("free") })
            await { manager.get("/api/deliveries").body["deliveries"].objects().any { it.string("status") == "failed" } }

            for ((person, chat) in listOf(one to 601L, two to 602L)) {
                val invite = manager.post("/api/volunteers/$person/link").string("url").substringAfter("start=")
                api.message(app.bot, chat, "/start $invite")
                assertEquals(chat, app.domain.user(person).telegramId)
                assertNotNull(app.db.one("SELECT used_at FROM link_tokens WHERE token_hash=?", hashToken(invite))?.longOrNull("used_at"))
            }
            await { api.calls.count { it.first == "sendMessage" && it.second.containsKey("reply_markup") } == 2 }
            api.callback(app.bot, 601, "accept:$task:$generation")
            assertEquals("in_progress", manager.get("/api/tasks/$task").body.string("status"))
            await {
                api.calls.any { (method, payload) ->
                    method == "editMessageText" && payload.longOrNull("chat_id") == 602L &&
                        payload.string("text").contains("ожидает принятия") &&
                        json(payload["reply_markup"]).contains("accept:$task:$generation")
                }
            }

            api.callback(app.bot, 601, "question:$task:$generation")
            val update = api.message(app.bot, 601, "Где взять коробки?")
            app.bot.handle(update)
            val question = manager.get("/api/questions?box=volunteer").body["questions"].objects().single()
            assertEquals(1, question["messages"].listOrEmpty().size)
            val qid = question.requiredLong("id")
            assertTrue(receiver.get("/api/questions").body["questions"].listOrEmpty().isEmpty())
            manager.post("/api/questions/$qid/forward", mapOf("tagIds" to listOf(direction), "blocking" to true, "urgency" to "urgent"))
            val addressed = receiver.get("/api/questions").body["questions"].objects().single()
            assertEquals(listOf(reader), addressed.list("recipientIds"))
            receiver.post("/api/questions/$qid/reply", mapOf("body" to "В комнате 3"))
            assertTrue(manager.get("/api/tasks/$task").body.enabled("blocked"))
            manager.post("/api/questions/$qid/reply", mapOf("body" to "Заберите у стойки"))
            await { app.db.one("SELECT 1 FROM outbox WHERE status='sent' AND payload LIKE ?", "%Заберите у стойки%") != null }
            val replyTo = api.sentMessages.single { it.second.string("text").contains("Заберите у стойки") }.first
            api.callback(app.bot, 601, "question:$task:$generation")
            val followUp = api.message(app.bot, 601, "А какая стойка?", replyTo)
            app.bot.handle(followUp)
            val continued = manager.get("/api/questions?box=volunteer").body["questions"].objects().single()
            assertEquals(qid, continued.requiredLong("id"))
            assertEquals("А какая стойка?", continued["messages"].objects().last().string("body"))
            assertEquals(1, continued["messages"].objects().count { it.string("body") == "А какая стойка?" })
            manager.post("/api/questions/$qid/close")
            assertFalse(manager.get("/api/tasks/$task").body.enabled("blocked"))
            api.callback(app.bot, 602, "complete:$task:$generation")
            assertEquals("done", manager.get("/api/tasks/$task").body.string("status"))
            await { api.calls.any { it.first == "editMessageText" && it.second.string("text").contains("Выполнена") } }
        }
    }

    @Test
    fun returnedAssignmentRejectsOldButtons() {
        val api = TestBot()
        Application(config().copy(telegramToken = "fixture", telegramUsername = "fixture_bot"), api).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val managerId = admin.user("manager", "manager")
            val volunteer = admin.user("volunteer", "volunteer", manager = managerId)
            val manager = Web(port).also { it.login("manager") }
            val invite = manager.post("/api/volunteers/$volunteer/link").string("url").substringAfter("start=")
            api.message(app.bot, 601, "/start $invite")
            api.message(app.bot, 602, "/start $invite")
            assertEquals(601L, app.domain.user(volunteer).telegramId)
            val task = manager.task("Разметить зал").single().requiredLong("id")
            val previous = manager.post("/api/tasks/$task/assign", mapOf("mode" to "all")).requiredLong("generation")
            manager.post("/api/tasks/$task/reset", mapOf("reason" to "Изменили план"))
            val current = manager.post("/api/tasks/$task/assign", mapOf("mode" to "all")).requiredLong("generation")
            api.callback(app.bot, 601, "accept:$task:$previous")
            assertEquals("queued", manager.get("/api/tasks/$task").body.string("status"))
            assertTrue(api.calls.any { it.first == "answerCallbackQuery" && it.second.enabled("show_alert") })
            api.callback(app.bot, 601, "accept:$task:$current")
            assertEquals("in_progress", manager.get("/api/tasks/$task").body.string("status"))
        }
    }

    @Test
    fun accountChangesValidatePoolAndRevokeAccessAtomically() {
        Application(config()).use { app ->
            val port = app.start()
            val admin = Web(port).also { it.login() }
            val oldManager = admin.user("old-manager", "manager")
            val newManager = admin.user("new-manager", "manager")
            val volunteer = admin.user("member", "volunteer", manager = oldManager)
            val oldWeb = Web(port).also { it.login("old-manager") }
            val newWeb = Web(port).also { it.login("new-manager") }
            assertEquals(listOf(volunteer), oldWeb.post("/api/volunteers/preview", mapOf("mode" to "free"))["volunteers"]
                .objects().map { it.requiredLong("id") })
            newWeb.post("/api/volunteers/preview", mapOf("volunteerIds" to listOf(volunteer)), 403)
            oldWeb.post("/api/volunteers/preview", mapOf("mode" to false), 400)

            admin.post("/api/admin/users", mapOf("id" to oldManager, "roles" to listOf("organizer")), 409)
            admin.post("/api/admin/users", mapOf("id" to oldManager, "active" to "invalid"), 400)
            assertTrue(app.domain.user(oldManager).isManager)
            val updated = admin.post("/api/admin/users", mapOf("id" to volunteer, "managerId" to newManager))
            assertEquals(newManager, updated.requiredLong("managerId"))
            assertFalse("password_hash" in updated)
            assertEquals(emptyList<Data>(), oldWeb.get("/api/volunteers").body["volunteers"].objects())
            assertEquals(listOf(volunteer), newWeb.get("/api/volunteers").body["volunteers"].objects().map { it.requiredLong("id") })
            admin.post("/api/admin/users", mapOf("id" to oldManager, "roles" to listOf("organizer")))
            oldWeb.get("/api/bootstrap", 401)
        }
    }

    @Test
    fun loginRateLimitAndPasswordChangePreserveSessionSemantics() {
        Application(config()).use { app ->
            val port = app.start()
            val first = Web(port).also { it.login() }
            val second = Web(port).also { it.login() }
            repeat(5) { Web(port).login("unknown", 401) }
            Web(port).login("unknown", 429)
            first.post("/api/change-password", mapOf("currentPassword" to "incorrect", "password" to "new-test-password"), 403)
            val change = mapOf("currentPassword" to fixturePassword, "password" to "new-test-password")
            val key = mapOf("Idempotency-Key" to "password-change")
            assertTrue(first.post("/api/change-password", change, extra = key).enabled("ok"))
            assertTrue(first.post("/api/change-password", change, extra = key).enabled("ok"))
            first.get("/api/bootstrap")
            second.get("/api/bootstrap", 401)
            Web(port).login(expected = 401)
        }
    }

    @Test
    fun caughtNestedFailureRollsBackOnlyItsWrites() {
        Database(":memory:").use { db ->
            db.transaction {
                db.execute("INSERT INTO settings VALUES ('outer','kept')")
                assertThrows(AppError::class.java) {
                    db.transaction {
                        db.execute("INSERT INTO settings VALUES ('inner','discarded')")
                        fail(409, "Test rollback")
                    }
                }
                db.execute("INSERT INTO settings VALUES ('after','kept')")
            }
            assertEquals(listOf("after", "outer"), db.all("SELECT key FROM settings WHERE value='kept' ORDER BY key").map { it.string("key") })
            assertNull(db.one("SELECT value FROM settings WHERE key='inner'"))
        }
    }

    @Test
    fun multipartDeliveryResumesAfterRestart() {
        val path = config().database
        val body = "А".repeat(3799) + "🎈" + "Б".repeat(400)
        val delivered = mutableListOf<String>()
        Database(path).use { db ->
            val domain = Domain(db)
            domain.enqueue("message", null, null, mapOf("chatId" to 601L, "text" to body), "multipart")
            val outbox = TelegramOutbox(domain, TelegramApi { _, payload ->
                if (delivered.isNotEmpty()) throw DeliveryError("Test retry")
                delivered += payload.string("text")
                mapOf("message_id" to 1)
            })
            outbox.drain()
            assertEquals(3799, delivered.single().length)
            assertEquals("failed", db.one("SELECT status FROM outbox WHERE event_key='multipart'")?.string("status"))
        }
        Database(path).use { db ->
            db.execute("UPDATE outbox SET next_attempt=0 WHERE event_key='multipart'")
            TelegramOutbox(Domain(db), TelegramApi { _, payload ->
                delivered += payload.string("text")
                mapOf("message_id" to 2)
            }).drain()
            assertEquals(2, delivered.size)
            assertEquals(body, delivered.joinToString(""))
            assertEquals("sent", db.one("SELECT status FROM outbox WHERE event_key='multipart'")?.string("status"))
        }
    }

    private fun await(predicate: () -> Boolean) {
        repeat(90) {
            if (predicate()) return
            Thread.sleep(100)
        }
        fail<Unit>("Не дождались обработки очереди")
    }

    private class TestBot : TelegramApi {
        val calls = java.util.concurrent.CopyOnWriteArrayList<Pair<String, Data>>()
        val sentMessages = java.util.concurrent.CopyOnWriteArrayList<Pair<Long, Data>>()
        private val counter = java.util.concurrent.atomic.AtomicLong()
        override fun call(method: String, payload: Data): Any? {
            calls += method to payload
            return when (method) {
                "getUpdates" -> emptyList<Data>()
                "sendMessage" -> {
                    val messageId = counter.incrementAndGet()
                    sentMessages += messageId to payload
                    mapOf("message_id" to messageId)
                }
                else -> true
            }
        }
        fun message(bot: Telegram, chat: Long, text: String, replyTo: Long? = null): Data {
            val message = mapOf("from" to mapOf("id" to chat), "chat" to mapOf("id" to chat, "type" to "private"), "text" to text) +
                if (replyTo == null) emptyMap() else mapOf("reply_to_message" to mapOf("message_id" to replyTo))
            return mapOf("update_id" to counter.incrementAndGet(), "message" to message).also(bot::handle)
        }
        fun callback(bot: Telegram, chat: Long, data: String) {
            val id = counter.incrementAndGet()
            bot.handle(mapOf("update_id" to id, "callback_query" to mapOf("id" to id.toString(), "from" to mapOf("id" to chat),
                "data" to data, "message" to mapOf("chat" to mapOf("id" to chat, "type" to "private")))))
        }
    }
}
