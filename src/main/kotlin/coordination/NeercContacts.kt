package coordination

internal const val NEERC_TSV_LIMIT = 1024 * 1024

internal data class NeercContact(val externalId: Long, val name: String, val eligible: Boolean)

private data class ContactFields(val name: String, val registered: Boolean, val cancelled: Boolean)

private fun invalidContact(row: Int, reason: String): Nothing = fail(400, "Строка $row. $reason")

private fun registrationFlag(value: String, column: String, row: Int): Boolean =
    value.toBooleanStrictOrNull() ?: invalidContact(row, "В столбце $column ожидается true или false.")

internal fun parseNeercContacts(tsv: String): List<NeercContact> {
    if (tsv.length > NEERC_TSV_LIMIT || tsv.toByteArray(Charsets.UTF_8).size > NEERC_TSV_LIMIT) {
        fail(413, "Таблица контактов слишком велика.")
    }
    val lines = tsv.splitToSequence('\n').iterator()
    val header = lines.next().removePrefix("\uFEFF").removeSuffix("\r")
    val columns = mutableMapOf<String, Int>()
    header.splitToSequence('\t').forEachIndexed { index, key ->
        if (key.isBlank() || columns.put(key, index) != null) {
            invalidContact(1, "Пустой или повторяющийся заголовок столбца.")
        }
    }
    fun requireColumn(key: String) = columns[key] ?: invalidContact(1, "Отсутствует столбец $key.")
    val idColumn = requireColumn("id")
    val registeredColumn = requireColumn("is_registered")
    val cancelledColumn = requireColumn("cancelled")
    val ruFirst = columns["first_name_ru"]
    val ruLast = columns["last_name_ru"]
    val patronymic = columns["patronymic_ru"]
    val enFirst = columns["first_name_en"]
    val enLast = columns["last_name_en"]
    if ((ruFirst == null || ruLast == null) && (enFirst == null || enLast == null)) {
        invalidContact(1, "Нужны столбцы имени и фамилии на русском или английском языке.")
    }

    val records = linkedMapOf<Long, ContactFields>()
    var row = 1
    while (lines.hasNext()) {
        row++
        val line = lines.next().removeSuffix("\r")
        if (line.isEmpty() && !lines.hasNext()) break
        val cells = line.split('\t', limit = columns.size + 1)
        if (cells.size != columns.size) invalidContact(row, "Число полей отличается от заголовка.")

        val idText = cells[idColumn]
        // volunteers-py stores users.id in a PostgreSQL INTEGER.
        val externalId = idText.toIntOrNull()?.takeIf { it > 0 && idText == it.toString() }?.toLong()
            ?: invalidContact(row, "В столбце id ожидается положительный целочисленный ID NEERC.")
        val registered = registrationFlag(cells[registeredColumn], "is_registered", row)
        val cancelled = registrationFlag(cells[cancelledColumn], "cancelled", row)
        fun field(index: Int?) = index?.let { cells[it].trim() }.orEmpty()
        val first = field(ruFirst)
        val last = field(ruLast)
        val parts = if (first.isNotEmpty() || last.isNotEmpty()) listOf(last, first, field(patronymic))
                    else listOf(field(enFirst), field(enLast))
        val name = parts.filter(String::isNotEmpty).joinToString(" ")
        if (registered && !cancelled && (name.isEmpty() || name.length > 200)) {
            invalidContact(row, "Имя действующего участника должно содержать от 1 до 200 символов.")
        }
        val fields = ContactFields(name, registered, cancelled)
        val previous = records.putIfAbsent(externalId, fields)
        if (previous != null && previous != fields) {
            invalidContact(row, "Для одного ID NEERC указаны разные имена или статусы регистрации.")
        }
    }
    if (records.isEmpty()) invalidContact(2, "После заголовка нужна хотя бы одна строка контактов.")
    return records.map { (id, fields) -> NeercContact(id, fields.name, fields.registered && !fields.cancelled) }
}
