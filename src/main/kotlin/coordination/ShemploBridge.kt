package coordination

import java.net.URI
import java.security.MessageDigest

/** Only the local Shemplo process owns the Telegram token and polling connection. */
class ShemploBridge private constructor(
    internal val baseUrl: URI,
    private val secret: String,
    val username: String,
) {
    internal val authorization get() = "Bearer $secret"
    internal val scope = "shemplo:${username.lowercase()}"

    internal fun authorize(header: String?) {
        if (header == null || !MessageDigest.isEqual(authorization.toByteArray(), header.toByteArray())) {
            fail(401, "Требуется ключ моста Shemplo.")
        }
    }

    companion object {
        fun configured(url: String, secret: String, username: String): ShemploBridge? {
            if (url.isEmpty() && secret.isEmpty() && username.isEmpty()) return null
            val base = runCatching { URI.create(url) }.getOrNull()
            require(base != null && base.scheme == "http" && base.host == "127.0.0.1" &&
                base.port in 1..65535 && base.userInfo == null && base.rawQuery == null &&
                base.rawFragment == null && base.path in listOf("", "/")) {
                "SHEMPLO_BRIDGE_URL должен иметь вид http://127.0.0.1:порт."
            }
            require(secret.length >= 32 && secret.all { it in '!'..'~' }) {
                "Задайте SHEMPLO_BRIDGE_SECRET длиной не менее 32 печатных ASCII-символов без пробелов."
            }
            val name = username.removePrefix("@")
            require(name.matches(Regex("[A-Za-z0-9_]{5,32}"))) { "Задайте SHEMPLO_BOT_USERNAME." }
            return ShemploBridge(base, secret, name)
        }
    }
}
