package com.ddjsq.activity.bridge

import android.webkit.WebView
import dev.crosshost.bridge.HostBridge
import dev.crosshost.bridge.HostBridgeFailure
import dev.crosshost.bridge.HostBridgeRegistry
import dev.crosshost.bridge.HostBridgeResult
import dev.crosshost.bridge.TrustedAssetBundle
import org.json.JSONArray
import org.json.JSONObject

enum class ActivityPage(val wireName: String) {
    ACCELERATOR("accelerator"), MEMBERSHIP("membership");

    companion object {
        fun fromWireName(value: String): ActivityPage? = entries.firstOrNull { it.wireName == value }
    }
}

/** Real host routing. Preparation must not navigate or close the WebView. */
interface ActivityNavigationService {
    val supportedPages: Set<ActivityPage>
    val canClose: Boolean
    /** Called on the main thread; throw ActivityBridgeFailure for a user-facing failure. */
    fun prepareOpenPage(page: ActivityPage, source: String?): () -> Unit
    fun prepareClose(): () -> Unit
}

typealias ActivityBridgeFailure = HostBridgeFailure

/** Compose this registration with other business registrations before building a registry. */
object ActivityBridgeMethods {
    fun register(
        builder: HostBridgeRegistry.Builder,
        navigation: ActivityNavigationService,
        appVersion: String
    ) {
        require(appVersion.isNotBlank() && appVersion.length <= 64) { "Invalid appVersion" }
        builder.register("getHostInfo", validateParams = ::validateEmpty, validateResult = ::validateHostInfo) { _, context ->
            HostBridgeResult(JSONObject().put("platform", "android").put("appVersion", appVersion)
                .put("bridgeVersion", 1).put("capabilities", JSONArray(context.capabilities)))
        }
        if (navigation.supportedPages.isNotEmpty()) {
            builder.register("openPage", mutating = true, validateParams = { parseOpenPage(it); Unit },
                validateResult = ::validateAccepted) { params, _ ->
                val (page, source) = parseOpenPage(params)
                if (page !in navigation.supportedPages) unsupported()
                HostBridgeResult(JSONObject().put("accepted", true), navigation.prepareOpenPage(page, source))
            }
        }
        if (navigation.canClose) {
            builder.register("closeWebView", mutating = true, validateParams = ::validateEmpty,
                validateResult = ::validateAccepted) { _, _ ->
                if (!navigation.canClose) unsupported()
                HostBridgeResult(JSONObject().put("accepted", true), navigation.prepareClose())
            }
        }
    }

    fun createRegistry(navigation: ActivityNavigationService, appVersion: String): HostBridgeRegistry =
        HostBridgeRegistry.Builder().also { register(it, navigation, appVersion) }.build()

    private fun parseOpenPage(params: JSONObject): Pair<ActivityPage, String?> {
        if (!setOf("page", "params").containsAll(params.keysSet())) invalidParams()
        val page = ActivityPage.fromWireName(params.opt("page") as? String ?: invalidParams()) ?: invalidParams()
        var source: String? = null
        if (params.has("params")) {
            val detail = params.opt("params") as? JSONObject ?: invalidParams()
            if (!setOf("source").containsAll(detail.keysSet())) invalidParams()
            if (detail.has("source")) {
                source = detail.opt("source") as? String ?: invalidParams()
                if (source.length > 64) invalidParams()
            }
        }
        return page to source
    }

    private fun validateEmpty(params: JSONObject) {
        if (params.length() != 0) invalidParams()
    }

    private fun validateAccepted(data: JSONObject) {
        require(data.keysSet() == setOf("accepted") && data.opt("accepted") == true)
    }

    private fun validateHostInfo(data: JSONObject) {
        require(data.keysSet() == setOf("platform", "appVersion", "bridgeVersion", "capabilities"))
        require(data.opt("platform") == "android" && data.opt("bridgeVersion") == 1)
        val version = data.opt("appVersion") as? String
        require(version != null && version.isNotBlank() && version.length <= 64)
        val capabilities = data.opt("capabilities") as? JSONArray ?: error("Invalid capabilities")
        require(capabilities.length() <= 100)
        for (index in 0 until capabilities.length()) {
            val method = capabilities.opt(index) as? String ?: error("Invalid capability")
            require(method.isNotEmpty() && method.length <= 64)
        }
    }

    private fun invalidParams(): Nothing = throw HostBridgeFailure("INVALID_PARAMS", "桥接参数不符合方法定义")
    private fun unsupported(): Nothing = throw HostBridgeFailure("UNSUPPORTED_METHOD", "当前客户端暂不支持此功能")
    private fun JSONObject.keysSet(): Set<String> = keys().asSequence().toSet()
}

/** Activity convenience wrapper. Other clients can construct HostBridge directly. */
class ActivityBridge private constructor(private val host: HostBridge) {
    companion object {
        fun install(webView: WebView, navigation: ActivityNavigationService, appVersion: String): ActivityBridge =
            ActivityBridge(HostBridge.install(webView, ActivityBridgeMethods.createRegistry(navigation, appVersion),
                TrustedAssetBundle("activity")))
    }

    fun load() = host.load()
    fun dispose() = host.dispose()
}
