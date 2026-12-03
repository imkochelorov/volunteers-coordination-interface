package coordination

import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.nio.file.Path

class StaticFilesTest {
    @TempDir lateinit var temporary: Path

    @Test
    fun localUiRereadsEditedFilesAndRevalidatesContentOnOneRunningServer() {
        val directory = Files.createDirectory(temporary.resolve("ui"))
        val css = Files.writeString(directory.resolve("style.css"), "body { color: red; }")
        Files.writeString(directory.resolve("index.html"), "<title>Local fixture</title>")
        Files.writeString(directory.resolve("draft.txt"), "A local draft")
        Files.createDirectory(directory.resolve("assets"))
        Files.writeString(directory.resolve("assets/nerc-logo.svg"), "Local placeholder")
        Files.createSymbolicLink(directory.resolve("ui.js"), directory.resolve("draft.txt"))
        Application(Config(port = 0, database = ":memory:", password = "fixture-password", uiDirectory = directory)).use { app ->
            val base = "http://127.0.0.1:${app.start()}"
            val client = HttpClient.newHttpClient()
            fun fetch(path: String, etag: String? = null): HttpResponse<String> {
                val request = HttpRequest.newBuilder(URI.create(base + path))
                etag?.let { request.header("If-None-Match", it) }
                return client.send(request.build(), HttpResponse.BodyHandlers.ofString())
            }
            val first = fetch("/style.css")
            val oldTag = first.headers().firstValue("ETag").orElseThrow()
            assertEquals("body { color: red; }", first.body())
            assertEquals("no-cache", first.headers().firstValue("Cache-Control").orElseThrow())
            assertEquals(304, fetch("/style.css", oldTag).statusCode())
            Files.writeString(css, "body { color: tan; }")
            val changed = fetch("/style.css", oldTag)
            assertEquals(200, changed.statusCode())
            assertEquals("body { color: tan; }", changed.body())
            val currentTag = changed.headers().firstValue("ETag").orElseThrow()
            assertNotEquals(oldTag, currentTag)
            assertEquals(304, fetch("/style.css", currentTag).statusCode())
            assertEquals("<title>Local fixture</title>", fetch("/").body())
            assertEquals(fetch("/").body(), fetch("/index.html").body())
            assertTrue(fetch("/").headers().firstValue("Content-Security-Policy").orElseThrow().contains("script-src 'self'"))
            fun bundled(path: String) = javaClass.getResource("/public$path")!!.readText()
            for (path in listOf("/app.js", "/ui.js", "/assets/nerc-logo.svg")) {
                assertEquals(bundled(path), fetch(path).body())
            }
            Files.delete(css)
            assertEquals(bundled("/style.css"), fetch("/style.css", currentTag).body())
            assertEquals(404, fetch("/draft.txt").statusCode())
            assertEquals(404, fetch("/assets/../draft.txt").statusCode())
        }
    }

    @Test
    fun localUiRequiresALoopbackListener() {
        val config = Config(host = "0.0.0.0", port = 0, database = ":memory:", password = "fixture-password", uiDirectory = temporary)
        assertThrows(IllegalArgumentException::class.java) { Application(config).close() }
    }
}
