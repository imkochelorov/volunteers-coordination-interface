package coordination

import java.io.Closeable
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

enum class TelegramMode(val code: String) {
    STANDALONE("standalone"), EXTERNAL("external");

    companion object {
        fun parse(value: String): TelegramMode = entries.firstOrNull { it.code == value }
            ?: error("TELEGRAM_MODE должен быть standalone или external.")
    }
}

class Telegram(
    domain: Domain,
    discussions: Discussions,
    config: Config,
    transport: TelegramApi?,
) : Closeable {
    private val db = domain.db
    private val mode = config.telegramMode
    private val bridge = config.shemploBridge?.takeIf { mode == TelegramMode.EXTERNAL }
    private val username = bridge?.username ?: config.telegramUsername.takeIf { mode == TelegramMode.STANDALONE }.orEmpty()
    private val api = when {
        bridge != null -> transport ?: TelegramHttp(bridge)
        mode == TelegramMode.STANDALONE && config.telegramToken.isNotEmpty() -> transport ?: TelegramHttp(config.telegramToken)
        else -> null
    }
    val configured: Boolean get() = api != null
    private val deliveryPausedReason = when {
        api != null -> null
        mode == TelegramMode.EXTERNAL -> "Для персональных назначений подключите локальный мост Shemplo."
        else -> "Настройте TELEGRAM_BOT_TOKEN и TELEGRAM_BOT_USERNAME на сервере."
    }
    private val handlers = TelegramUpdates(domain, discussions, deliveryPausedReason, username, bridge != null)
    private val outbox = api?.let { TelegramOutbox(domain, it, bridge?.scope) }
    private val workers = api?.let { Executors.newScheduledThreadPool(if (bridge == null) 2 else 1) }
    private val deliverySignals = ArrayBlockingQueue<Unit>(1)
    @Volatile private var running = false
    @Volatile private var lastPoll: String? = null
    @Volatile private var pollError: String? = null
    @Volatile private var deliveryError: String? = null
    private var initialized = false

    fun status(): Data = mapOf(
        "configured" to configured, "running" to running, "username" to username.ifEmpty { null },
        "lastPollAt" to lastPoll, "error" to (pollError ?: deliveryError),
        "mode" to mode.code, "deliveryPausedReason" to deliveryPausedReason,
    )

    fun createLink(actor: Long, target: Long): Data = handlers.createLink(actor, target)
    fun drain() { outbox?.drain() }

    fun handle(update: Data) {
        if (mode == TelegramMode.STANDALONE) handleParsed(TelegramUpdate.parse(update), persistOffset = false)
    }

    internal fun handleExternal(raw: Data): Data {
        val scope = bridge?.scope ?: fail(404, "Мост Shemplo не настроен.")
        val update = TelegramUpdate.parse(raw).fromShemplo()
        val result = db.transaction {
            val receipt = db.one("SELECT response FROM shemplo_updates WHERE scope=? AND update_id=?", scope, update.id)
            if (receipt != null) return@transaction decode(receipt.string("response")).objectOrEmpty()
            val answer = processUpdate(update, "$scope:${update.id}")
            val response = if (update.callbackId == null) mapOf("ok" to true) else answer
            db.execute("INSERT INTO shemplo_updates(scope,update_id,response) VALUES(?,?,?)", scope, update.id, json(response))
            response
        }
        wakeDelivery()
        return result
    }

    private fun processUpdate(update: TelegramUpdate, event: String): Data = try {
        val text = db.transaction { update.chatId?.let { handlers.process(update, it, event) } }
        mapOf("text" to (text ?: "Готово."), "show_alert" to false)
    } catch (error: AppError) {
        if (bridge != null) handlers.recover(update, event, error.message.orEmpty())
        else if (update.chatId != null && update.callbackId == null) {
            handlers.message("$event:error", null, error.message.orEmpty(), update.chatId)
        }
        mapOf("text" to error.message, "show_alert" to true)
    }

    private fun handleParsed(update: TelegramUpdate, persistOffset: Boolean) {
        val answer = db.transaction {
            val inserted = db.execute(
                "INSERT OR IGNORE INTO telegram_updates(update_id,created_at) VALUES(?,?)", update.id, stamp(),
            )
            val result = if (inserted == 0) mapOf("text" to "Это действие уже обработано.") else processUpdate(update, update.eventKey)
            if (persistOffset) db.execute(
                """INSERT INTO meta(key,value) VALUES('telegram_offset',?)
                    ON CONFLICT(key) DO UPDATE SET value=MAX(CAST(value AS INTEGER),CAST(excluded.value AS INTEGER))""",
                (update.id + 1).toString(),
            )
            result
        }
        wakeDelivery()
        if (api != null && update.callbackId != null) {
            try {
                api.call("answerCallbackQuery", answer + ("callback_query_id" to update.callbackId))
            } catch (_: DeliveryError) {
                // A callback acknowledgement can expire after the operation has committed.
            }
        }
    }

    private fun poll() {
        if (!running || api == null || workers == null) return
        try {
            if (!initialized) {
                api.call("deleteWebhook", mapOf("drop_pending_updates" to false))
                api.call("setMyCommands", mapOf("commands" to telegramCommands.map { (name, label) -> mapOf("command" to name, "description" to label) }))
                initialized = true
            }
            val offset = db.one("SELECT value FROM meta WHERE key='telegram_offset'")?.longOrNull("value") ?: 0
            val updates = api.call("getUpdates", mapOf("offset" to offset, "timeout" to 25,
                "allowed_updates" to listOf("message", "callback_query"))).objects()
            for (update in updates.sortedBy { it.longOrNull("update_id") ?: -1 }) {
                if (!running) return
                handleParsed(TelegramUpdate.parse(update), persistOffset = true)
            }
            lastPoll = stamp()
            pollError = null
        } catch (error: InterruptedException) {
            Thread.currentThread().interrupt()
            return
        } catch (error: Exception) {
            pollError = if (error is DeliveryError) error.message else "Ошибка обработки Telegram. Повторное подключение запланировано."
        }
        synchronized(this) {
            if (running) workers.schedule(::poll, if (pollError == null) 100 else 4000, TimeUnit.MILLISECONDS)
        }
    }

    internal fun wakeDelivery() {
        if (running) deliverySignals.offer(Unit)
    }

    private fun deliver() {
        val queue = outbox ?: return
        while (running && !Thread.currentThread().isInterrupted) {
            val more = try {
                queue.drain().also { deliveryError = null }
            } catch (_: Exception) {
                deliveryError = "Ошибка очереди доставки. Повтор запланирован."
                false
            }
            if (!more) {
                try {
                    // A signal arriving during the current batch remains pending here.
                    deliverySignals.poll(1, TimeUnit.SECONDS)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return
                }
            }
        }
    }

    @Synchronized
    fun start() {
        if (running || workers == null || workers.isShutdown) return
        running = true
        if (mode == TelegramMode.STANDALONE) workers.execute(::poll)
        workers.execute(::deliver)
    }

    override fun close() {
        if (workers == null) return
        synchronized(this) {
            running = false
            workers.shutdownNow()
        }
        workers.awaitTermination(5, TimeUnit.SECONDS)
    }
}
