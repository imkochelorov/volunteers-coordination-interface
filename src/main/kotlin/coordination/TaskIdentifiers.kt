package coordination

import java.text.Normalizer
import java.util.Locale

internal fun taskIdentifier(id: Long, prefix: String?) = prefix?.let { "$it-$id" } ?: "#$id"

internal fun taskIdentifierSql(alias: String) =
    "(COALESCE($alias.identifier_prefix || '-', '#') || $alias.id)"

private val latin = Regex("""\p{IsLatin}+""")

private const val latinLetters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
private const val cyrillicLetters = "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ"

private fun nextPrefix(name: String, reserved: Set<String>): String {
    val upper = Normalizer.normalize(name, Normalizer.Form.NFKC).uppercase(Locale.ROOT)
    val letters = latin.replace(upper) { Normalizer.normalize(it.value, Normalizer.Form.NFKD) }
        .filter { it in latinLetters || it in cyrillicLetters }.ifEmpty { "TE" }
    val first = letters.first()
    val alphabet = if (first in cyrillicLetters) cyrillicLetters + latinLetters else latinLetters + cyrillicLetters
    return sequence {
        for (next in letters.drop(1).ifEmpty { first.toString() }) yield("$first$next")
        for (next in alphabet) yield("$first$next")
        for (left in alphabet) for (right in alphabet) yield("$left$right")
    }.firstOrNull { it !in reserved } ?: fail(409, "Все двухбуквенные коды команд заняты.")
}

internal fun Database.reserveTeamPrefix(team: Long, name: String) {
    val reserved = all("SELECT prefix FROM task_team_keys").mapTo(mutableSetOf()) { it.string("prefix") }
    execute("INSERT INTO task_team_keys(team_id,prefix) VALUES (?,?)", team, nextPrefix(name, reserved))
}

private fun Database.shortenTeamPrefixes() {
    val keys = all("""SELECT k.team_id,k.prefix,COALESCE(w.name,k.prefix) AS name FROM task_team_keys k
        LEFT JOIN work_teams w ON w.id=k.team_id ORDER BY k.team_id""")
    val reserved = keys.mapTo(mutableSetOf()) { it.string("prefix") }
    for (key in keys) {
        val old = key.string("prefix")
        if (old.length == 2 && old.all { it in latinLetters || it in cyrillicLetters }) continue
        val prefix = nextPrefix(key.string("name"), reserved)
        reserved.add(prefix)
        execute("UPDATE task_team_keys SET prefix=? WHERE team_id=?", prefix, key.requiredLong("team_id"))
        execute("UPDATE tasks SET legacy_identifier_prefix=?,identifier_prefix=? WHERE identifier_prefix=?", old, prefix, old)
    }
    execute("""INSERT OR IGNORE INTO outbox(event_key,kind,user_id,task_id,created_at)
        SELECT 'short-prefix:' || t.id || ':' || c.user_id,'task',c.user_id,t.id,strftime('%Y-%m-%dT%H:%M:%fZ','now')
        FROM telegram_task_cards c JOIN tasks t ON t.id=c.task_id WHERE t.legacy_identifier_prefix IS NOT NULL""")
}

internal fun Database.migrateTaskIdentifiers() {
    val first = one("SELECT 1 FROM pragma_table_info('tasks') WHERE name='identifier_prefix'") == null
    if (first) execute("ALTER TABLE tasks ADD COLUMN identifier_prefix TEXT")
    if (one("SELECT 1 FROM pragma_table_info('tasks') WHERE name='legacy_identifier_prefix'") == null) {
        execute("ALTER TABLE tasks ADD COLUMN legacy_identifier_prefix TEXT")
        shortenTeamPrefixes()
    }
    for (team in all("""SELECT id,name FROM work_teams WHERE id NOT IN
        (SELECT team_id FROM task_team_keys) ORDER BY id""")) reserveTeamPrefix(team.requiredLong("id"), team.string("name"))
    if (first) execute("""UPDATE tasks SET identifier_prefix=(SELECT k.prefix FROM work_team_tasks w
        JOIN task_team_keys k ON k.team_id=w.team_id WHERE w.task_id=tasks.id ORDER BY w.team_id LIMIT 1)
        WHERE id IN (SELECT task_id FROM work_team_tasks)""")
    // Include outstanding assignments as a card can still be in flight when the first team is set.
    execute("""CREATE TRIGGER IF NOT EXISTS refresh_task_prefix AFTER UPDATE OF identifier_prefix ON tasks
        WHEN OLD.identifier_prefix IS NULL AND NEW.identifier_prefix IS NOT NULL
        BEGIN INSERT OR IGNORE INTO outbox(event_key,kind,user_id,task_id,created_at)
        SELECT 'prefix:' || NEW.id || ':' || user_id, 'task',user_id,NEW.id,strftime('%Y-%m-%dT%H:%M:%fZ','now')
        FROM (SELECT user_id FROM telegram_task_cards WHERE task_id=NEW.id
              UNION SELECT volunteer_id FROM assignments WHERE task_id=NEW.id); END""")
    execute("""CREATE TRIGGER IF NOT EXISTS set_task_prefix AFTER INSERT ON work_team_tasks
        BEGIN UPDATE tasks SET identifier_prefix=(SELECT prefix FROM task_team_keys WHERE team_id=NEW.team_id)
        WHERE id=NEW.task_id AND identifier_prefix IS NULL; END""")
}
