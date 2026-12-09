# cross-host-bridge

[简体中文](./README.md) | English

Zero-dependency, schema-validated JavaScript & WebView bridge SDK for **iOS (`WKWebView`)**, **Android (`WebView`)**, **Electron**, **Flutter (`flutter_inappwebview`)**, **React Native (`react-native-webview`)**, **Windows WebView2**, and custom WebView hosts (HarmonyOS ArkWeb, Tauri, CEF, iframe, etc.).

---

## Features

- **Zero Runtime Dependencies & Dual ESM/CJS**: Ships tree-shakeable ESM (`sideEffects: false`) and CommonJS builds with complete TypeScript `.d.ts` declarations.
- **Mobile First (iOS & Android)**:
  - Production-ready native host implementations in Swift ([`native/ios/`](./native/ios), Swift Package Manager & direct source copy) and Kotlin ([`native/android/`](./native/android), AndroidX `WebViewAssetLoader` `TrustedAssetBundle`).
  - Supports dedicated per-method handlers and single multiplexer fallback (`NativeBridge` / `callNative`), synchronous Android JSON returns, asynchronous `window.__handleNativeCallback`, and native-to-JS event push (`bridge.emit` / `bridge.on`).
- **End-to-End Runtime Schema Validation**: Validates and snapshots parameters before crossing the JS-to-Native boundary (blocking prototype pollution, sparse arrays, circular references, and payloads > 32 KB) and validates responses before resolving application promises.
- **Multi-Bundle Safe Callback Hub**: Multiple bridge instances (even across separately bundled micro-frontends on the same `window`) share a reference-counted callback and event hub without stealing callbacks.
- **Offline WebView Bundle Manifests**: Built-in `createBundleManifest` and `verifyBundleCompatibility` utilities for shipping self-describing offline H5 packages with host capability verification and graceful fallback.
- **Legacy Protocol Compatibility**: Supports both strict `v1` envelopes (`{ protocolVersion: 1, method, params, callbackId? }`) and unversioned legacy envelopes (`{ method, params, callbackId? }`).

---

## Installation

```bash
npm install cross-host-bridge
# or
pnpm add cross-host-bridge
```

---

## Quick Start

### 1. Define a Shared Contract

```ts
// contract.ts
import { defineContract, defineMethod, schema } from 'cross-host-bridge'

export const appContract = defineContract({
  getAppInfo: defineMethod({
    params: schema.object({}),
    result: schema.object({
      platform: schema.enum(['ios', 'android', 'electron']),
      appVersion: schema.string(64),
    }),
  }),
  openRoute: defineMethod({
    params: schema.union([
      schema.object({ target: schema.enum(['settings', 'profile']) }),
      schema.object({ target: schema.literal('external'), url: schema.httpUrl() }),
    ]),
    result: schema.optional(schema.json()),
  }),
})
```

### 2. Call from Web / H5

```ts
import { createHostBridge } from 'cross-host-bridge'
import { appContract } from './contract'

const bridge = createHostBridge(appContract)

// Correlated request/response (returns typed data, throws BridgeError on failure)
const info = await bridge.call('getAppInfo', {})
console.log(info.platform, info.appVersion)

// One-way notification (no callbackId required)
await bridge.notify('openRoute', {
  target: 'external',
  url: 'https://example.com/docs',
})

// Subscribe to native -> Web events
const unsubscribe = bridge.on('networkChanged', (payload) => {
  console.log('Network changed:', payload)
})

// Cleanup on component/page unmount
unsubscribe()
bridge.dispose()
```

### 3. Handle in Electron / Node Host

```ts
// preload.ts
import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('hostBridge', {
  invoke: (request: unknown) => ipcRenderer.invoke('host-bridge', request),
})
```

```ts
// main.ts — validate the IPC sender frame and trusted origin BEFORE calling dispatch(request)
import { shell } from 'electron'
import { createBridgeDispatcher } from 'cross-host-bridge/server'
import { appContract } from './contract'

export const dispatch = createBridgeDispatcher(appContract, {
  getAppInfo: () => ({ platform: 'electron', appVersion: '1.0.0' }),
  openRoute: async (params) => {
    if (params.target === 'external') {
      await shell.openExternal(params.url)
    }
    return { accepted: true }
  },
})
```

---

## Native iOS & Android Integration

Full native host implementations are included in [`native/ios`](./native/ios) and [`native/android`](./native/android). See **[native/README.md](./native/README.md)** for complete setup, security guidelines, ProGuard rules, and deferred side-effect (`afterReply`) lifecycle details.

- **iOS (`WKWebView`, iOS 15+ / macOS 12+)**: Add via **Swift Package Manager** (`Package.swift`, product `CrossHostBridge`) or copy `native/ios/*.swift` into your target.
- **Android (`android.webkit.WebView`, AndroidX WebKit)**: Copy `native/android/*.kt` into your module and include `native/android/consumer-rules.pro` in release builds.

---

## Supported Platforms & Custom Transports

`cross-host-bridge` detects capabilities strictly by inspecting injected functions (never by sniffing `navigator.userAgent`) and is SSR-safe:

| Platform | Default Host Entry | Completion Mechanism |
| --- | --- | --- |
| **iOS / macOS (`WKWebView`)** | `window.webkit.messageHandlers[method \| 'NativeBridge'].postMessage(req)` | `window.__handleNativeCallback(id, res)` |
| **Android (`WebView`)** | `window.Android[method \| 'callNative'](json)` | Sync JSON return or `window.__handleNativeCallback(id, res)` |
| **Electron** | `window.hostBridge.invoke(req)` (customizable via `hostGlobals`) | Returned `Promise<BridgeResponse>` |
| **Flutter (`InAppWebView`)** | `window.flutter_inappwebview.callHandler('NativeBridge', req)` | Returned `Promise<BridgeResponse>` |
| **React Native (`WebView`)** | `window.ReactNativeWebView.postMessage(json)` | `window.__handleNativeCallback(id, res)` |
| **Windows WebView2** | `window.chrome.webview.postMessage(req)` | `window.__handleNativeCallback(id, res)` |
| **Custom (HarmonyOS / Tauri / iframe)** | `options.transport` | Configurable (`promiseResult: true \| false`) |

### Custom Transport & Legacy Envelope Options

```ts
import { createHostBridge, createLegacyDispatcher } from 'cross-host-bridge'

const bridge = createHostBridge(appContract, {
  envelope: 'unversioned',
  hostGlobals: ['hostBridge', 'myLegacyDesktopBridge'],
  callbackIdPrefix: 'myapp_',
})

const dispatch = createLegacyDispatcher(appContract, handlers)
```

---

## Offline WebView Bundle Manifests

```ts
import {
  createBundleManifest,
  getRegisteredCapabilities,
  verifyBundleCompatibility,
} from 'cross-host-bridge'
import { appContract } from './contract'

// At H5 offline bundle build time:
const manifest = createBundleManifest(appContract, {
  name: 'promo-bundle',
  version: '1.2.0',
  requiredMethods: ['getAppInfo'],
  optionalMethods: ['openRoute'],
  checksum: 'sha256-...',
})

// In the host before mounting a hot-updated offline bundle:
const check = verifyBundleCompatibility(manifest, getRegisteredCapabilities(appContract, handlers))
if (!check.compatible) {
  console.warn('Missing required host methods, falling back to built-in bundle:', check.missingRequired)
}
```

---

## Subpath Exports

- `cross-host-bridge` — Full SDK barrel export
- `cross-host-bridge/core` — `schema`, `defineContract`, `defineMethod`, `BridgeError`, `normalizeHttpUrl`, bundle manifest helpers
- `cross-host-bridge/contract` — Contract authoring primitives only
- `cross-host-bridge/client` — `createHostBridge`
- `cross-host-bridge/legacy` — `createLegacyBridge`, `createLegacyDispatcher`
- `cross-host-bridge/server` — `createBridgeDispatcher`, `createCompatDispatcher`, `getRegisteredCapabilities`

## License

[MIT](./LICENSE) © 2026 yemaoyang
