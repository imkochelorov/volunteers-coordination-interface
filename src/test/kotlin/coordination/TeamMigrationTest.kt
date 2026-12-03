package coordination

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class TeamMigrationTest {
    @TempDir lateinit var temporary: Path

    private val names = listOf("Ceremonies", "Hall", "Logistics", "Press", "Registration", "TC", "Balloons", "Live")

    // Reconstruct the v1 layout, including its AUTOINCREMENT identities and a durable seed marker.
    private fun legacy(path: String, edit: Database.() -> Unit = {}) {
        Database(path).use { db ->
            db.transaction {
                db.execute("DELETE FROM work_teams")
                db.execute("ALTER TABLE work_teams DROP COLUMN sort_order")
                db.execute("UPDATE meta SET value='1' WHERE key='work_teams_seeded'")
                db.execute("DELETE FROM meta WHERE key='team_intake_seeded'")
                db.execute("DROP TABLE team_intake_claims")
                db.execute("DROP TABLE team_intake_history")
                db.execute("DROP TABLE team_intake_reviews")
                db.execute("DROP TABLE team_intake")
                for ((i, name) in listOf("TC","LIVE","HALLS","BALLONS").withIndex()) {
                    db.execute("INSERT INTO work_teams(id,name,name_key) VALUES (?,?,?)", i + 1, name, name.lowercase())
                }
                db.edit()
            }
        }
    }

    private fun Database.dashboards() = all("SELECT id,name FROM work_teams ORDER BY sort_order,id")
        .associate { it.string("name") to it.requiredLong("id") }

    @Test
    fun upgradePreservesIdsMembershipsAndCuratedLinksAndBackfillsOnlyActiveUnlinkedWork() {
        val path = temporary.resolve("v1.sqlite").toString()
        legacy(path) {
            execute("INSERT INTO users(id,name,roles) VALUES (91,'Manager','[\"manager\"]'),(92,'Person','[\"volunteer\"]')")
            execute("INSERT INTO task_groups(id,title,description,author_id,created_at) VALUES (8,'T','',91,'now')")
            val press = one("SELECT id FROM tags WHERE name='Press'")!!.requiredLong("id")
            for ((task, status) in listOf(10 to "queued", 11 to "queued", 12 to "in_progress", 13 to "done", 14 to "cancelled")) {
                execute("""INSERT INTO tasks(id,group_id,title,description,author_id,status,tag_ids,created_at,updated_at)
                    VALUES (?,8,'T','',91,?,?,'now','now')""", task, status, json(listOf(press)))
            }
            execute("INSERT INTO work_team_tasks(team_id,task_id) VALUES (3,10)")
            execute("INSERT INTO work_team_members(team_id,user_id) VALUES (4,92)")
            execute("UPDATE work_teams SET version=11 WHERE id=3")
        }
        Database(path).use { db ->
            val teams = db.dashboards()
            assertEquals(names, teams.keys.toList())
            assertEquals(mapOf("TC" to 1L, "Live" to 2L, "Hall" to 3L, "Balloons" to 4L),
                teams.filterValues { it in 1..4 })
            assertEquals(listOf(mapOf("team_id" to 3L,"task_id" to 10L)), db.all("SELECT team_id,task_id FROM work_team_tasks"))
            assertEquals(listOf(mapOf("team_id" to 4L,"user_id" to 92L)), db.all("SELECT * FROM work_team_members"))
            assertEquals(12L, db.one("SELECT version FROM work_teams WHERE id=3")!!.requiredLong("version"))
            assertEquals(listOf(11L,12L), db.all("SELECT task_id FROM team_intake ORDER BY task_id").map { it["task_id"] })
            db.execute("INSERT INTO team_intake_reviews(task_id,manager_id,decision) VALUES (11,91,'reject')")
            db.execute("DELETE FROM work_teams WHERE name='Press'")
        }
        Database(path).use { db ->
            assertFalse("Press" in db.dashboards())
            assertEquals("reject", db.one("SELECT decision FROM team_intake_reviews WHERE task_id=11")!!["decision"])
        }
    }

    @Test
    fun upgradeRespectsRenamesDeletionsNameCollisionsAndFullyCustomizedConfigurations() {
        val path = temporary.resolve("modified.sqlite").toString()
        legacy(path) {
            execute("INSERT INTO users(id,name,roles) VALUES (99,'Manager','[\"manager\"]')")
            execute("UPDATE work_teams SET name='Event HQ', name_key='event hq',version=2 WHERE id=1")
            execute("DELETE FROM work_teams WHERE id=4")
            execute("INSERT INTO work_teams(id,name,name_key,owner_id) VALUES (20,'Hall','hall',99),(21,'PRESS','press',99)")
        }
        Database(path).use { db ->
            assertEquals(mapOf("Event HQ" to 1L, "Live" to 2L, "HALLS" to 3L, "Hall" to 20L, "PRESS" to 21L),
                db.dashboards().filterValues { it in setOf(1L,2L,3L,4L,20L,21L) })
            assertEquals(setOf("Event HQ","Live","HALLS","Hall","PRESS","Ceremonies","Logistics","Registration"),
                db.dashboards().keys)
            assertEquals(99L, db.one("SELECT owner_id FROM work_teams WHERE name_key='press'")!!["owner_id"])
        }
        for (custom in listOf(false, true)) {
            val empty = temporary.resolve("removed-$custom.sqlite").toString()
            legacy(empty) {
                execute("DELETE FROM work_teams")
                if (custom) execute("INSERT INTO work_teams(id,name,name_key) VALUES (35,'Custom','custom')")
            }
            repeat(2) {
                Database(empty).use { assertEquals(if (custom) mapOf("Custom" to 35L) else emptyMap(), it.dashboards()) }
            }
        }
    }
}
