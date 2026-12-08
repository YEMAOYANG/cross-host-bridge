package dev.crosshost.bridge

import org.json.JSONObject

/** Plain JVM check; run with the real org.json implementation, not Android's stub jar. */
fun main() {
    var handlerCalls = 0
    var actionCalls = 0
    val builder = HostBridgeRegistry.Builder().register(
        "test.echo", validateParams = { require(it.opt("text") is String) },
        validateResult = { require(it.opt("text") is String) }
    ) { params, context ->
        handlerCalls++
        check(context.capabilities == listOf("test.echo", "test.change"))
        HostBridgeResult(JSONObject().put("text", params.getString("text")))
    }.register("test.change", mutating = true, validateParams = {}, validateResult = {}) { _, _ ->
        handlerCalls++
        HostBridgeResult(JSONObject().put("accepted", true)) { actionCalls++ }
    }
    val registry = builder.build()
    fun failure(code: String, block: () -> Unit) {
        try { block(); error("Expected $code") }
        catch (error: HostBridgeFailure) { check(error.code == code) { error.code } }
    }
    failure("UNSUPPORTED_METHOD") { registry.prepare("test.missing", JSONObject(), false) }
    failure("INVALID_PARAMS") { registry.prepare("test.echo", JSONObject(), false) }
    failure("NAVIGATION_IN_PROGRESS") { registry.prepare("test.change", JSONObject(), true) }
    check(handlerCalls == 0 && actionCalls == 0)
    check(registry.prepare("test.echo", JSONObject().put("text", "ok"), true).data.getString("text") == "ok")
    val change = registry.prepare("test.change", JSONObject(), false)
    check(handlerCalls == 2 && actionCalls == 0)
    change.afterReply!!.invoke()
    check(actionCalls == 1)
    var duplicateRejected = false
    try { builder.register("test.echo", validateParams = {}, validateResult = {}) { _, _ -> HostBridgeResult(JSONObject()) } }
    catch (_: IllegalArgumentException) { duplicateRejected = true }
    check(duplicateRejected)
    builder.register("test.later", validateParams = {}, validateResult = {}) { _, _ -> HostBridgeResult(JSONObject()) }
    check("test.later" !in registry.capabilities)
    failure("UNSUPPORTED_METHOD") { registry.prepare("test.later", JSONObject(), false) }
    val invalidResult = HostBridgeRegistry.Builder().register("test.bad", validateParams = {},
        validateResult = { error("Invalid native result") }) { _, _ -> HostBridgeResult(JSONObject()) }.build()
    failure("INVALID_RESPONSE") { invalidResult.prepare("test.bad", JSONObject(), false) }
    val invalidAction = HostBridgeRegistry.Builder().register("test.bad", validateParams = {}, validateResult = {}) { _, _ ->
        HostBridgeResult(JSONObject()) { actionCalls++ }
    }.build()
    failure("INVALID_RESPONSE") { invalidAction.prepare("test.bad", JSONObject(), false) }
    check(actionCalls == 1)
    for (directory in listOf("", "../client", "client/../private", "/client", "https://example.test", "client%2fprivate", "client\\private")) {
        var denied = false
        try { TrustedAssetBundle(directory) } catch (_: IllegalArgumentException) { denied = true }
        check(denied) { "Unsafe asset directory accepted: $directory" }
    }
    check(TrustedAssetBundle("desktop/release", "app.html").entryUrl ==
        "https://appassets.androidplatform.net/assets/desktop/release/app.html")
    val full = HostBridgeRegistry.Builder()
    repeat(100) { index -> full.register("method$index", validateParams = {}, validateResult = {}) { _, _ -> HostBridgeResult(JSONObject()) } }
    var limitRejected = false
    try { full.register("overflow", validateParams = {}, validateResult = {}) { _, _ -> HostBridgeResult(JSONObject()) } }
    catch (_: IllegalArgumentException) { limitRejected = true }
    check(limitRejected && full.build().capabilities.size == 100)
    var nameRejected = false
    try { HostBridgeRegistry.Builder().register("x".repeat(65), validateParams = {}, validateResult = {}) { _, _ -> HostBridgeResult(JSONObject()) } }
    catch (_: IllegalArgumentException) { nameRejected = true }
    check(nameRejected)
    println("HostBridgeRegistry checks passed: extension, unknown/duplicate rejection, validators, immutable snapshot, mutation lock, deferred actions.")
}
