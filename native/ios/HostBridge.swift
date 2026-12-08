import CoreFoundation
import Foundation
import WebKit

/// iOS 15+. Own one instance per fresh WKWebView and retain it until dispose().
/// The bridge owns NativeBridge and navigationDelegate; do not replace either.
/// Load only an authenticated local bundle with the supplied restrictive CSP.
@MainActor
final class HostBridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    private weak var webView: WKWebView?
    private let entryURL: URL
    private var registry: HostBridgeRegistry?
    private var disposed = false
    private var documentReady = false
    private var generation: UInt64 = 0
    private var pendingID: String?
    private var pendingAction: (() -> Void)?
    // Never evict IDs: an evicted request could execute a side effect again.
    // After 4096 unique requests the host must create a fresh WebView.
    private var seenIDs = Set<String>()

    init(webView: WKWebView, entryURL: URL,
         registry: HostBridgeRegistry) throws {
        precondition(Thread.isMainThread)
        let entry = entryURL.resolvingSymlinksInPath().standardizedFileURL
        var isDirectory: ObjCBool = false
        guard entryURL.isFileURL, entryURL.host?.isEmpty != false,
              entryURL.query == nil, entryURL.fragment == nil,
              entryURL.user == nil, entryURL.password == nil, entryURL.port == nil,
              entry.pathExtension.lowercased() == "html",
              FileManager.default.fileExists(atPath: entry.path, isDirectory: &isDirectory),
              !isDirectory.boolValue else {
            throw HostBridgeFailure(code: "INVALID_CONFIGURATION", message: "本地页面入口无效")
        }
        guard webView.url == nil, !webView.isLoading, webView.navigationDelegate == nil else {
            throw HostBridgeFailure(code: "INVALID_CONFIGURATION", message: "请使用独立的新页面视图")
        }
        self.webView = webView
        self.entryURL = entry
        self.registry = registry
        super.init()
        webView.configuration.userContentController.add(WeakHostMessageHandler(self), name: "NativeBridge")
        webView.navigationDelegate = self
    }

    func load() {
        precondition(Thread.isMainThread)
        guard !disposed, let webView else { return }
        invalidateDocument()
        webView.loadFileURL(entryURL, allowingReadAccessTo: entryURL.deletingLastPathComponent())
    }

    /// Call before releasing/closing the view; idempotent and main-thread only.
    func dispose() {
        precondition(Thread.isMainThread)
        guard !disposed else { return }
        disposed = true
        invalidateDocument()
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "NativeBridge")
        if webView?.navigationDelegate === self { webView?.navigationDelegate = nil }
        webView?.stopLoading()
        webView = nil
        registry = nil
        seenIDs.removeAll()
    }

    private func trusted(_ url: URL?) -> Bool {
        guard let url, url.isFileURL, url.host?.isEmpty != false,
              url.query == nil, url.user == nil, url.password == nil, url.port == nil else { return false }
        return url.resolvingSymlinksInPath().standardizedFileURL.path == entryURL.path
    }

    private func active(_ view: WKWebView, generation expected: UInt64) -> Bool {
        !disposed && documentReady && webView === view && generation == expected && trusted(view.url)
    }

    private func invalidateDocument() {
        generation &+= 1
        documentReady = false
        pendingID = nil
        pendingAction = nil
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        precondition(Thread.isMainThread)
        guard message.name == "NativeBridge", message.frameInfo.isMainFrame,
              trusted(message.frameInfo.request.url), let view = message.webView,
              controller === view.configuration.userContentController,
              active(view, generation: generation) else { return }
        dispatch(message.body, webView: view)
    }

    private func dispatch(_ body: Any, webView: WKWebView) {
        let expected = generation
        guard let registry, let request = body as? [String: Any], let id = request["callbackId"] as? String,
              (1...160).contains(id.utf8.count), id.utf8.allSatisfy({
                  (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 95 || $0 == 45
              }), !seenIDs.contains(id) else { return }
        guard seenIDs.count < 4096 else {
            replyError(id, HostBridgeFailure(code: "SESSION_LIMIT", message: "请重新打开页面"), webView: webView)
            return
        }
        seenIDs.insert(id)
        do {
            guard Set(request.keys) == Set(["protocolVersion", "method", "params", "callbackId"]),
                  let version = request["protocolVersion"] as? NSNumber,
                  CFGetTypeID(version) != CFBooleanGetTypeID(), version.doubleValue == 1,
                  let method = request["method"] as? String,
                  let params = request["params"] as? [String: Any],
                  JSONSerialization.isValidJSONObject(request),
                  let encoded = try? JSONSerialization.data(withJSONObject: request), encoded.count <= 32768 else {
                throw HostBridgeFailure(code: "INVALID_REQUEST", message: "桥接请求格式无效")
            }
            let result = try registry.prepare(method, params: params, mutationPending: pendingID != nil)
            guard JSONSerialization.isValidJSONObject(result.data) else {
                throw HostBridgeFailure(code: "INVALID_RESPONSE", message: "客户端返回的数据无效")
            }
            guard active(webView, generation: expected) else { return }
            if let action = result.afterReply {
                pendingID = id
                pendingAction = action
            }
            reply(id, ["success": true, "data": result.data], webView: webView, runAction: result.afterReply != nil)
        } catch let failure as HostBridgeFailure {
            replyError(id, failure, webView: webView)
        } catch {
            replyError(id, HostBridgeFailure(code: "NATIVE_ERROR", message: "客户端暂时无法完成此操作"), webView: webView)
        }
    }

    private func replyError(_ id: String, _ error: HostBridgeFailure, webView: WKWebView) {
        reply(id, ["success": false, "error": ["code": error.code, "message": error.message]], webView: webView)
    }

    private func reply(_ id: String, _ response: [String: Any], webView: WKWebView, runAction: Bool = false) {
        let expected = generation
        guard active(webView, generation: expected),
              let data = try? JSONSerialization.data(withJSONObject: [id, response]),
              let json = String(data: data, encoding: .utf8) else {
            if pendingID == id { pendingID = nil; pendingAction = nil }
            return
        }
        // Serialize the entire argument array and escape JS line separators, never interpolate raw strings.
        let arguments = json.replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        let script = """
        (() => {
            const args = \(arguments);
            if (typeof window.__handleNativeCallback !== 'function') return false;
            window.__handleNativeCallback(args[0], args[1]);
            return true;
        })();
        """
        webView.evaluateJavaScript(script) { [weak self, weak webView] result, error in
            guard let self, let webView, self.active(webView, generation: expected), runAction,
                  self.pendingID == id else { return }
            let action = self.pendingAction
            self.pendingID = nil
            self.pendingAction = nil
            guard error == nil, (result as? Bool) == true else { return }
            action?()
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard !disposed, self.webView === webView, action.targetFrame?.isMainFrame == true,
              trusted(action.request.url) else { decisionHandler(.cancel); return }
        // A hash change stays in the same document; all other loads invalidate pending actions.
        let current = webView.url
        let target = action.request.url
        let hashChange = documentReady && current?.fragment != target?.fragment
            && current?.deletingFragment() == target?.deletingFragment()
        if !hashChange { invalidateDocument() }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(!disposed && self.webView === webView && response.isForMainFrame
            && trusted(response.response.url) ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        invalidateDocument()
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        documentReady = !disposed && self.webView === webView && trusted(webView.url)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        invalidateDocument()
    }
}

@MainActor
private final class WeakHostMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var bridge: HostBridge?
    init(_ bridge: HostBridge) { self.bridge = bridge }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        bridge?.userContentController(controller, didReceive: message)
    }
}

private extension URL {
    func deletingFragment() -> URL? {
        guard var components = URLComponents(url: self, resolvingAgainstBaseURL: false) else { return nil }
        components.fragment = nil
        return components.url
    }
}
