package coordination

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test

class DiscussionsTest {
    private fun Database.member(id: Long, role: String, tags: String, active: Boolean = true) =
        execute("INSERT INTO users(id,name,roles,tag_ids,active) VALUES (?,?,?,?,?)",
            id, "member ${100 - id}", json(listOf(role)), tags, if (active) 1 else 0)

    private fun Database.task() {
        execute("INSERT INTO task_groups(id,title,description,author_id,created_at) VALUES (1,'Task','',40,'now')")
        execute("""INSERT INTO tasks(id,group_id,title,description,author_id,status,created_at,updated_at)
            VALUES (1,1,'Task','',40,'queued','now','now')""")
    }

    private fun Database.question(id: Long, tags: String, volunteer: Boolean = false, forwarded: Boolean = false,
                                  blocking: Boolean = false, urgent: Boolean = false, state: String = "open") =
        execute("""INSERT INTO questions(id,task_id,asked_by,controller_id,source,forwarded,tag_ids,blocking,urgency,state,created_at,updated_at)
            VALUES (?,1,?,?,?,?,?,?,?,?,'now','now')""", id, if (volunteer) 10 else 40, if (volunteer) 50 else 40,
            if (volunteer) "volunteer" else "web", if (forwarded) 1 else 0, tags, if (blocking) 1 else 0,
            if (urgent) "urgent" else "normal", state)

    private fun List<Data>.ids() = map { it.requiredLong("id") }

    @Test
    fun queuesRespectAudienceOrderHistoryAndCurrentMembership() {
        Database(":memory:").use { db ->
            db.member(10, "volunteer", "[2]")
            db.member(15, "organizer", "[1]", active = false)
            db.member(20, "organizer", "[1]")
            db.member(30, "organizer", "[1,2,1]")
            db.member(40, "organizer", "[3]")
            db.member(50, "manager", "[]")
            db.member(60, "admin", "[]")
            db.task()
            db.question(1, "[1,2]")
            db.question(2, "[\"2.0\"]", urgent = true, state = "answered")
            db.question(3, "[]", volunteer = true)
            db.question(4, "[1]", volunteer = true, forwarded = true, blocking = true)
            db.question(5, "[ ]", blocking = true)
            db.question(6, "[1,2]", blocking = true, urgent = true, state = "closed")
            db.question(7, "[3]")
            for ((id, question) in listOf(1 to 1, 2 to 2, 3 to 1)) {
                db.execute("INSERT INTO question_messages(id,question_id,author_id,body,created_at) VALUES (?,?,40,?,'now')",
                    id, question, "message $id")
            }
            val domain = Domain(db)
            val discussions = Discussions(domain)
            val incoming = discussions.list(30, "incoming")
            assertEquals(listOf(4L, 2L, 1L), incoming.ids())
            assertEquals(listOf(20L, 30L), incoming[0]["recipientIds"])
            assertEquals(listOf(10L, 30L), incoming[1]["recipientIds"])
            assertEquals(listOf(10L, 20L, 30L), incoming[2]["recipientIds"])
            assertEquals(listOf(1L, 3L), incoming[2]["messages"].objects().ids())
            assertEquals(listOf(5L), discussions.list(30, "unaddressed").ids())
            assertEquals(listOf(6L, 5L, 2L, 7L, 1L), discussions.list(40, "outgoing").ids())
            assertEquals(listOf(4L, 3L), discussions.list(50, "volunteer").ids())
            assertEquals(listOf(4L, 3L), discussions.list(50, "outgoing").ids())
            assertEquals(listOf(50L), discussions.list(50, "volunteer").last()["recipientIds"])
            assertEquals(403, assertThrows(AppError::class.java) { discussions.list(10, "volunteer") }.status)
            assertEquals(listOf(2L, 1L), discussions.list(10, "incoming").ids())
            assertEquals(emptyList<Long>(), discussions.list(60, "incoming").ids())
            assertEquals(listOf(3L, 4L, 5L), domain.task(50, 1)["questions"].objects().ids())
            assertEquals((1L..7L).toList(), domain.task(60, 1)["questions"].objects().ids())
            assertEquals(emptyList<Long>(), discussions.telegramThreads(50).ids())
            assertEquals(listOf(4L, 3L, 2L, 1L), discussions.telegramThreads(10).ids())

            db.execute("UPDATE users SET tag_ids='[3]' WHERE id=20")
            assertEquals(listOf(10L, 30L), discussions.list(30, "incoming").last()["recipientIds"])
            assertEquals(listOf(7L), discussions.list(20, "incoming").ids())
        }
    }

    @Test
    fun telegramLimitCountsOnlyVisibleThreads() {
        Database(":memory:").use { db ->
            db.member(30, "organizer", "[1]")
            db.member(40, "organizer", "[]")
            db.task()
            for (id in 1L..60L) db.question(id, "[1]")
            for (id in 61L..120L) db.question(id, "[\"2\"]")
            val discussions = Discussions(Domain(db))
            assertEquals((60L downTo 11L).toList(), discussions.telegramThreads(30).ids())
            assertEquals((120L downTo 71L).toList(), discussions.telegramThreads(40).ids())
        }
    }
}
