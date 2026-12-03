package coordination

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import java.sql.DriverManager

class HallChecksTest {
    @TempDir lateinit var dir: Path

    @Test
    fun configurationRequiresAnExplicitSourceAndChat() {
        val external = TelegramMode.EXTERNAL
        assertNull(HallCheckSource.configured("", "", "", external))
        assertThrows(IllegalArgumentException::class.java) { HallCheckSource.configured("bot", "", "", external) }
        assertThrows(IllegalArgumentException::class.java) { HallCheckSource.configured("", "-8", "", external) }
        assertThrows(IllegalArgumentException::class.java) { HallCheckSource.configured("bot", "-8", "-1", external) }
        assertThrows(IllegalArgumentException::class.java) { HallCheckSource.configured("bot", "-8", "1", TelegramMode.STANDALONE) }
        assertEquals(0, HallCheckSource.configured("bot", "-8", "", external)!!.threadId)
    }

    @Test
    fun snapshotUsesOnlySourceTopicAndAddressedHallsAndSurvivesLegacyPartialWrites() {
        val path = dir.resolve("bot #1.sqlite")
        val source = HallCheckSource(path, -8, 7)
        assertEquals(503, assertThrows(AppError::class.java) { source.list() }.status)
        assertFalse(Files.exists(path))
        DriverManager.getConnection("jdbc:sqlite:" + path.toUri().toASCIIString()).use { db ->
            db.createStatement().use { sql ->
                sql.execute("CREATE TABLE task (id INTEGER PRIMARY KEY,task TEXT,state TEXT,groups TEXT,type TEXT,chat_id INTEGER,message_thread_id INTEGER)")
                sql.execute("CREATE TABLE task_status_change (id INTEGER PRIMARY KEY, task_id INTEGER, subscription_group TEXT,content TEXT,chat_id INTEGER)")
                sql.execute("""INSERT INTO task VALUES (1,'Установка','ENABLED','A,B,C,D,E,F','check',-8,7),
                    (2,'Другой чат','ENABLED','B','check',-6,7), (3,'Другая тема','ENABLED','A','check',-8,0),
                    (4,'Другой тип','ENABLED','A','task',-8,7), (5,'Без залов','FINALIZED','','check',-8,7)""")
                sql.execute("""INSERT INTO task_status_change VALUES (1,1,'A','❌ Fail',1),(2,1,'A','✅ OK',1),
                    (3,1,'B','💃 Wait',2),(4,1,'C','👀 Заметили задание',NULL),(5,1,'D','❌ Fail',4),
                    (6,1,'E','👀 Заметили задание',5),(7,1,'F',NULL,NULL),(8,1,'G','✅ OK',7),(9,1,'A',NULL,NULL)""")
                val checks = source.list()["checks"].objects()
                assertEquals(listOf(5L, 1L), checks.map { it.requiredLong("id") })
                assertTrue(checks.first()["halls"].objects().isEmpty())
                val halls = checks.last()["halls"].objects()
                assertEquals(listOf("A","B","C","D","E","F"), halls.map { it.string("name") })
                assertEquals(listOf("ready","wait","noticed","fail","comment","pending"), halls.map { it.string("status") })
                assertNull(halls.last()["answer"])
                sql.execute("INSERT INTO task_status_change VALUES (10,1,'D','Заменили кабель',4)")
                assertEquals("comment", source.list()["checks"].objects().last()["halls"].objects()[3]["status"])
            }
        }
    }
}
