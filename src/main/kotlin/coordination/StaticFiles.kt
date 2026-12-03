package coordination

import com.sun.net.httpserver.HttpExchange
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.security.MessageDigest
import java.util.HexFormat

internal object StaticFiles {
    private val files = mapOf("/index.html" to "text/html",
        "/app.js" to "text/javascript",
        "/ui.js" to "text/javascript",
        "/login-screen.js" to "text/javascript",
        "/style.css" to "text/css",
        "/assets/lidia-perovskaya.jpg" to "image/jpeg",
        "/assets/neerc-balloon.png" to "image/png",
        "/assets/nerc-contest.jpg" to "image/jpeg",
        "/assets/nerc-team.jpg" to "image/jpeg",
        "/assets/nerc-logo.svg" to "image/svg+xml",
        "/assets/manrope.ttf" to "font/ttf",
        "/assets/OFL-Manrope.txt" to "text/plain",
        "/assets/LUCIDE-LICENSE.txt" to "text/plain",
    )

    private val editable = setOf("/index.html", "/app.js", "/ui.js", "/login-screen.js", "/style.css")

    private class Asset(val bytes: ByteArray, val contentType: String) {
        val etag = "\"${HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes))}\""
    }

    // Classpath resources are immutable for the lifetime of a distribution.
    private val assets by lazy {
        files.mapValues { (path, type) ->
            val bytes = checkNotNull(javaClass.getResourceAsStream("/public$path")).use { it.readAllBytes() }
            Asset(bytes, if (type.startsWith("text/")) "$type; charset=utf-8" else type)
        }
    }

    private fun localAsset(directory: Path, key: String, contentType: String): Asset? {
        if (key !in editable) return null
        val file = directory.resolve(key.substring(1))
        if (!Files.isRegularFile(file, NOFOLLOW_LINKS)) return null
        return try {
            Files.newInputStream(file, NOFOLLOW_LINKS).use { Asset(it.readAllBytes(), contentType) }
        } catch (_: NoSuchFileException) {
            null // An editor can remove a file between the metadata check and open.
        }
    }

    fun serve(exchange: HttpExchange, path: String, uiDirectory: Path?) {
        val key = if (path == "/") "/index.html" else path
        val bundled = assets[key] ?: fail(404, "Страница не найдена.")
        val asset = uiDirectory?.let { localAsset(it, key, bundled.contentType) } ?: bundled
        exchange.responseHeaders.set("Content-Type", asset.contentType)
        exchange.responseHeaders.set("Cache-Control", "no-cache")
        exchange.responseHeaders.set("ETag", asset.etag)
        val matches = exchange.requestHeaders["If-None-Match"].orEmpty().any { header ->
            header.split(',').any { tag -> tag.trim().let { it == "*" || it.removePrefix("W/") == asset.etag } }
        }
        if (matches) exchange.sendResponseHeaders(304, -1) else {
            exchange.sendResponseHeaders(200, asset.bytes.size.toLong())
            exchange.responseBody.write(asset.bytes)
        }
    }
}
