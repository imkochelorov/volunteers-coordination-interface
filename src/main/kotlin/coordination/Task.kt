package coordination

enum class TaskStatus(val code: String) {
    QUEUED("queued"),
    IN_PROGRESS("in_progress"),
    DONE("done"),
    CANCELLED("cancelled");

    val isTerminal: Boolean
        get() = this == DONE || this == CANCELLED

    companion object {
        fun fromInput(value: Any?): TaskStatus = entries.firstOrNull { it.code == value }
            ?: fail(400, "Выберите существующий статус задачи.")

        fun fromCode(code: String): TaskStatus =
            entries.firstOrNull { it.code == code } ?: error("Unknown task status: $code")
    }
}

enum class TaskPriority(val code: String, val label: String) {
    LOW("low", "Низкий"),
    NORMAL("normal", "Обычный"),
    HIGH("high", "Высокий");

    companion object {
        fun fromInput(value: Any?): TaskPriority = entries.firstOrNull { it.code == value }
            ?: fail(400, "Выберите приоритет задачи.")
    }
}

data class Task(
    val id: Long,
    val identifier: String,
    val groupId: Long,
    val title: String,
    val description: String,
    val textVersion: Long,
    val authorId: Long,
    val hallId: Long?,
    val tagIds: List<Long>,
    val status: TaskStatus,
    val priority: TaskPriority,
    val needsStrongVolunteers: Boolean,
    val volunteerTarget: String,
    val claimedBy: Long?,
    val assignedBy: Long?,
    val generation: Long,
    val createdAt: String,
    val updatedAt: String,
) {
    fun isUnassigned(hasAssignments: Boolean): Boolean =
        !status.isTerminal && claimedBy == null && assignedBy == null && !hasAssignments

    companion object {
        fun fromRow(row: Data) = Task(
            id = row.requiredLong("id"),
            identifier = taskIdentifier(row.requiredLong("id"), row["identifier_prefix"] as? String),
            groupId = row.requiredLong("group_id"),
            title = row.string("title"),
            description = row.string("description"),
            textVersion = row.requiredLong("text_version"),
            authorId = row.requiredLong("author_id"),
            hallId = row.longOrNull("hall_id"),
            tagIds = row.jsonList("tag_ids").map {
                it.exactLongOrNull() ?: error("Invalid task tag identifier")
            },
            status = TaskStatus.fromCode(row.string("status")),
            priority = TaskPriority.entries.first { it.code == row.string("priority") },
            needsStrongVolunteers = row.enabled("needs_strong_volunteers"),
            volunteerTarget = row.string("volunteer_target"),
            claimedBy = row.longOrNull("claimed_by"),
            assignedBy = row.longOrNull("assigned_by"),
            generation = row.requiredLong("generation"),
            createdAt = row.string("created_at"),
            updatedAt = row.string("updated_at"),
        )
    }
}

data class Assignment(val volunteerId: Long, val acceptedAt: String?)

data class TaskSummary(
    val task: Task,
    val assignments: List<Assignment>,
    val blocked: Boolean,
    val openQuestions: Int,
    val awaitingReply: Boolean,
    val awaitingConfirmation: Boolean,
    val teamIds: List<Long>,
    val publicationTitle: String,
) {
    val awaitingAcceptance: Boolean
        get() = task.status == TaskStatus.QUEUED && assignments.isNotEmpty()

    fun toResponse(): Data = mapOf(
        "id" to task.id,
        "identifier" to task.identifier,
        "groupId" to task.groupId,
        "publicationTitle" to publicationTitle,
        "title" to task.title,
        "description" to task.description,
        "authorId" to task.authorId,
        "hallId" to task.hallId,
        "tagIds" to task.tagIds,
        "teamIds" to teamIds,
        "status" to task.status.code,
        "priority" to task.priority.code,
        "needsStrongVolunteers" to task.needsStrongVolunteers,
        "volunteerTarget" to task.volunteerTarget,
        "claimedBy" to task.claimedBy,
        "assignedBy" to task.assignedBy,
        "generation" to task.generation,
        "createdAt" to task.createdAt,
        "updatedAt" to task.updatedAt,
        "assignments" to assignments,
        "blocked" to blocked,
        "openQuestions" to openQuestions,
        "awaitingAcceptance" to awaitingAcceptance,
        "awaitingReply" to awaitingReply,
        "awaitingConfirmation" to awaitingConfirmation,
    )
}
