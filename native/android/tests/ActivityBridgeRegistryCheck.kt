package dev.crosshost.bridge

import com.ddjsq.activity.bridge.ActivityBridgeMethods
import com.ddjsq.activity.bridge.ActivityNavigationService
import com.ddjsq.activity.bridge.ActivityPage
import org.json.JSONObject

/** Plain JVM contract check. Kept in the dispatcher package to call its internal prepare. */
fun main() {
    var actions = 0
    val navigation = object : ActivityNavigationService {
        override val supportedPages = setOf(ActivityPage.ACCELERATOR)
        override val canClose = true
        override fun prepareOpenPage(page: ActivityPage, source: String?): () -> Unit {
            check(page == ActivityPage.ACCELERATOR && source == "activity")
            return { actions++ }
        }
        override fun prepareClose(): () -> Unit = { actions++ }
    }
    val registry = ActivityBridgeMethods.createRegistry(navigation, "1.0")
    fun failure(code: String, block: () -> Unit) {
        try { block(); error("Expected $code") }
        catch (error: HostBridgeFailure) { check(error.code == code) }
    }
    check(registry.capabilities == listOf("getHostInfo", "openPage", "closeWebView"))
    val info = registry.prepare("getHostInfo", JSONObject(), false).data
    check(info.getString("platform") == "android" && info.getString("appVersion") == "1.0")
    check(info.getJSONArray("capabilities").length() == 3)
    failure("INVALID_PARAMS") { registry.prepare("getHostInfo", JSONObject().put("extra", true), false) }
    failure("INVALID_PARAMS") { registry.prepare("openPage", JSONObject().put("page", "invalid"), false) }
    failure("INVALID_PARAMS") { registry.prepare("openPage", JSONObject().put("page", "accelerator")
        .put("params", JSONObject().put("source", "x".repeat(65))), false) }
    failure("UNSUPPORTED_METHOD") { registry.prepare("openPage", JSONObject().put("page", "membership"), false) }
    val result = registry.prepare("openPage", JSONObject().put("page", "accelerator")
        .put("params", JSONObject().put("source", "activity")), false)
    check(actions == 0 && result.data.getBoolean("accepted"))
    result.afterReply!!.invoke()
    check(actions == 1)
    val minimal = ActivityBridgeMethods.createRegistry(object : ActivityNavigationService {
        override val supportedPages = emptySet<ActivityPage>()
        override val canClose = false
        override fun prepareOpenPage(page: ActivityPage, source: String?): () -> Unit = error("Unreachable")
        override fun prepareClose(): () -> Unit = error("Unreachable")
    }, "1.0")
    check(minimal.capabilities == listOf("getHostInfo"))
    failure("UNSUPPORTED_METHOD") { minimal.prepare("closeWebView", JSONObject(), false) }
    println("Activity registrations passed: three capabilities, business validation, routing preparation, deferred action, unavailable capability omission.")
}
