package coordination

/** Subscriptions and current read permission must both hold when a change is delivered. */
internal class TaskChanges(private val domain: Domain) {
    private val db get() = domain.db
    fun follows(user: Member, task: Task): Boolean {
        if (!user.profile.hasWebAccess && user.id != task.authorId && !domain.assigned(task.id, user.id)) return false
        return TaskWatchers(domain).watching(user.id, task.id)
    }

    fun record(taskId: Long, actor: Long, entry: Long, event: String, data: Data,
               removed: Collection<Long>, receivesCard: Collection<Long>) {
        val task = domain.rawTask(taskId)
        val recipients = TaskWatchers(domain).subscribers(task).toMutableSet()
        recipients.addAll(removed)
        recipients.remove(actor)
        recipients.removeAll(receivesCard.toSet())
        if (recipients.isEmpty()) return
        val changedBy = domain.user(actor).profile.name
        val status = telegramTaskStatuses.getValue(task.status.code)
        val detail = listOfNotNull(
            data["priority"]?.let { "Приоритет: ${task.priority.label}. Волонтёры: ${task.volunteerTarget.ifBlank { "любое число" }}" +
                if (task.needsStrongVolunteers) ". Нужны сильные волонтёры." else "." },
            data.string("reason").takeIf { it.isNotBlank() },
            (data["addedTeamNames"] as? Collection<*>)?.takeIf { it.isNotEmpty() }?.joinToString(prefix = "Добавлены команды: "),
            (data["removedTeamNames"] as? Collection<*>)?.takeIf { it.isNotEmpty() }?.joinToString(prefix = "Сняты команды: "),
        ).joinToString("\n")
        val text = listOf("${task.identifier} · ${task.title}", "$changedBy · $event", status, detail)
            .filter(String::isNotBlank).joinToString("\n")
        for (person in recipients) {
            val user = domain.user(person)
            val chat = user.chatId ?: continue
            if (!user.profile.active || chat <= 0 || chat != user.telegramId) continue
            val removal = person in removed && !follows(user, task)
            domain.enqueue("task_change", person, taskId, mapOf("chatId" to chat, "removed" to removal,
                "text" to if (removal) "${task.identifier} · Ваше назначение снято." else text),
                "task-change:$entry:$person")
        }
    }
}
