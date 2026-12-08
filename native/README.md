> 可选内部参考实现：活动客户端交付仅为 H5 dist 和桥接指令，各端可自行实现，无需采用下述源码。

# iOS / Android 活动接入

每个平台的接入文件都在一个目录里。iOS 将 `ios/` 的全部 Swift 文件加入同一个 App target；Android 将 `android/` 的全部顶层 Kotlin 文件加入 App 模块，并保留各自的 package 声明。无需从活动项目另外复制业务注册文件，也不需要 npm、Swift Package 或 Maven 发布。

离线网页由活动项目打包。将完整 `activity/` 目录加入 iOS App Bundle，或复制到 Android 的 `app/src/main/assets/activity/`，保留其中全部文件和层级。

## iOS 快速接入

iOS 15+，UIKit + WKWebView。`ActivityEntryPoint` 已负责创建容器、加载 `activity/index.html`、导航和关闭时释放桥接。App 只需提供真实页面工厂：

```swift
import UIKit

@MainActor
func openActivity(
    from presenter: UIViewController,
    makeAccelerator: @escaping ActivityNavigationAdapter.PageFactory,
    makeMembership: @escaping ActivityNavigationAdapter.PageFactory
) throws {
    try ActivityEntryPoint.open(
        from: presenter,
        accelerator: makeAccelerator,
        membership: makeMembership
    )
}
```

页面工厂接收 `source: String?` 并返回真实 `UIViewController`，准备期间不执行跳转；实际跳转由适配器在 H5 收到确认后执行。没有的页面省略对应参数，仅预览资源时可调用 `try ActivityEntryPoint.open(from: presenter)`。入口可传 `resourceBundle`，版本号读取 App 的 `CFBundleShortVersionString`。调用方按自己的 UI 处理抛出的错误。

## Android 快速接入

需要 AndroidX WebKit；保留现有工程兼容的版本配置。将 `android/consumer-rules.pro` 添加到 App 的 release 混淆规则，直接复制源码时它不会自动生效。下例使用现有 Android Activity 承载活动 WebView：

```kotlin
import android.app.Activity
import android.content.Intent
import com.ddjsq.activity.integration.ActivityNavigationAdapter
import com.ddjsq.activity.integration.ActivityWebViewContainer

fun mountActivity(
    owner: Activity,
    appVersion: String,
    acceleratorIntent: ((String?) -> Intent)?,
    membershipIntent: ((String?) -> Intent)?
): ActivityWebViewContainer {
    val navigation = ActivityNavigationAdapter.forActivity(
        activity = owner,
        acceleratorIntent = acceleratorIntent,
        membershipIntent = membershipIntent
    )
    val container = ActivityWebViewContainer(owner, navigation, appVersion)
    owner.setContentView(container.view)
    container.load()
    return container
}
```

保存返回的 `container`，在宿主 `onResume` / `onPause` / `onDestroy` 中对应调用 `container.onResume()` / `container.onPause()` / `container.dispose()`，这些操作均在主线程进行。Intent 工厂返回 App 内真实页面的显式 Intent；不支持的页面传 `null`。`forActivity` 默认使用 `finish()` 关闭宿主 Activity；若现有容器采用 Fragment、Compose 或其他导航方式，直接构造 `ActivityNavigationAdapter` 并绑定实际关闭回调。

## 活动方法与底层包装器

`ActivityBridge` 已注册 `getHostInfo`、`openPage`、`closeWebView`。有至少一个真实目标页面时才注册 `openPage`，支持关闭时才注册 `closeWebView`，能力列表来自实际注册结果。

已有自己的 WebView 容器时，可以直接使用 `ActivityBridge` 和 `ActivityNavigationService`：iOS 调用 `ActivityBridge(webView:entryURL:navigation:appVersion:)`，Android 调用 `ActivityBridge.install(webView, navigation, appVersion)`，然后 `load()`，销毁前 `dispose()`。通用接收器、活动定义、容器和路由适配器都已经包含在当前平台目录。

Swift / Kotlin 方法定义分别维护在 `ActivityBridge.swift` / `ActivityBridge.kt`，JS 定义位于 `src/activity-contract.ts`。修改跨端方法时一起更新；原生源码不由 TypeScript 构建生成。

## 自定义方法注册（按需）

下面是通用 `HostBridge` 接入细节。普通活动接入无需自行配置这些注册项。

The immutable registry is assembled before the WebView is created. Register new business methods in the consuming app; the transport dispatcher does not change. Each registration includes a parameter validator, result validator and synchronous preparation handler. The registry rejects duplicate/unknown methods, names longer than 64 characters, and more than 100 registrations. Capabilities are the actual registered names.

### Android

Requires AndroidX WebKit. Include `android/consumer-rules.pro` in release builds. Kotlin package: `dev.crosshost.bridge`.

```kotlin
val registry = HostBridgeRegistry.Builder()
    .register("echo", validateParams = { require(it.opt("text") is String) },
        validateResult = { require(it.opt("text") is String) }) { params, _ ->
        HostBridgeResult(JSONObject().put("text", params.getString("text")))
    }.build()
val bridge = HostBridge.install(webView, registry, TrustedAssetBundle("client"))
// Load src/main/assets/client/index.html and only resources below client/.
bridge.load()
// Before destroying the container:
bridge.dispose()
```

`TrustedAssetBundle(assetDirectory, entryFile = "index.html")` accepts only safe local asset path segments. The HTTPS asset-loader origin is fixed to `appassets.androidplatform.net`; arbitrary remote URLs are rejected. The entry document and asset directory are application configuration, not business names embedded in the transport.

### iOS

iOS 15+. Include both `HostBridge.swift` and `HostBridgeRegistry.swift` in the app target. Calls, registration, installation and disposal run on the main actor.

```swift
let builder = HostBridgeRegistry.Builder()
try builder.register("echo", validateParams: { params in
    guard params["text"] is String else {
        throw HostBridgeFailure(code: "INVALID_PARAMS", message: "Expected text")
    }
}, validateResult: { data in
    guard data["text"] is String else {
        throw HostBridgeFailure(code: "INVALID_RESPONSE", message: "Expected text")
    }
}) { params, _ in
    HostBridgeResult(data: ["text": params["text"]!])
}
let bridge = try HostBridge(webView: webView, entryURL: verifiedLocalEntry,
                            registry: builder.build())
bridge.load()
// Retain bridge until the container closes, then call bridge.dispose().
```

The entry must be an existing local HTML file. Read access is restricted to its parent directory. Only that exact document, optionally with a hash fragment, may navigate or send messages. Remote origins are not accepted. iOS validates each message's WebView, controller and main frame.

## Side effects and lifecycle

Register navigation or another mutation with `mutating = true`, prepare without side effects, and return `HostBridgeResult(data, afterReply)` (Swift label: `afterReply:`). The bridge executes the action only after JavaScript has received the success callback. A pending mutation rejects other mutations; read methods remain usable. Failed callback delivery, document changes and disposal cancel the pending action. Action failures after acceptance are handled by the host UI and do not send a second response.

Wire requests are `{protocolVersion:1, method, params, callbackId}`. The existing interfaces remain `webkit.messageHandlers.NativeBridge.postMessage(request)`, `Android.callNative(JSON.stringify(request))`, and `window.__handleNativeCallback(callbackId, response)`. Request IDs are deduplicated for the lifetime of a bridge and never evicted. After 4096 unique requests, create a new WebView and bridge. Validators map invalid input to `INVALID_PARAMS` and invalid host results to `INVALID_RESPONSE`.

Use a fresh dedicated WebView and an authenticated local bundle with restrictive CSP including `frame-src 'none'; object-src 'none'; base-uri 'none'`. Do not replace the installed navigation delegate/client. Android's legacy JavaScript interface does not expose the calling frame or origin: it therefore depends on this local-only content boundary and CSP, and is not suitable for arbitrary or untrusted HTML. It must not be installed on a general browser WebView.

`android/tests/HostBridgeRegistryCheck.kt` and `android/tests/ActivityBridgeRegistryCheck.kt` exercise the generic registry and activity definitions on the JVM using a real `org.json` implementation. They do not replace Android WebView integration testing or an Xcode build. iOS sources must be compiled and verified in the consuming Xcode project.
