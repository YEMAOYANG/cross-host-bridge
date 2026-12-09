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

/** One instance per WebView. Install/load/emit/dispose must run on the main thread. */
class HostBridge private constructor(
    private val webView: WebView,
    private val registry: HostBridgeRegistry,
    private val configuration: TrustedAssetBundle,
    private val javascriptInterfaceName: String,
    private val allowLegacyEnvelope: Boolean
) {
    @Volatile private var disposed = false
    @Volatile private var documentGeneration = 0L
    @Volatile private var documentActive = false
    private var navigationPending = false
    // Never evict IDs: eviction would allow an old ID to repeat a native side effect.
    // A new bridge/WebView is required after this lifetime limit is reached.
    private val handledIds = HashSet<String>()
    private var requestCount = 0

    companion object {
        private const val MAX_REQUEST_LENGTH = 32768 // JavaScript UTF-16 code units.
        private const val MAX_REQUESTS = 4096
        private val ID_PATTERN = Regex("^[a-zA-Z0-9_-]{1,160}$")
        private val EVENT_PATTERN = Regex("^[a-zA-Z0-9_.:-]{1,160}$")
        private val JS_IDENTIFIER = Regex("^[a-zA-Z_\$][a-zA-Z0-9_\$]{0,63}$")
        private val V1_CALL_KEYS = setOf("protocolVersion", "method", "params", "callbackId")
        private val V1_NOTIFY_KEYS = setOf("protocolVersion", "method", "params")
        private val LEGACY_CALL_KEYS = setOf("method", "params", "callbackId")
        private val LEGACY_NOTIFY_KEYS = setOf("method", "params")

        /** Requires AndroidX WebKit and a dedicated WebView containing only the trusted bundle. */
        @JvmOverloads
        fun install(
            webView: WebView,
            registry: HostBridgeRegistry,
            configuration: TrustedAssetBundle,
            javascriptInterfaceName: String = "Android",
            allowLegacyEnvelope: Boolean = false
        ): HostBridge {
            requireMainThread()
            require(JS_IDENTIFIER.matches(javascriptInterfaceName)) { "Invalid JavaScript interface name" }
            require(webView.url == null && webView.originalUrl == null) { "Use a fresh dedicated WebView" }
            val bridge = HostBridge(webView, registry, configuration, javascriptInterfaceName, allowLegacyEnvelope)
            webView.settings.apply {
                javaScriptEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                javaScriptCanOpenWindowsAutomatically = false
                setSupportMultipleWindows(false)
            }
            webView.webViewClient = HostWebViewClient(webView.context, bridge, configuration)
            webView.addJavascriptInterface(bridge, javascriptInterfaceName)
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

    /**
     * Pushes a structured JSON event to `window.__NativeBridgeCallback[event](data)`.
     * Safe no-op if the trusted document is not currently active.
     */
    @JvmOverloads
    fun emit(event: String, data: Any? = JSONObject()) {
        requireMainThread()
        require(EVENT_PATTERN.matches(event)) { "Invalid native event name: $event" }
        if (!isCurrentDocument(documentGeneration)) return
        val normalized = when (data) {
            null -> JSONObject.NULL
            is JSONObject, is JSONArray, is String, is Boolean -> data
            is Number -> {
                require(data.toDouble().isFinite()) { "Event payload number must be finite" }
                data
            }
            else -> throw IllegalArgumentException("Event payload must be a JSONObject, JSONArray, String, Number, Boolean, or null")
        }
        val args = JSONArray().put(event).put(normalized).toString()
        val literal = JSONObject.quote(args).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
        val script = "(function(){try{var a=JSON.parse($literal);" +
            "var t=window.__NativeBridgeCallback;if(!t||typeof t[a[0]]!=='function')return false;" +
            "t[a[0]](a[1]);return true;}catch(e){return false;}})();"
        try {
            webView.evaluateJavascript(script, null)
        } catch (_: Exception) {
            // Host event push is best-effort while WebView is tearing down.
        }
    }

    /** Call before destroying the WebView. Any queued request or pending action is cancelled. */
    fun dispose() {
        requireMainThread()
        if (disposed) return
        disposed = true
        invalidateDocument()
        handledIds.clear()
        requestCount = 0
        webView.removeJavascriptInterface(javascriptInterfaceName)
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
        val hasCallbackId = request.has("callbackId")
        val id = if (hasCallbackId) {
            val raw = request.opt("callbackId") as? String ?: return
            if (!ID_PATTERN.matches(raw)) return
            raw
        } else null
        webView.post {
            if (!isCurrentDocument(generation)) return@post
            if (id != null) {
                // Ignore duplicates, including duplicates arriving before the first callback completes.
                if (id in handledIds) return@post
                if (requestCount >= MAX_REQUESTS) {
                    replyError(id, "SESSION_LIMIT", "页面请求过多，请重新打开页面", generation)
                    return@post
                }
                handledIds.add(id)
            } else if (requestCount >= MAX_REQUESTS) {
                return@post
            }
            requestCount += 1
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

    private fun dispatch(request: JSONObject, id: String?, generation: Long) {
        try {
            val keys = request.keysSet()
            val hasVersion = request.has("protocolVersion")
            val validEnvelope = if (hasVersion) {
                val version = request.opt("protocolVersion")
                val expectedKeys = if (id != null) V1_CALL_KEYS else V1_NOTIFY_KEYS
                keys == expectedKeys && version is Number && version.toDouble() == 1.0
            } else {
                val expectedKeys = if (id != null) LEGACY_CALL_KEYS else LEGACY_NOTIFY_KEYS
                allowLegacyEnvelope && keys == expectedKeys
            }
            val method = request.opt("method") as? String
            val params = request.opt("params") as? JSONObject
            if (!validEnvelope || method == null || params == null) {
                throw HostBridgeFailure("INVALID_REQUEST", "桥接请求格式无效")
            }
            val result = registry.prepare(method, params, navigationPending)
            if (!isCurrentDocument(generation)) return
            if (id == null) {
                if (result.afterReply != null) {
                    try { result.afterReply.invoke() } catch (_: Exception) { /* Host owns action error UI. */ }
                }
                return
            }
            if (result.afterReply != null) navigationPending = true
            reply(id, JSONObject().put("success", true).put("data", result.data), generation, result.afterReply)
        } catch (error: HostBridgeFailure) {
            if (id != null) replyError(id, error.code, error.message, generation)
        } catch (_: Exception) {
            if (id != null) replyError(id, "NATIVE_ERROR", "客户端暂时无法完成此操作", generation)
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
