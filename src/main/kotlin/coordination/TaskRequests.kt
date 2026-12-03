package coordination

// Follow-ups from the hall checks page store this source after a blank line.
private val hallSourceLine = Regex("""Проверка Shemplo #tid[0-9]+ · зал (?s:.+)""")

internal fun hallDescriptionSource(description: String): String? {
    val boundary = description.lastIndexOf("\n\nПроверка Shemplo #tid")
    return if (boundary < 0) null else description.substring(boundary + 2).takeIf(hallSourceLine::matches)
}

internal fun teamIds(value: Any?): List<Long> {
    val selected = value as? List<*> ?: fail(400, "Передайте список команд.")
    return selected.map(::id).distinct()
}

internal data class TaskDraft(
    val title: String,
    val description: String,
    val tagIds: List<Long>,
    val hallIds: List<Long>,
    val allHalls: Boolean,
    val options: TaskOptions,
    val teamIds: List<Long>,
) {
    companion object {
        fun parse(input: Data): TaskDraft {
            val suppliedTitle = input["title"]
            val description = text(input["description"] ?: "", "Описание", 15000, required = suppliedTitle == null)
            val title = if (suppliedTitle == null) titleFrom(description) else text(suppliedTitle, "Название", 250)
            return TaskDraft(title, description, ids(input["tagIds"]), ids(input["hallIds"]),
                input.booleanOrDefault("allHalls", false), TaskOptions.parse(input), selectedTeams(input))
        }

        private fun selectedTeams(input: Data): List<Long> {
            val legacy = listOfNotNull(input["teamId"]?.let(::id))
            if ("teamIds" !in input) return legacy
            val selected = teamIds(input["teamIds"])
            if ("teamId" in input && selected != legacy) fail(400, "Параметры teamId и teamIds задают разные команды.")
            return selected
        }

        private fun titleFrom(description: String): String {
            val firstLine = description.lineSequence().first().trim()
            val length = firstLine.codePointCount(0, firstLine.length).coerceAtMost(120)
            return firstLine.substring(0, firstLine.offsetByCodePoints(0, length))
        }
    }
}

internal data class TaskOptions(
    val priority: TaskPriority?,
    val needsStrongVolunteers: Boolean?,
    val volunteerTarget: String?,
) {
    companion object {
        private val targetPattern = Regex("""([0-9]{1,4})(?:\s*[-–—]\s*([0-9]{1,4}))?""")

        fun parse(input: Data) = TaskOptions(
            priority = input["priority"]?.let(TaskPriority::fromInput),
            needsStrongVolunteers = if ("needsStrongVolunteers" in input) {
                input["needsStrongVolunteers"] as? Boolean ?: fail(400, "Укажите, нужны ли сильные волонтёры.")
            } else null,
            volunteerTarget = if ("volunteerTarget" in input) target(input["volunteerTarget"]) else null,
        )

        private fun target(value: Any?): String {
            if (value == null || value is String && value.isBlank()) return ""
            val raw = (value as? String)?.trim() ?: value.exactLongOrNull()?.toString().orEmpty()
            val match = targetPattern.matchEntire(raw) ?: fail(400, "Укажите число волонтёров или диапазон, например 2–3.")
            val min = match.groupValues[1].toInt()
            val max = match.groups[2]?.value?.toInt() ?: min
            if (min !in 1..2000 || max !in min..2000) fail(400, "Укажите от 1 до 2000 волонтёров по возрастанию.")
            return if (min == max) min.toString() else "$min–$max"
        }
    }
}

internal enum class TaskScope(val code: String) {
    WATCHING("watching"), ALL("all"), HALL("hall"), HOME("home"), CREATED("created"), ASSIGNED("assigned"), MINE("mine"),
}
internal enum class AssignmentFilter(val code: String) {
    ANY(""), FREE("free"), ASSIGNED("assigned"), WAITING("waiting"),
}

internal data class TaskFilter(
    val scope: TaskScope,
    val hallId: Long?,
    val explicitHall: Boolean,
    val tagId: Long?,
    val explicitTag: Boolean,
    val search: String,
    val status: String,
    val assignment: AssignmentFilter,
    val blockedOnly: Boolean,
    val questionsOnly: Boolean,
    val teamId: Long?,
    val currentShift: Boolean,
) {
    companion object {
        fun parse(query: Data) = TaskFilter(
            TaskScope.entries.firstOrNull { it.code == query.string("scope") } ?: TaskScope.ALL,
            query.longOrNull("hallId"),
            query.string("scope") == "hall" || query.string("hallId").isNotEmpty(),
            query.longOrNull("tagId"),
            query.string("tagId").isNotEmpty(),
            query.string("q").trim().lowercase(),
            query.string("status"),
            AssignmentFilter.entries.firstOrNull { it.code == query.string("assignment") } ?: AssignmentFilter.ANY,
            query.enabled("blocked") || query.string("blocked") == "true",
            query.enabled("openQuestions") || query.string("openQuestions") == "true",
            query["teamId"]?.let(::id),
            when (query.string("shift")) {
                "" -> false
                "current" -> true
                else -> fail(400, "Неизвестный режим смены.")
            },
        )
    }
}
