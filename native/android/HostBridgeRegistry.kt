package dev.crosshost.bridge

import org.json.JSONObject

/** Only user-facing messages belong here; never expose internal exception details. */
class HostBridgeFailure(val code: String, override val message: String) : Exception(message)

/** Prepare data synchronously. Defer all side effects to afterReply. */
data class HostBridgeResult(val data: JSONObject, val afterReply: (() -> Unit)? = null)

data class HostBridgeCallContext(val capabilities: List<String>)

/** Immutable per-WebView registry. Unknown and duplicate methods are rejected. */
class HostBridgeRegistry private constructor(private val methods: Map<String, Method>) {
    internal data class Method(
        val mutating: Boolean,
        val validateParams: (JSONObject) -> Unit,
        val validateResult: (JSONObject) -> Unit,
        val handler: (JSONObject, HostBridgeCallContext) -> HostBridgeResult
    )

    val capabilities: List<String> get() = methods.keys.toList()

    internal fun prepare(name: String, params: JSONObject, mutationPending: Boolean): HostBridgeResult {
        val method = methods[name]
            ?: throw HostBridgeFailure("UNSUPPORTED_METHOD", "当前客户端暂不支持此功能")
        try {
            method.validateParams(params)
        } catch (failure: HostBridgeFailure) {
            throw HostBridgeFailure("INVALID_PARAMS", failure.message)
        } catch (_: Exception) {
            throw HostBridgeFailure("INVALID_PARAMS", "桥接参数不符合方法定义")
        }
        if (method.mutating && mutationPending) {
            throw HostBridgeFailure("NAVIGATION_IN_PROGRESS", "客户端正在处理操作，请稍后再试")
        }
        val result = method.handler(params, HostBridgeCallContext(capabilities))
        if (result.afterReply != null && !method.mutating) {
            throw HostBridgeFailure("INVALID_RESPONSE", "客户端返回的数据无效")
        }
        try {
            method.validateResult(result.data)
        } catch (failure: HostBridgeFailure) {
            throw HostBridgeFailure("INVALID_RESPONSE", failure.message)
        } catch (_: Exception) {
            throw HostBridgeFailure("INVALID_RESPONSE", "客户端返回的数据无效")
        }
        return result
    }

    class Builder {
        private val methods = linkedMapOf<String, Method>()

        fun register(
            name: String,
            mutating: Boolean = false,
            validateParams: (JSONObject) -> Unit,
            validateResult: (JSONObject) -> Unit,
            handler: (JSONObject, HostBridgeCallContext) -> HostBridgeResult
        ): Builder = apply {
            require(Regex("^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$").matches(name)) { "Invalid method name" }
            require(name !in methods) { "Duplicate bridge method: $name" }
            require(methods.size < 100) { "Too many bridge methods" }
            methods[name] = Method(mutating, validateParams, validateResult, handler)
        }

        fun build(): HostBridgeRegistry = HostBridgeRegistry(methods.toMap())
    }
}
