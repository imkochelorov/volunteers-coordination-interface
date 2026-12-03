package coordination

import java.io.Closeable
import java.nio.file.Files
import java.nio.file.Path
import java.sql.Connection
import java.sql.PreparedStatement
import java.sql.ResultSet
import java.sql.DriverManager

class Database(path: String) : Closeable {
    private val connection: Connection = open(path)
    private var transactionDepth = 0

    init {
        try {
            val schema = checkNotNull(javaClass.getResource("/schema.sql")).readText()
            schema.split(';').map(String::trim).filter(String::isNotEmpty).forEach(::statement)
            initializeData()
        } catch (error: Throwable) {
            runCatching { connection.close() }.onFailure(error::addSuppressed)
            throw error
        }
    }

    private fun open(path: String): Connection {
        if (path != ":memory:") Files.createDirectories(Path.of(path).toAbsolutePath().parent)
        return DriverManager.getConnection("jdbc:sqlite:$path")
    }

    private fun initializeData() {
        transaction {
            if (one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='telegram_messages'") != null) {
                execute("""INSERT INTO telegram_task_cards(id,task_id,user_id,generation,message_id,scope)
                    SELECT id,task_id,user_id,generation,message_id,'standalone' FROM telegram_messages""")
                execute("DROP TABLE telegram_messages")
            }
            if (one("SELECT 1 FROM pragma_table_info('tags') WHERE name='color'") == null) {
                execute("ALTER TABLE tags ADD COLUMN color TEXT NOT NULL DEFAULT ''")
            }
            if (one("SELECT 1 FROM pragma_table_info('tasks') WHERE name='priority'") == null) {
                execute("ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal'")
            }
            if (one("SELECT 1 FROM pragma_table_info('tasks') WHERE name='needs_strong_volunteers'") == null) {
                execute("ALTER TABLE tasks ADD COLUMN needs_strong_volunteers INTEGER NOT NULL DEFAULT 0")
            }
            if (one("SELECT 1 FROM pragma_table_info('tasks') WHERE name='volunteer_target'") == null) {
                execute("ALTER TABLE tasks ADD COLUMN volunteer_target TEXT NOT NULL DEFAULT ''")
            }
            if (one("SELECT 1 FROM pragma_table_info('tasks') WHERE name='text_version'") == null) {
                execute("ALTER TABLE tasks ADD COLUMN text_version INTEGER NOT NULL DEFAULT 1")
            }
            if (one("SELECT 1 FROM pragma_table_info('questions') WHERE name='resolution_version'") == null) {
                execute("ALTER TABLE questions ADD COLUMN resolution_version INTEGER NOT NULL DEFAULT 1")
            }
            if (one("SELECT id FROM tags LIMIT 1") == null) {
                val names = listOf("TC", "TC Assistant", "Press", "Ceremony", "Registration", "Baloons", "Live",
                    "Hall 1", "Hall 2", "Hall 3", "Hall 4", "Hall 5", "Space")
                for (name in names) execute("INSERT INTO tags(name,kind) VALUES (?,?)",
                    name, if (name.startsWith("Hall ")) "hall" else "direction")
            }
            execute("INSERT OR IGNORE INTO settings(key,value) VALUES ('crossHall','false')")
            // Earlier task links have no recorded contributor. Preserve each as explicit curation.
            if (one("SELECT 1 FROM pragma_table_info('work_team_tasks') WHERE name='curated'") == null)
                statement("ALTER TABLE work_team_tasks ADD COLUMN curated INTEGER NOT NULL DEFAULT 1 CHECK(curated IN (0,1))")
            if (one("SELECT 1 FROM pragma_table_info('work_team_tasks') WHERE name='closed_generation'") == null)
                statement("ALTER TABLE work_team_tasks ADD COLUMN closed_generation INTEGER")
            if (one("SELECT 1 FROM pragma_table_info('team_intake') WHERE name='round'") == null)
                statement("ALTER TABLE team_intake ADD COLUMN round INTEGER NOT NULL DEFAULT 1")
            if (one("SELECT 1 FROM pragma_table_info('team_intake_reviews') WHERE name='version'") == null)
                statement("ALTER TABLE team_intake_reviews ADD COLUMN version INTEGER NOT NULL DEFAULT 1")
            if (one("SELECT 1 FROM pragma_table_info('notifications') WHERE name='read_at'") == null) {
                statement("ALTER TABLE notifications ADD COLUMN read_at TEXT")
                execute("UPDATE notifications SET read_at=created_at")
            }
            if (one("SELECT 1 FROM pragma_table_info('notifications') WHERE name='task_id'") == null) {
                statement("ALTER TABLE notifications ADD COLUMN task_id INTEGER REFERENCES tasks(id)")
            }
            statement("""CREATE TRIGGER IF NOT EXISTS watch_created_task AFTER INSERT ON tasks
                BEGIN INSERT OR IGNORE INTO task_watchers VALUES(NEW.id, NEW.author_id); END""")
            statement("""CREATE TRIGGER IF NOT EXISTS watch_assigned_task AFTER INSERT ON assignments
                BEGIN INSERT OR IGNORE INTO task_watchers VALUES(NEW.task_id, NEW.volunteer_id); END""")
            statement("""CREATE TRIGGER IF NOT EXISTS watch_claimed_task AFTER UPDATE OF claimed_by ON tasks
                WHEN NEW.claimed_by IS NOT NULL AND NEW.claimed_by IS NOT OLD.claimed_by
                BEGIN INSERT OR IGNORE INTO task_watchers VALUES(NEW.id, NEW.claimed_by); END""")
            if (execute("INSERT OR IGNORE INTO meta(key,value) VALUES ('task_watchers_seeded','1')") != 0) {
                execute("""INSERT OR IGNORE INTO task_watchers(task_id,user_id)
                    SELECT id,author_id FROM tasks UNION ALL SELECT id,claimed_by FROM tasks WHERE claimed_by IS NOT NULL
                    UNION ALL SELECT task_id,volunteer_id FROM assignments""")
            }
            migrateTeams()
            migrateTaskIdentifiers()
            if (execute("INSERT OR IGNORE INTO meta(key,value) VALUES ('team_intake_seeded','1')") != 0) {
                execute("""INSERT OR IGNORE INTO team_intake(task_id) SELECT id FROM tasks t
                    WHERE status IN ('queued','in_progress') AND NOT EXISTS
                    (SELECT 1 FROM work_team_tasks w WHERE w.task_id=t.id)""")
            }
        }
    }

    @Synchronized
    fun <T> access(block: () -> T): T = block()

    /**
     * The single connection is shared by HTTP and the bot. Nested writes use savepoints
     * so a handled failure cannot commit partial changes from the failed operation.
     */
    @Synchronized
    fun <T> transaction(block: () -> T): T {
        val outermost = transactionDepth == 0
        val savepoint = "nested_$transactionDepth"
        statement(if (outermost) "BEGIN IMMEDIATE" else "SAVEPOINT $savepoint")
        transactionDepth++
        try {
            val result = block()
            statement(if (outermost) "COMMIT" else "RELEASE SAVEPOINT $savepoint")
            return result
        } catch (failure: Throwable) {
            runCatching {
                if (outermost) statement("ROLLBACK") else {
                    statement("ROLLBACK TO SAVEPOINT $savepoint")
                    statement("RELEASE SAVEPOINT $savepoint")
                }
            }.onFailure(failure::addSuppressed)
            throw failure
        } finally {
            transactionDepth--
        }
    }

    private fun statement(sql: String) {
        connection.createStatement().use { it.execute(sql) }
    }

    private inline fun <T> prepared(sql: String, args: Array<out Any?>, block: (PreparedStatement) -> T): T =
        connection.prepareStatement(sql).use { stmt ->
            args.forEachIndexed { index, value -> stmt.setObject(index + 1, value) }
            block(stmt)
        }

    private fun ResultSet.labels(): List<String> = metaData.let { meta ->
        (1..meta.columnCount).map(meta::getColumnLabel)
    }

    private fun ResultSet.row(labels: List<String>): Data = buildMap(labels.size) {
        labels.forEachIndexed { index, label ->
            val value = getObject(index + 1)
            put(label, if (value is Int) value.toLong() else value)
        }
    }

    @Synchronized
    internal fun <T> readRows(sql: String, args: Array<out Any?> = emptyArray(), consume: (ResultSet) -> T): T =
        prepared(sql, args) { stmt -> stmt.executeQuery().use(consume) }

    fun all(sql: String, vararg args: Any?): List<Data> = readRows(sql, args) { rows ->
        val labels = rows.labels()
        buildList { while (rows.next()) add(rows.row(labels)) }
    }

    fun one(sql: String, vararg args: Any?): Data? = readRows(sql, args) { rows ->
        if (rows.next()) rows.row(rows.labels()) else null
    }

    @Synchronized
    fun execute(sql: String, vararg args: Any?): Int = prepared(sql, args) { it.executeUpdate() }

    @Synchronized
    fun insert(sql: String, vararg args: Any?): Long {
        execute(sql, *args)
        return checkNotNull(one("SELECT last_insert_rowid() AS id")).requiredLong("id")
    }

    override fun close() = access { connection.close() }
}
