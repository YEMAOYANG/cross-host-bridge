import Foundation

/// Only user-facing messages belong here; never expose internal exception details.
public struct HostBridgeFailure: Error {
    public let code: String
    public let message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }
}

/// Prepare data synchronously. Defer all side effects to afterReply.
public struct HostBridgeResult {
    public let data: [String: Any]
    public var afterReply: (() -> Void)?

    public init(data: [String: Any], afterReply: (() -> Void)? = nil) {
        self.data = data
        self.afterReply = afterReply
    }
}

public struct HostBridgeCallContext {
    public let capabilities: [String]

    public init(capabilities: [String]) {
        self.capabilities = capabilities
    }
}

/// Immutable per-WebView registry. Unknown and duplicate methods are rejected.
@MainActor
public final class HostBridgeRegistry {
    private struct Method {
        let mutating: Bool
        let validateParams: ([String: Any]) throws -> Void
        let validateResult: ([String: Any]) throws -> Void
        let handler: ([String: Any], HostBridgeCallContext) throws -> HostBridgeResult
    }

    private let methods: [String: Method]
    public let capabilities: [String]

    private init(methods: [String: Method], capabilities: [String]) {
        self.methods = methods
        self.capabilities = capabilities
    }

    public func prepare(_ name: String, params: [String: Any], mutationPending: Bool) throws -> HostBridgeResult {
        guard let method = methods[name] else {
            throw HostBridgeFailure(code: "UNSUPPORTED_METHOD", message: "当前客户端暂不支持此功能")
        }
        do {
            try method.validateParams(params)
        } catch let failure as HostBridgeFailure {
            throw HostBridgeFailure(code: "INVALID_PARAMS", message: failure.message)
        } catch {
            throw HostBridgeFailure(code: "INVALID_PARAMS", message: "桥接参数不符合方法定义")
        }
        if method.mutating && mutationPending {
            throw HostBridgeFailure(code: "NAVIGATION_IN_PROGRESS", message: "客户端正在处理操作，请稍后再试")
        }
        let result = try method.handler(params, HostBridgeCallContext(capabilities: capabilities))
        guard result.afterReply == nil || method.mutating else {
            throw HostBridgeFailure(code: "INVALID_RESPONSE", message: "客户端返回的数据无效")
        }
        do {
            try method.validateResult(result.data)
        } catch let failure as HostBridgeFailure {
            throw HostBridgeFailure(code: "INVALID_RESPONSE", message: failure.message)
        } catch {
            throw HostBridgeFailure(code: "INVALID_RESPONSE", message: "客户端返回的数据无效")
        }
        return result
    }

    @MainActor
    public final class Builder {
        private var methods: [String: Method] = [:]
        private var names: [String] = []

        public init() {}

        @discardableResult
        public func register(
            _ name: String,
            mutating: Bool = false,
            validateParams: @escaping ([String: Any]) throws -> Void,
            validateResult: @escaping ([String: Any]) throws -> Void,
            handler: @escaping ([String: Any], HostBridgeCallContext) throws -> HostBridgeResult
        ) throws -> Builder {
            guard name.range(of: "^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$", options: .regularExpression) != nil,
                  methods[name] == nil, methods.count < 100 else {
                throw HostBridgeFailure(code: "INVALID_CONFIGURATION", message: "桥接方法名称无效或重复")
            }
            methods[name] = Method(mutating: mutating, validateParams: validateParams,
                                   validateResult: validateResult, handler: handler)
            names.append(name)
            return self
        }

        public func build() -> HostBridgeRegistry {
            HostBridgeRegistry(methods: methods, capabilities: names)
        }
    }
}
