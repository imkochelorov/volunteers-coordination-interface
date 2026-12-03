package coordination

internal const val NEERC_PREVIEW = "/api/admin/neerc/preview"
internal const val NEERC_IMPORT = "/api/admin/neerc/import"

private val whitespace = Regex("\\s+")
private fun nameKey(name: String): String = name.trim().replace(whitespace, " ").lowercase()

internal class NeercRoster(private val domain: Domain) {
    // Applying runs under BEGIN IMMEDIATE so the plan and all inserts share a single writer.
    fun process(contacts: List<NeercContact>, input: Data, apply: Boolean): Data {
        val managerId = input["managerId"]?.let(::id)
        if (apply && managerId == null) fail(400, "Выберите активного менеджера пула.")
        if (managerId != null) domain.members.requirePoolManager(managerId)
        val expected = if (apply && "expectedNewIds" in input) {
            val ids = input["expectedNewIds"] as? List<*> ?: fail(400, "Некорректный список строк предпросмотра.")
            ids.mapTo(mutableSetOf(), ::id)
        } else null

        val existing = mutableSetOf<Long>()
        val unmappedNames = mutableSetOf<String>()
        for (row in domain.db.all("SELECT u.name, n.external_id FROM users u LEFT JOIN neerc_volunteers n ON n.user_id=u.id")) {
            val externalId = row.longOrNull("external_id")
            if (externalId == null) unmappedNames.add(nameKey(row.string("name"))) else existing.add(externalId)
        }
        val rows = contacts.map { contact ->
            val row = mapOf("externalId" to contact.externalId, "name" to contact.name)
            when {
                !contact.eligible -> row + mapOf("status" to "skipped", "reason" to "Нет действующей регистрации на выбранный год.")
                contact.externalId in existing -> row + ("status" to "existing")
                nameKey(contact.name) in unmappedNames -> row + mapOf("status" to "skipped",
                    "reason" to "В трекере уже есть профиль с таким именем без привязки к NEERC. Требуется сверка.")
                else -> {
                    if (apply) {
                        if (expected != null && contact.externalId !in expected) {
                            fail(409, "Состав изменился. Обновите предпросмотр перед импортом.")
                        }
                        val profile = MemberProfile(contact.name, null, setOf(Role.VOLUNTEER), emptyList(), null,
                            requireNotNull(managerId), active = true)
                        val userId = domain.members.insert(profile, null)
                        domain.db.execute("INSERT INTO neerc_volunteers(external_id,user_id) VALUES(?,?)", contact.externalId, userId)
                    }
                    row + ("status" to if (apply) "added" else "new")
                }
            }
        }
        val newStatus = if (apply) "added" else "new"
        return mapOf("rows" to rows, "added" to rows.count { it["status"] == newStatus },
            "existing" to rows.count { it["status"] == "existing" }, "skipped" to rows.count { it["status"] == "skipped" })
    }
}
