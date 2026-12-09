# Native Host SDKs (iOS & Android)

`cross-host-bridge` ships zero-dependency native host implementations for **iOS / macOS (`WKWebView`)** and **Android (`android.webkit.WebView`)** designed specifically for authenticated local/offline WebView bundles.

## Architecture Overview

- **Immutable Method Registry (`HostBridgeRegistry`)**: Assemble all business methods before creating the WebView. Duplicate names, invalid identifiers (> 64 chars), unknown methods, and > 100 registrations are rejected.
- **Strict Content Boundary**:
  - **iOS**: Loads a verified local file URL (`file://.../index.html`) restricting read access to its parent directory. Only the main frame of that exact document (including `#hash` changes) may navigate or send bridge messages.
  - **Android**: Serves packaged assets from `https://appassets.androidplatform.net/assets/<dir>/` via AndroidX `WebViewAssetLoader` (`TrustedAssetBundle`), disabling `file://` and `content://` access and blocking all external network requests inside the bridged WebView.
- **Deferred Side Effects (`afterReply`)**: Register navigation or container-closing methods with `mutating = true`. Validate and prepare synchronously, then return the side-effect closure in `afterReply`. The bridge executes the side effect **only after** JavaScript confirms receipt of the callback, preventing teardown races.
- **Bidirectional Events (`emit`)**: Push structured JSON events from Swift or Kotlin to `bridge.on(event, listener)` in JavaScript via `hostBridge.emit(...)`.
- **Protocol Flexibility**: Enforces strict `v1` envelopes (`{ protocolVersion: 1, method, params, callbackId? }`) by default, supports one-way notifications (`callbackId` omitted), and optionally accepts legacy unversioned `{ method, params, callbackId? }` envelopes when `allowLegacyEnvelope = true`.

---

## iOS / macOS Integration (`WKWebView`)

Requirements: **iOS 15+** or **macOS 12+**, Swift 5.9+.

### Option A: Swift Package Manager

Add this repository URL in Xcode (**File → Add Package Dependencies...**) or in `Package.swift`:

```swift
.package(url: "https://github.com/YEMAOYANG/cross-host-bridge.git", from: "1.0.0")
// China mirror: .package(url: "https://gitee.com/yemaoyang/cross-host-bridge.git", from: "1.0.0")
```

Import `CrossHostBridge` in your Swift files.

### Option B: Direct Source Copy

Copy [`ios/HostBridge.swift`](./ios/HostBridge.swift) and [`ios/HostBridgeRegistry.swift`](./ios/HostBridgeRegistry.swift) directly into your App target.

### Usage Example (Swift)

```swift
import WebKit
import CrossHostBridge // Omit this import if copying source files directly into your target

@MainActor
func attachBridge(to webView: WKWebView, entryURL: URL) throws -> HostBridge {
    let builder = HostBridgeRegistry.Builder()

    try builder.register(
        "getAppInfo",
        validateParams: { params in
            guard params.isEmpty else {
                throw HostBridgeFailure(code: "INVALID_PARAMS", message: "Expected empty params")
            }
        },
        validateResult: { data in
            guard data["platform"] is String, data["appVersion"] is String else {
                throw HostBridgeFailure(code: "INVALID_RESPONSE", message: "Invalid host info")
            }
        }
    ) { _, context in
        HostBridgeResult(data: [
            "platform": "ios",
            "appVersion": "1.0.0",
            "capabilities": context.capabilities,
        ])
    }

    try builder.register(
        "openSettings",
        mutating: true,
        validateParams: { _ in },
        validateResult: { _ in }
    ) { _, _ in
        HostBridgeResult(data: ["accepted": true]) {
            // Executed after JS receives { success: true, data: { accepted: true } }
        }
    }

    let bridge = try HostBridge(
        webView: webView,
        entryURL: entryURL,
        registry: builder.build(),
        handlerName: "NativeBridge",
        allowLegacyEnvelope: false
    )
    bridge.load()

    // Push a native event to JS listeners (`bridge.on('networkChanged', ...)`):
    try? bridge.emit("networkChanged", data: ["online": true])

    // Retain `bridge` for the lifetime of the WebView; call `bridge.dispose()` before closing.
    return bridge
}
```

---

## Android Integration (`WebView`)

Requirements: **AndroidX WebKit** (`androidx.webkit:webkit`).

1. Copy [`android/HostBridge.kt`](./android/HostBridge.kt), [`android/HostBridgeRegistry.kt`](./android/HostBridgeRegistry.kt), [`android/HostWebViewClient.kt`](./android/HostWebViewClient.kt), and [`android/TrustedAssetBundle.kt`](./android/TrustedAssetBundle.kt) into your module (package `dev.crosshost.bridge`).
2. Add [`android/consumer-rules.pro`](./android/consumer-rules.pro) to your release ProGuard / R8 configuration so `@JavascriptInterface` methods are preserved.
3. Place your offline H5 bundle inside `app/src/main/assets/<bundleDir>/` (for example `app/src/main/assets/webapp/index.html`).

### Usage Example (Kotlin)

```kotlin
import android.webkit.WebView
import dev.crosshost.bridge.HostBridge
import dev.crosshost.bridge.HostBridgeRegistry
import dev.crosshost.bridge.HostBridgeResult
import dev.crosshost.bridge.TrustedAssetBundle
import org.json.JSONArray
import org.json.JSONObject

fun attachBridge(webView: WebView): HostBridge {
    val registry = HostBridgeRegistry.Builder()
        .register(
            name = "getAppInfo",
            validateParams = { require(it.length() == 0) },
            validateResult = { require(it.opt("platform") is String) }
        ) { _, context ->
            HostBridgeResult(
                JSONObject()
                    .put("platform", "android")
                    .put("appVersion", "1.0.0")
                    .put("capabilities", JSONArray(context.capabilities))
            )
        }
        .register(
            name = "closeContainer",
            mutating = true,
            validateParams = { require(it.length() == 0) },
            validateResult = {}
        ) { _, _ ->
            HostBridgeResult(JSONObject().put("accepted", true)) {
                // Executed on UI thread after JS callback delivery
            }
        }
        .build()

    val bridge = HostBridge.install(
        webView = webView,
        registry = registry,
        configuration = TrustedAssetBundle("webapp", "index.html"),
        javascriptInterfaceName = "Android",
        allowLegacyEnvelope = false
    )
    bridge.load()

    // Push a native event to JS listeners (`bridge.on('networkChanged', ...)`):
    bridge.emit("networkChanged", JSONObject().put("online", true))

    // Call bridge.dispose() in Activity/Fragment onDestroy before webView.destroy().
    return bridge
}
```

---

## Security Guidelines

1. **Dedicated WebView**: Always pass a fresh, dedicated WebView instance. Never attach `HostBridge` to a general-purpose browser WebView that loads untrusted remote URLs.
2. **Content Security Policy (CSP)**: Include a strict CSP in your offline `index.html`, such as:
   `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'none'; object-src 'none'; base-uri 'none'`
3. **Replay & Session Limits**: Request `callbackId`s are deduplicated for the lifetime of a `HostBridge` instance and never evicted. After 4,096 requests, create a fresh WebView and bridge session.
4. **Verification**: [`android/tests/HostBridgeRegistryCheck.kt`](./android/tests/HostBridgeRegistryCheck.kt) exercises registry validation, capabilities, mutation locking, deferred actions, and `TrustedAssetBundle` path traversal defenses on the JVM.
