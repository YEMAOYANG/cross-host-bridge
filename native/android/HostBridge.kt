package dev.crosshost.bridge

import android.os.Looper
import android.util.JsonReader
import android.util.JsonToken
import android.webkit.JavascriptInterface
import android.webkit.WebSettings
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.io.StringReader

/** One instance per WebView. Install/load/dispose must run on the main thread. */
class HostBridge private constructor(
    private val webView: WebView,
    private val registry: HostBridgeRegistry,
    private val configuration: TrustedAssetBundle
) {
    @Volatile private var disposed = false
    @Volatile private var documentGeneration = 0L
    @Volatile private var documentActive = false
    private var navigationPending = false
    // Never evict IDs: eviction would allow an old ID to repeat a native side effect.
    // A new bridge/WebView is required after this lifetime limit is reached.
    private val handledIds = HashSet<String>()

    companion object {
        private const val MAX_REQUEST_LENGTH = 32768 // JavaScript UTF-16 code units.
        private const val MAX_REQUESTS = 4096
        private val ID_PATTERN = Regex("^[a-zA-Z0-9_-]{1,160}$")
        private val ENVELOPE_KEYS = setOf("protocolVersion", "method", "params", "callbackId")

        /** Requires AndroidX WebKit and a dedicated WebView containing only the trusted bundle. */
        fun install(
            webView: WebView,
            registry: HostBridgeRegistry,
            configuration: TrustedAssetBundle
        ): HostBridge {
            requireMainThread()
            require(webView.url == null && webView.originalUrl == null) { "Use a fresh dedicated WebView" }
            val bridge = HostBridge(webView, registry, configuration)
            webView.settings.apply {
                javaScriptEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
            }
            webView.webViewClient = HostWebViewClient(webView.context, bridge, configuration)
            webView.addJavascriptInterface(bridge, "Android")
            return bridge
        }

        private fun requireMainThread() {
            check(Looper.myLooper() == Looper.getMainLooper()) { "Must run on the main thread" }
        }
    }

    /** Call after installation; assets must exist in the configured packaged directory. */
    fun load() {
        requireMainThread()
        check(!disposed) { "Bridge has been disposed" }
        invalidateDocument()
        webView.loadUrl(configuration.entryUrl)
    }

    /** Call before destroying the WebView. Any queued request or pending action is cancelled. */
    fun dispose() {
        requireMainThread()
        if (disposed) return
        disposed = true
        invalidateDocument()
        handledIds.clear()
        webView.removeJavascriptInterface("Android")
        webView.stopLoading()
    }

    internal fun documentStarted(url: String?) {
        requireMainThread()
        invalidateDocument()
        documentActive = !disposed && configuration.isTrustedDocument(url)
        if (!documentActive) webView.stopLoading()
    }

    internal fun invalidateDocument() {
        requireMainThread()
        documentActive = false
        documentGeneration += 1
        navigationPending = false
    }

    /** JS interface runs off the UI thread. Return Unit: completion uses only the callback. */
    @JavascriptInterface
    fun callNative(text: String?) {
        val generation = documentGeneration
        if (disposed || !documentActive || text == null || text.length > MAX_REQUEST_LENGTH) return
        val request = try {
            JsonReader(StringReader(text)).use { parser ->
                val value = readValue(parser, 0) as? JSONObject ?: return
                require(parser.peek() == JsonToken.END_DOCUMENT)
                value
            }
        } catch (_: Exception) { return }
        val id = request.opt("callbackId") as? String ?: return
        if (!ID_PATTERN.matches(id)) return
        webView.post {
            if (!isCurrentDocument(generation)) return@post
            // Ignore duplicates, including duplicates arriving before the first callback completes.
            if (id in handledIds) return@post
            if (handledIds.size >= MAX_REQUESTS) {
                replyError(id, "SESSION_LIMIT", "页面请求过多，请重新打开页面", generation)
                return@post
            }
            handledIds.add(id)
            dispatch(request, id, generation)
        }
    }

    // Strict JSON parsing rejects duplicate fields, trailing input and excessive nesting before
    // native dispatch; shape/type validation below then produces the correlated method error.
    private fun readValue(parser: JsonReader, depth: Int): Any {
        require(depth <= 8)
        return when (parser.peek()) {
            JsonToken.BEGIN_OBJECT -> {
                parser.beginObject()
                val result = JSONObject()
                while (parser.hasNext()) {
                    val key = parser.nextName()
                    require(!result.has(key))
                    result.put(key, readValue(parser, depth + 1))
                }
                parser.endObject()
                result
            }
            JsonToken.BEGIN_ARRAY -> {
                parser.beginArray()
                val result = JSONArray()
                while (parser.hasNext()) result.put(readValue(parser, depth + 1))
                parser.endArray()
                result
            }
            JsonToken.STRING -> parser.nextString()
            JsonToken.NUMBER -> parser.nextString().toDouble()
            JsonToken.BOOLEAN -> parser.nextBoolean()
            JsonToken.NULL -> { parser.nextNull(); JSONObject.NULL }
            else -> throw IllegalArgumentException("Invalid JSON value")
        }
    }

    private fun dispatch(request: JSONObject, id: String, generation: Long) {
        try {
            val version = request.opt("protocolVersion")
            val method = request.opt("method") as? String
            val params = request.opt("params") as? JSONObject
            if (request.keysSet() != ENVELOPE_KEYS || version !is Number ||
                version.toDouble() != 1.0 || method == null || params == null) {
                throw HostBridgeFailure("INVALID_REQUEST", "桥接请求格式无效")
            }
            val result = registry.prepare(method, params, navigationPending)
            if (!isCurrentDocument(generation)) return
            if (result.afterReply != null) navigationPending = true
            reply(id, JSONObject().put("success", true).put("data", result.data), generation, result.afterReply)
        } catch (error: HostBridgeFailure) {
            replyError(id, error.code, error.message, generation)
        } catch (_: Exception) {
            replyError(id, "NATIVE_ERROR", "客户端暂时无法完成此操作", generation)
        }
    }

    private fun isCurrentDocument(generation: Long): Boolean =
        !disposed && documentActive && documentGeneration == generation &&
            configuration.isTrustedDocument(webView.url)

    private fun replyError(id: String, code: String, message: String, generation: Long) {
        val error = JSONObject().put("code", code).put("message", message)
        reply(id, JSONObject().put("success", false).put("error", error), generation)
    }

    private fun reply(id: String, response: JSONObject, generation: Long, action: (() -> Unit)? = null) {
        if (!isCurrentDocument(generation)) return
        // Quote the complete argument array as a JSON string, then parse it in JavaScript.
        // Explicitly escape JS line separators for older JavaScript parsers too.
        val args = JSONArray().put(id).put(response).toString()
        val literal = JSONObject.quote(args).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
        val script = "(function(){try{var a=JSON.parse($literal);" +
            "if(typeof window.__handleNativeCallback!=='function')return false;" +
            "window.__handleNativeCallback(a[0],a[1]);return true;}catch(e){return false;}})();"
        try {
            webView.evaluateJavascript(script) { delivered ->
                if (!isCurrentDocument(generation)) return@evaluateJavascript
                if (action != null) {
                    navigationPending = false
                    // Missing callback, a JS exception, disposal or navigation cancels the action.
                    if (delivered == "true") {
                        // Acceptance was already sent. Never emit a second callback on host failure.
                        try { action.invoke() } catch (_: Exception) { /* Host owns action error UI. */ }
                    }
                }
            }
        } catch (_: Exception) {
            if (action != null && documentGeneration == generation) navigationPending = false
        }
    }

    private fun JSONObject.keysSet(): Set<String> = keys().asSequence().toSet()
}
