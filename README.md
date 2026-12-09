# cross-host-bridge

简体中文 | [English](./README.en.md)

**零运行时依赖、端到端 Schema 强类型校验**的跨平台 JavaScript / WebView 通信桥接 SDK。

原生一等支持 **iOS (`WKWebView`)** 与 **Android (`WebView`)**，开箱兼容 **Electron**、**Flutter (`flutter_inappwebview`)**、**React Native (`react-native-webview`)**、**Windows WebView2**，并提供自定义传输适配器以接入 **HarmonyOS ArkWeb**、**Tauri**、**CEF**、**iframe** 等任意宿主容器。

---

## 核心特性

- **零运行时依赖 & 双模块输出**：同时输出原生 ESM（`import`，支持 `sideEffects: false` Tree-shaking）与 CommonJS（`require`），内置完整 `.d.ts` 类型声明，包体积轻量。
- **移动端优先（iOS & Android 开箱即用）**：
  - 随包提供生产级 Swift 原生宿主实现（[`native/ios`](./native/ios)，支持 **Swift Package Manager** 或源码直拷）与 Kotlin 原生宿主实现（[`native/android`](./native/android)，基于 AndroidX `WebViewAssetLoader` 安全本地资源边界）。
  - 同时兼容**按方法名独立注入**与**统一入口回退**（iOS `NativeBridge` / Android `callNative`），支持 Android 同步 JSON 返回与异步回调，并提供原生主动向 H5 推送事件的 `bridge.emit(...)` 双向通信闭环。
- **端到端契约与运行时校验**：
  - 一处定义 `defineContract`，自动推导客户端调用参数/返回值类型与宿主处理器签名。
  - 发送前校验并快照序列化参数（拦截原型链污染、稀疏数组、循环引用、超长载荷 32 KB 上限），收到宿主结果后再次按 Schema 校验，严防脏数据进入业务层。
- **多实例 / 微前端安全共享回调中心**：同一 `window` 下同时挂载多个桥接实例（甚至多个独立打包的微前端 Bundle）共享引用计数的全局回调与事件分发中心，互不抢占回调，最后实例 `dispose()` 时自动还原现场。
- **离线 H5 资源包自描述清单（Manifest）**：内置 `createBundleManifest` 与 `verifyBundleCompatibility`，支持离线包构建期从契约生成能力清单，宿主挂载或热更新前自动校验必选能力并安全回退。
- **新旧协议平滑兼容**：默认采用严格的 `v1` 信封协议，同时原生支持无版本号 `{ method, params, callbackId? }` 旧协议客户端与双协议服务端派发器，老客户端无需改代码即可平滑接入。

---

## 安装

```bash
npm install cross-host-bridge
# 或
pnpm add cross-host-bridge
# 或
yarn add cross-host-bridge
```

> 环境要求：Node.js >= 18（构建与服务端派发）；浏览器 / WebView 运行时支持 ES2020+（SSR 环境安全，绝不读取 `navigator.userAgent` 猜测宿主）。

---

## 快速上手

### 1. 定义共享通信契约

在共享模块或应用内集中定义方法名、入参校验与返回值校验：

```ts
// contract.ts
import { defineContract, defineMethod, schema } from 'cross-host-bridge'

export const appContract = defineContract({
  // 读取宿主设备信息
  getAppInfo: defineMethod({
    params: schema.object({}),
    result: schema.object({
      platform: schema.enum(['ios', 'android', 'electron']),
      appVersion: schema.string(64),
    }),
  }),

  // 打开端内页面或使用系统浏览器打开安全 HTTP(S) 外链
  openRoute: defineMethod({
    params: schema.union([
      schema.object({ target: schema.enum(['settings', 'profile']) }),
      schema.object({ target: schema.literal('external'), url: schema.httpUrl() }),
    ]),
    result: schema.optional(schema.json()),
  }),
})
```

### 2. Web / H5 端发起调用与监听事件

```ts
import { BridgeError, createHostBridge } from 'cross-host-bridge'
import { appContract } from './contract'

const bridge = createHostBridge(appContract, {
  timeoutMs: 10000,      // 单次请求超时时间（默认 10000ms）
  readyTimeoutMs: 600,   // 等待宿主延迟注入桥接对象的宽限时间（默认 600ms）
})

// 1) 请求-响应调用（自动解包并返回强类型 data，失败抛出 BridgeError）
try {
  const info = await bridge.call('getAppInfo', {})
  console.log(info.platform, info.appVersion)
}
catch (error) {
  if (error instanceof BridgeError) {
    console.warn('调用失败:', error.code, error.message)
  }
}

// 2) 单向通知（不生成 callbackId；移动端发出即完成，Electron/Flutter 还会检查宿主返回的错误）
await bridge.notify('openRoute', {
  target: 'external',
  url: 'https://example.com/docs',
})

// 3) 监听原生主动推送的事件（window.__NativeBridgeCallback[event](payload)）
const unsubscribe = bridge.on('networkChanged', (payload) => {
  console.log('网络状态变更:', payload)
})

// 4) 页面或组件卸载时释放（自动取消未完成请求与当前实例的全部事件订阅）
unsubscribe()
bridge.dispose()
```

### 3. Electron / Node 宿主端派发请求

preload 预加载脚本只暴露最小化的 `invoke` 通道（切勿暴露整个 `ipcRenderer`）：

```ts
// preload.ts
import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('hostBridge', {
  invoke: (request: unknown) => ipcRenderer.invoke('host-bridge', request),
})
```

主进程在校验调用方窗口、`senderFrame` 与可信页面地址后，交由 `createBridgeDispatcher` 派发：

```ts
// main.ts
import { ipcMain, shell } from 'electron'
import { BridgeError, createBridgeDispatcher } from 'cross-host-bridge/server'
import { appContract } from './contract'

const dispatch = createBridgeDispatcher(appContract, {
  getAppInfo: () => ({
    platform: 'electron',
    appVersion: '1.0.0',
  }),
  openRoute: async (params) => {
    if (params.target === 'external') {
      await shell.openExternal(params.url)
    }
    return { accepted: true }
  },
})

ipcMain.handle('host-bridge', async (event, request) => {
  // ⚠️ 派发前请务必校验 event.sender 与 event.senderFrame 是否属于可信页面
  return await dispatch(request)
})
```

---

## iOS 与 Android 原生接入

本仓库提供了开箱即用的原生安全接收器源码，完整说明、安全边界与混淆规则见 **[native/README.md](./native/README.md)**。

### iOS / macOS (`WKWebView`，iOS 15+ / macOS 12+)

- **方式一（Swift Package Manager）**：在 Xcode 中直接添加本仓库地址（产品名 `CrossHostBridge`）：
  ```swift
  .package(url: "https://github.com/YEMAOYANG/cross-host-bridge.git", from: "1.0.0")
  // 国内镜像：.package(url: "https://gitee.com/yemaoyang/cross-host-bridge.git", from: "1.0.0")
  ```
- **方式二（源码直拷）**：将 [`native/ios/HostBridge.swift`](./native/ios/HostBridge.swift) 与 [`native/ios/HostBridgeRegistry.swift`](./native/ios/HostBridgeRegistry.swift) 加入 App Target。

```swift
import WebKit
import CrossHostBridge

@MainActor
func setupBridge(webView: WKWebView, localEntryHTML: URL) throws -> HostBridge {
    let builder = HostBridgeRegistry.Builder()

    try builder.register(
        "getAppInfo",
        validateParams: { params in
            guard params.isEmpty else {
                throw HostBridgeFailure(code: "INVALID_PARAMS", message: "参数必须为空对象")
            }
        },
        validateResult: { data in
            guard data["platform"] is String, data["appVersion"] is String else {
                throw HostBridgeFailure(code: "INVALID_RESPONSE", message: "返回字段缺失")
            }
        }
    ) { _, _ in
        HostBridgeResult(data: ["platform": "ios", "appVersion": "1.0.0"])
    }

    // mutating: true 保证 afterReply 副作用在 JS 确认收到成功回调后才执行，避免页面销毁竞态
    try builder.register("openRoute", mutating: true, validateParams: { _ in }, validateResult: { _ in }) { params, _ in
        HostBridgeResult(data: ["accepted": true]) {
            // 在此安全执行原生路由跳转或关闭当前 WebView 容器
        }
    }

    let bridge = try HostBridge(webView: webView, entryURL: localEntryHTML, registry: builder.build())
    bridge.load()

    // 原生主动向 H5 推送事件：
    try? bridge.emit("networkChanged", data: ["online": true])
    return bridge
}
```

### Android (`android.webkit.WebView`，依赖 AndroidX WebKit)

1. 将 [`native/android/`](./native/android) 下的 `HostBridge.kt`、`HostBridgeRegistry.kt`、`HostWebViewClient.kt`、`TrustedAssetBundle.kt` 放入工程（包名 `dev.crosshost.bridge`）。
2. 在 Release 混淆配置中引入 [`native/android/consumer-rules.pro`](./native/android/consumer-rules.pro)。

```kotlin
import android.webkit.WebView
import dev.crosshost.bridge.*
import org.json.JSONObject

fun setupBridge(webView: WebView): HostBridge {
    val registry = HostBridgeRegistry.Builder()
        .register(
            name = "getAppInfo",
            validateParams = { require(it.length() == 0) },
            validateResult = { require(it.opt("platform") is String) }
        ) { _, _ ->
            HostBridgeResult(JSONObject().put("platform", "android").put("appVersion", "1.0.0"))
        }
        .build()

    // 自动挂载 app/src/main/assets/webapp/index.html 并拦截非授信资源请求
    val bridge = HostBridge.install(webView, registry, TrustedAssetBundle("webapp", "index.html"))
    bridge.load()

    // 原生主动向 H5 推送事件：
    bridge.emit("networkChanged", JSONObject().put("online", true))
    return bridge
}
```

> **已有自研原生接收器的 App 工程**：无需替换原生层，只需遵循下方协议表接收请求并调用 `window.__handleNativeCallback(callbackId, response)` 回传 JSON 对象或 JSON 字符串即可直接配合本 JS SDK 使用。

---

## 多平台传输矩阵与自定义适配器

SDK 仅通过检测实际注入的函数识别宿主环境，**从不依赖 User-Agent 嗅探**：

| 平台 (`detectPlatform()`) | 默认宿主注入入口 | 响应完成机制 |
| --- | --- | --- |
| **`ios`** (`WKWebView`) | `window.webkit.messageHandlers[method \| 'NativeBridge'].postMessage(req)` | `window.__handleNativeCallback(callbackId, res)` |
| **`android`** (`WebView`) | `window.Android[method \| 'callNative'](json)` | 同步返回 JSON 或 `window.__handleNativeCallback(callbackId, res)` |
| **`electron`** | `window.hostBridge.invoke(req)`（可通过 `hostGlobals` 配置多个别名） | 返回 `Promise<BridgeResponse>` |
| **`flutter`** (`InAppWebView`) | `window.flutter_inappwebview.callHandler('NativeBridge', req)` | 返回 `Promise<BridgeResponse>` |
| **`react-native`** (`WebView`) | `window.ReactNativeWebView.postMessage(json)` | `window.__handleNativeCallback(callbackId, res)` |
| **`webview2`** (Windows) | `window.chrome.webview.postMessage(req)` | `window.__handleNativeCallback(callbackId, res)` |
| **`custom`** (鸿蒙 ArkWeb / Tauri 等) | `options.transport` 自定义传输器 | 按 `promiseResult: true \| false` 自动适配 |

### 接入 HarmonyOS ArkWeb / Tauri 等自定义容器

```ts
const bridge = createHostBridge(appContract, {
  transport: {
    platform: 'custom',
    promiseResult: true, // 若宿主直接返回 Promise/结果对象设为 true；若走 __handleNativeCallback 异步回调设为 false
    send: request => (window as any).ArkWebBridge.invoke(request),
  },
})
```

---

## 历史旧协议与自定义注入名兼容

如果存量客户端已部署无版本号的 `{ method, params, callbackId? }` 协议，或使用了自定义的 `window` 注入对象名与回调前缀，无需修改客户端原生代码：

```ts
import { createHostBridge, createLegacyDispatcher } from 'cross-host-bridge'

// H5 端：发送无 protocolVersion 信封，兼容历史桌面端别名与自定义回调 ID 前缀
const bridge = createHostBridge(appContract, {
  envelope: 'unversioned',
  hostGlobals: ['hostBridge', 'legacyDesktopHost'],
  androidGlobals: ['Android', 'LegacyAndroidBridge'],
  callbackIdPrefix: 'myapp_',
})

// 宿主派发端：同时接收无版本号请求（含无 callbackId 的通知）与 v1 请求
const dispatch = createLegacyDispatcher(appContract, handlers)
```

> 若希望客户端不自动抛出业务异常而是拿回完整的 `{ success: boolean, data?, error? }` 原始响应对象，可使用 `cross-host-bridge/legacy` 中的 `createLegacyBridge(contract, options)`。

---

## 离线 H5 资源包清单与能力校验

针对将 H5 打包为离线包内置或远程热更新到 App / Electron 的场景，SDK 提供了构建期清单生成与加载前宿主能力兼容性校验工具：

```ts
import {
  createBundleManifest,
  getRegisteredCapabilities,
  verifyBundleCompatibility,
} from 'cross-host-bridge'
import { appContract } from './contract'

// 1. H5 离线包构建脚本中自动从契约生成 manifest.json：
const manifest = createBundleManifest(appContract, {
  name: 'marketing-offline-bundle',
  version: '1.2.0',
  entry: 'index.html',
  requiredMethods: ['getAppInfo'],
  optionalMethods: ['openRoute'],
  checksum: 'sha256-...',
})

// 2. 客户端/桌面端挂载热更新离线包前校验宿主能力，缺必选能力时自动降级回内置离线包：
const hostCapabilities = getRegisteredCapabilities(appContract, handlers)
const check = verifyBundleCompatibility(manifest, hostCapabilities)
if (!check.compatible) {
  console.warn('当前客户端缺少新版离线包所需的桥接方法，回退内置包:', check.missingRequired)
}
```

---

## Schema 校验 API 速查

`schema` 提供零依赖运行时校验并支持 `Infer<typeof mySchema>` 静态类型推导：

| 校验器 | 说明 |
| --- | --- |
| `schema.string(maxLength?, { minLength? })` | 字符串长度校验（默认最大 `256` 字符） |
| `schema.number({ min?, max?, integer? })` | 有限数值校验（自动拒绝 `NaN` / `Infinity`，可选范围与整数约束） |
| `schema.boolean()` | 严格布尔值 |
| `schema.literal(value)` | 字面量精确匹配（支持 `string \| number \| boolean \| null`） |
| `schema.enum(['a', 'b'] as const)` | 字符串枚举 |
| `schema.httpUrl({ maxLength?, protocols? })` | 严格外部 HTTP/HTTPS URL 校验（拒绝 `javascript:`/`file:`/`data:`、账号密码、控制字符与反斜杠）；亦可直接调用 `normalizeHttpUrl(url)` 获取规范化地址 |
| `schema.object({ ... })` | 精确对象结构（拒绝未声明的多余字段与原型链继承字段；兼容 `strictNullChecks: false` 工程） |
| `schema.array(itemSchema, maxLength?)` | 数组校验（默认最多 `100` 项，自动拒绝稀疏数组） |
| `schema.record(valueSchema, maxKeys?)` | 键值字典校验（默认最多 `100` 个键） |
| `schema.optional(inner)` / `schema.nullable(inner)` | 允许 `undefined` / 允许 `null` |
| `schema.union([schemaA, schemaB])` | 联合类型 / 可辨识分支类型 |
| `schema.refine(inner, predicate)` | 自定义业务断言精化校验 |
| `schema.json()` / `schema.unknown()` | 严格可序列化 JSON 值（拒绝循环引用、函数、Date、Symbol） / 任意未知值 |

---

## 错误码规范（`BridgeError.code`）

所有异常均为 `BridgeError` 实例（支持跨 ESM/CJS 与多 Bundle `instanceof BridgeError` 识别）：

| 错误码 | 触发场景 |
| --- | --- |
| `UNSUPPORTED_HOST` | 当前运行环境未注入任何原生桥接容器（如普通外部浏览器或 SSR 服务端） |
| `UNSUPPORTED_METHOD` | 方法未在契约中注册，或当前客户端版本尚未实现该方法 |
| `INVALID_PARAMS` | 调用参数未通过 Schema 校验、无法 JSON 序列化或总请求超过 32,768 字符上限 |
| `INVALID_REQUEST` | 宿主派发器收到格式非法、版本号错误、含未知字段或 `callbackId` 非法的请求 |
| `INVALID_RESPONSE` | 宿主返回了无法解析的响应、`callbackId` 不匹配或返回数据不符合 `result` Schema |
| `TIMEOUT` | 宿主在 `timeoutMs` 时间内未响应 |
| `BRIDGE_DISPOSED` | 请求完成前实例已被调用 `bridge.dispose()` 释放 |
| `NATIVE_ERROR` | 宿主侧处理失败或抛出异常（未显式声明为 `BridgeError` 的宿主内部异常细节会被自动掩码脱敏，防止泄露内部路径或敏感信息） |

---

## 模块导出路径

| 导入路径 | 用途 |
| --- | --- |
| `cross-host-bridge` | 完整 SDK 聚合导出 |
| `cross-host-bridge/core` | `schema`、`defineContract`、`defineMethod`、`BridgeError`、`normalizeHttpUrl`、离线包 Manifest 工具 |
| `cross-host-bridge/contract` | 纯契约定义原语（适合零运行时副作用的独立协议定义文件） |
| `cross-host-bridge/client` | `createHostBridge`（客户端） |
| `cross-host-bridge/legacy` | `createLegacyBridge`、`createLegacyDispatcher`（旧版无版本信封兼容） |
| `cross-host-bridge/server` | `createBridgeDispatcher`、`createCompatDispatcher`、`getRegisteredCapabilities`（Electron / Node 宿主派发端） |

---

## 开发与测试

```bash
# 编译 ESM + CommonJS 双产物与类型声明
npm run build

# 运行全量单元测试
npm test
```

## 开源协议

[MIT](./LICENSE) © 2026 yemaoyang
