package coordination

private data class InitialTeam(
    val name: String,
    val tagCondition: String,
    val legacyId: Long? = null,
    val legacyName: String? = null,
    val includeHall: Boolean = false,
)

private val initialTeams = listOf(
    InitialTeam("Ceremonies", "kind='direction' AND lower(trim(name)) IN ('ceremony','ceremonies')"),
    InitialTeam("Hall", "kind='hall'", 3, "HALLS", includeHall = true),
    InitialTeam("Logistics", "kind='direction' AND lower(trim(name))='logistics'"),
    InitialTeam("Press", "kind='direction' AND lower(trim(name))='press'"),
    InitialTeam("Registration", "kind='direction' AND lower(trim(name))='registration'"),
    InitialTeam("TC", "kind='direction' AND lower(trim(name)) IN ('tc','tc assistant')", 1, "TC"),
    InitialTeam("Balloons", "kind='direction' AND lower(trim(name)) IN ('baloons','ballons','balloons')", 4, "BALLONS"),
    InitialTeam("Live", "kind='direction' AND lower(trim(name))='live'", 2, "LIVE"),
)

// Runs inside database initialization's write transaction.
internal fun Database.migrateTeams() {
    val version = one("SELECT value FROM meta WHERE key='work_teams_seeded'")?.string("value")
    if (version == "2") return
    if (one("SELECT 1 FROM pragma_table_info('work_teams') WHERE name='sort_order'") == null) {
        execute("ALTER TABLE work_teams ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 100")
    }
    val legacy = version == "1"
    // The original migration inserted ids 1..4 into an empty AUTOINCREMENT table.
    // Deleted, renamed and owner-created dashboards must keep their identity.
    val originals = if (legacy) all("SELECT id,name FROM work_teams WHERE owner_id IS NULL AND id BETWEEN 1 AND 4")
        .associate { it.requiredLong("id") to it.string("name") } else emptyMap()
    val hasOriginal = initialTeams.any { it.legacyId != null && originals[it.legacyId] == it.legacyName }
    for ((order, seed) in initialTeams.withIndex()) {
        val key = seed.name.lowercase()
        if (legacy && seed.legacyId != null) {
            if (originals[seed.legacyId] != seed.legacyName) continue
            execute("UPDATE work_teams SET sort_order=? WHERE id=?", order, seed.legacyId)
            if (seed.name != seed.legacyName) execute("""UPDATE work_teams SET name=?,name_key=?,version=version+1
                WHERE id=? AND NOT EXISTS (SELECT 1 FROM work_teams WHERE name_key=? AND id!=?)""",
                seed.name, key, seed.legacyId, key, seed.legacyId)
            continue
        }
        if (legacy && !hasOriginal) continue
        if (one("SELECT 1 FROM work_teams WHERE name_key=?", key) != null) continue
        val team = insert("INSERT INTO work_teams(name,name_key,sort_order) VALUES (?,?,?)", seed.name, key, order)
        // A v1 team was already explicitly curated. Only pre-team databases inherit tag memberships.
        if (legacy) continue
        val tags = "EXISTS (SELECT 1 FROM json_each(tag_ids) j JOIN tags ON tags.id=j.value WHERE ${seed.tagCondition})"
        val taskHall = if (seed.includeHall) " OR hall_id IS NOT NULL" else ""
        val memberHall = if (seed.includeHall) " OR home_hall_id IS NOT NULL" else ""
        execute("INSERT INTO work_team_tasks(team_id,task_id) SELECT ?,id FROM tasks WHERE $tags$taskHall", team)
        execute("""INSERT INTO work_team_members(team_id,user_id) SELECT ?,id FROM users
            WHERE EXISTS (SELECT 1 FROM json_each(roles) WHERE value='volunteer') AND ($tags$memberHall)""", team)
    }
    execute("INSERT OR REPLACE INTO meta(key,value) VALUES ('work_teams_seeded','2')")
}
