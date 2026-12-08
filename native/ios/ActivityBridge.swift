import CoreFoundation
import Foundation
import WebKit

enum ActivityPage: String, Hashable {
    case accelerator
    case membership
}

/// Real host routing. Preparation must not navigate or close the WebView.
@MainActor
protocol ActivityNavigationService: AnyObject {
    var supportedPages: Set<ActivityPage> { get }
    var canClose: Bool { get }
    func prepareOpenPage(_ page: ActivityPage, source: String?) throws -> () -> Void
    func prepareClose() throws -> () -> Void
}

typealias ActivityBridgeFailure = HostBridgeFailure

/// Compose this registration with other business registrations before building a registry.
@MainActor
enum ActivityBridgeMethods {
    static func register(_ builder: HostBridgeRegistry.Builder, navigation: ActivityNavigationService,
                         appVersion: String) throws {
        guard !appVersion.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              appVersion.utf16.count <= 64 else {
            throw HostBridgeFailure(code: "INVALID_CONFIGURATION", message: "客户端版本无效")
        }
        try builder.register("getHostInfo", validateParams: validateEmpty, validateResult: validateHostInfo) { _, context in
            HostBridgeResult(data: ["platform": "ios", "appVersion": appVersion, "bridgeVersion": 1,
                                    "capabilities": context.capabilities])
        }
        if !navigation.supportedPages.isEmpty {
            try builder.register("openPage", mutating: true, validateParams: { _ = try parseOpenPage($0) },
                                 validateResult: validateAccepted) { params, _ in
                let (page, source) = try parseOpenPage(params)
                guard navigation.supportedPages.contains(page) else { throw unsupported() }
                return HostBridgeResult(data: ["accepted": true],
                                        afterReply: try navigation.prepareOpenPage(page, source: source))
            }
        }
        if navigation.canClose {
            try builder.register("closeWebView", mutating: true, validateParams: validateEmpty,
                                 validateResult: validateAccepted) { _, _ in
                guard navigation.canClose else { throw unsupported() }
                return HostBridgeResult(data: ["accepted": true], afterReply: try navigation.prepareClose())
            }
        }
    }

    static func createRegistry(navigation: ActivityNavigationService, appVersion: String) throws -> HostBridgeRegistry {
        let builder = HostBridgeRegistry.Builder()
        try register(builder, navigation: navigation, appVersion: appVersion)
        return builder.build()
    }

    private static func parseOpenPage(_ params: [String: Any]) throws -> (ActivityPage, String?) {
        guard Set(params.keys).isSubset(of: ["page", "params"]),
              let value = params["page"] as? String, let page = ActivityPage(rawValue: value) else {
            throw invalidParams()
        }
        var source: String?
        if let raw = params["params"] {
            guard let detail = raw as? [String: Any], Set(detail.keys).isSubset(of: ["source"]) else {
                throw invalidParams()
            }
            if let value = detail["source"] {
                guard let text = value as? String, text.utf16.count <= 64 else { throw invalidParams() }
                source = text
            }
        }
        return (page, source)
    }

    private static func validateEmpty(_ params: [String: Any]) throws {
        guard params.isEmpty else { throw invalidParams() }
    }

    private static func validateAccepted(_ data: [String: Any]) throws {
        guard Set(data.keys) == ["accepted"], let value = data["accepted"] as? NSNumber,
              CFGetTypeID(value) == CFBooleanGetTypeID(), value.boolValue else { throw invalidParams() }
    }

    private static func validateHostInfo(_ data: [String: Any]) throws {
        guard Set(data.keys) == ["platform", "appVersion", "bridgeVersion", "capabilities"],
              data["platform"] as? String == "ios", let version = data["appVersion"] as? String,
              !version.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, version.utf16.count <= 64,
              let bridgeVersion = data["bridgeVersion"] as? NSNumber,
              CFGetTypeID(bridgeVersion) != CFBooleanGetTypeID(), bridgeVersion.doubleValue == 1,
              let capabilities = data["capabilities"] as? [String], capabilities.count <= 100,
              capabilities.allSatisfy({ !$0.isEmpty && $0.utf16.count <= 64 }) else { throw invalidParams() }
    }

    private static func invalidParams() -> HostBridgeFailure {
        HostBridgeFailure(code: "INVALID_PARAMS", message: "桥接参数不符合方法定义")
    }

    private static func unsupported() -> HostBridgeFailure {
        HostBridgeFailure(code: "UNSUPPORTED_METHOD", message: "当前客户端暂不支持此功能")
    }
}

/// Activity convenience wrapper. Other clients can construct HostBridge directly.
@MainActor
final class ActivityBridge {
    private let host: HostBridge

    init(webView: WKWebView, entryURL: URL, navigation: ActivityNavigationService, appVersion: String) throws {
        host = try HostBridge(webView: webView, entryURL: entryURL,
                              registry: ActivityBridgeMethods.createRegistry(navigation: navigation, appVersion: appVersion))
    }

    func load() { host.load() }
    func dispose() { host.dispose() }
}
