# cross-host-bridge

活动 H5 与 Electron 使用的本地通信 SDK。活动调用沿用官网已对接的 `{ method, params, callbackId? }` 协议；iOS、Android 继续使用各自已有接收代码。`private: true`，不发布 npm，也不依赖 Vue 或 Nuxt。

活动对外交付仅包含 H5 dist 和桥接指令，各客户端按协议自行实现即可。以下是内部开发或选择复用 SDK 时的用法，原生参考源码不随 H5 交付：

| 使用方 | 引用什么 | 业务代码需要做什么 |
| --- | --- | --- |
| 活动 H5 | `cross-host-bridge/activity` | 用 `getToken` 读取登录凭证，按钮调用 `bridge.notify(...)` |
| Electron | `cross-host-bridge/activity` | 返回当前登录 token，将打开页面、关闭活动绑定到实际业务 |
| iOS / Android | H5 dist 和桥接指令 | 实现 `getToken` 回调，在已有 `openPage` 接收代码中映射跳转与关闭业务 ID |

活动项目不再需要另建、编译或引用一个 `activity-bridge` 包。iOS / Android 无需引入本 SDK 或运行 TypeScript 构建。

## H5 / Electron 本地接入

把本项目与使用它的项目放在同一父目录，在消费项目中引用：

```json
{
  "dependencies": {
    "cross-host-bridge": "link:../cross-host-bridge"
  }
}
```

使用项目现有的包管理器安装本地链接，并在构建应用前编译 SDK：

```sh
node ../cross-host-bridge/scripts/build.mjs
```

活动与 PC 项目的 `dev` / `build` 已自动执行这一步；其他消费项目可放到自己的构建脚本前。编译脚本使用消费项目或 SDK 已有的 TypeScript，不会自动下载依赖。这里只有一个 SDK 需要编译，生成的 JS 最终随 H5 / PC 一起打包，无需单独部署。

### H5 调用

```ts
import { createActivityBridge } from 'cross-host-bridge/activity'

const bridge = createActivityBridge()
// 每个页面实例打开后立即读取一次；后续 API 请求复用 H5 的内存缓存。
const { token } = await bridge.getToken()
// token === '' 表示未登录；非空值用于 Authorization: Bearer <token>。
await bridge.openPage('membership')
await bridge.openPage('closePage')
// 在系统默认浏览器打开广告外链，保留当前活动页面。
await bridge.openPage('externalBrowser', { url: 'https://www.example.com/offer' })
// 页面卸载时释放；关闭方法也可由对应按钮单独调用。
bridge.dispose()
```

在已有活动项目中直接使用其 `useHostNavigation()` 即可；该 composable 已负责实例生命周期。普通浏览器无法执行原生跳转，调用会返回 `UNSUPPORTED_HOST`。

`notify` 发送 `{ method, params }`，不带 `protocolVersion` 或 `callbackId`。移动端发送后即完成，不等待原生回调，也不代表业务执行成功；PC 的 `invoke` 本身有响应，SDK 会继续检查其实际失败结果。只有双方明确需要回调的操作才使用 `call`：它添加 `callbackId`，接收 `{ success: true, data? }` 或 `{ success: false, error: "错误信息" }`，返回 `data` 或抛出错误。跳转和关闭不要求 `data.accepted`。

### Electron 接收

```ts
import { createActivityDispatcher, type ActivityHandlers } from 'cross-host-bridge/activity'

export function createActivityReceiver(handlers: ActivityHandlers) {
  return createActivityDispatcher(handlers)
}
```

PC 传入 `getToken`、`getHostInfo`、`openPage`、`closeWebView` 四个处理函数即可。活动 H5 的每个页面实例只调用一次 `getToken`；处理函数在收到这次调用时读取当前登录态，返回 `{ token: '不含 Bearer 前缀的 token' }`，未登录返回 `{ token: '' }`。跳转与关闭处理完成可不返回数据；已有 `{ accepted: true }` 返回值也兼容。`getHostInfo` 保留供现有 PC 内部调用，不是移动端接入要求。方法名、入参、结果类型自动从 SDK 获取，无需再引用活动项目的目录。

已有 PC 项目应使用其活动窗口接入代码：主进程在确认 IPC 来自活动窗口、主 frame 和可信页面之后，调用 `dispatch(request)`；现有预加载通过 `window.ddjsqHost.invoke(request)` 转发（SDK 同时支持标准的 `hostBridge` 名称）。接入窗口管理时仍由 PC 决定何时导航、关闭，并保证页面先收到确认回执。

### iOS / Android 已有接入

客户端按交付的桥接指令，在已对接官网的接收代码中新增 `getToken`，并处理 `openPage`。token 查询使用同一无版本请求和回调入口：

```js
// H5 → 宿主；callbackId 由 H5 生成，宿主必须原样回传。
const request = { method: 'getToken', params: {}, callbackId: 'ddbridge_example_1' }

// 宿主 → H5；页面启动时返回当前 token，不包含 Bearer 前缀。
window.__handleNativeCallback('ddbridge_example_1', {
  success: true,
  data: { token: '<当前登录 token>' },
})
```

未登录时返回 `success: true, data: { token: '' }`；读取失败时返回 `success: false, error: '无法读取登录状态'`。`getToken` 必须返回结果，不能像 `openPage` 通知一样忽略回调。token 不放入页面 URL、localStorage、sessionStorage、Cookie、日志或交付文件；H5 只在当前页面实例的模块内存中保存，后续鉴权请求复用缓存，不会重复调用 `getToken`。登录、退出、切换账号或 token 刷新后，客户端应重新加载活动页，由新页面实例重新取一次。该方法不会自行刷新或延长登录凭证。

`native/ios/`、`native/android/` 和 [native/README.md](native/README.md) 是此前 **v1 协议参考实现**，不包含本次 `getToken` 业务，不代表官网已部署协议，也不是本次活动的接入要求；它们不随 H5 ZIP 交付。

## 活动方法

| 方法 | 参数 | 返回值 |
| --- | --- | --- |
| `getToken` | `{}` | 必须回调 `data: { token: string }`；不含 Bearer 前缀，最多 16384 字符，未登录为空串 |
| `openPage` | `{ page: 'accelerator' \| 'membership' \| 'closePage' \| 'bindPhone' \| 'realNameVerify' }` 或 `{ page: 'externalBrowser', url: string }` | 通知无需回执；按需回调时 `data` 可省略 |
| `closeWebView`（历史兼容） | `{}` | 通知无需回执；按需回调时 `data` 可省略 |
| `getHostInfo`（PC 内部兼容） | `{}` | 平台、App 版本、协议版本、可用方法 |

业务代码使用 `bridge.getToken()` 等待响应，使用 `bridge.openPage(businessId)` 打开活动约定页面。底层请求关联和传输字段由 SDK 处理；三端业务层只配置活动定义的业务 ID。通用 v1 调用也继续兼容该契约。历史原生 v1 参考源码本轮不扩展，实际移动客户端需按桥接指令实现查询。

`accelerator` 表示加速页，`membership` 表示会员页，`closePage` 表示关闭当前活动页。关闭仍通过 `openPage` 发送，消息为 `{ method: 'openPage', params: { page: 'closePage' } }`，不新增 `closePage` 方法，也不附带回调 ID。iOS / Android 在已有 `openPage` 接收代码中处理该业务 ID 并关闭当前活动 WebView；PC 映射到 `/profile`，复用导航确认后释放活动 BrowserView 的关闭流程。历史 `closeWebView` 方法继续兼容。

`bindPhone` 和 `realNameVerify` 用于积分任务，分别映射到客户端已有的手机号绑定与实名认证流程。二者都使用 `{ method: 'openPage', params: { page } }`。

`externalBrowser` 表示在系统默认浏览器打开外部链接，协议为 `{ method: 'openPage', params: { page: 'externalBrowser', url: 'https://www.example.com/offer' } }`。`url` 与 `page` 同级，仅此业务 ID 接受且必须提供 `url`；普通业务 ID 携带 `url`、额外字段或嵌套任意参数会被拒绝。`ActivityOpenPageParams` 和便捷入口的 `ActivityOpenPageArgs` 均为严格分支类型，`bridge.openPage('externalBrowser', { url })` 不能省略第二个参数。

H5 和 PC 可从 `cross-host-bridge/activity` 导入 `normalizeActivityExternalUrl(value)` 复用校验；有效时返回规范化 URL，无效时返回 `null`。地址必须是完整 HTTP/HTTPS URL，输入及规范化结果最多 4096 字符，不允许首尾空白、控制字符、反斜杠或 URL 用户名/密码。SDK 在进入传输和宿主处理函数之前验证同一契约，宿主实际调用系统浏览器前仍应复核 URL。

三端在现有 `openPage` 接收器中处理新业务 ID：PC 使用 Electron 主进程 `shell.openExternal(url)`；iOS 使用系统浏览器打开接口；Android 使用系统 `ACTION_VIEW` Intent。三端都保留当前活动页面，不把外链加载进承载活动的 WebView。移动端沿用只发送的通知语义，不新增回调约定；PC `invoke` 失败时 SDK 会保留失败结果。历史原生 v1 参考源码不随本次 H5 ZIP 交付，实际客户端按活动交付的桥接指令实现此分支。

这些标识由活动项目定义并交给三端映射到各自真实业务。JS 参数校验在 `src/activity-contract.ts`，便捷入口在 `src/activity.ts`。新增能力时先约定方法和参数，再由对应客户端实现；单改 H5 不能让旧 App 获得新能力。移动端通知没有执行回执，不能据此判断旧客户端是否支持 `closePage`，也不应在发送后自动补发另一条关闭指令。

## 自定义其他业务（按需）

日常活动接入使用上面的 `activity` 入口即可。需要接入其他业务时，通用的 `core` / `client` / `server` 入口仍保留，可以在自己的项目直接定义方法，无需新建 npm 包：

```ts
// Consumer-owned methods.ts
import { defineContract, defineMethod, schema } from 'cross-host-bridge/core'

export const methods = defineContract({
  calculate: defineMethod({
    params: schema.object({ values: schema.array(schema.number()) }),
    result: schema.number(),
  }),
})
```

```ts
// Browser / WebView
import { createHostBridge } from 'cross-host-bridge/client'
import { methods } from './methods.js'

const bridge = createHostBridge(methods)
const sum = await bridge.call('calculate', { values: [2, 3] }) // number
// Unmounting the page/component:
bridge.dispose()
```

```ts
// Electron main process (after validating the sender frame and trusted URL)
import { createBridgeDispatcher } from 'cross-host-bridge/server'
import { methods } from './methods.js'

const dispatch = createBridgeDispatcher(methods, {
  calculate: ({ values }) => values.reduce((sum, value) => sum + value, 0),
})
// Pass an authorized IPC request to await dispatch(request).
```

新增自定义业务时增加本地定义和对应宿主处理函数即可，不需要修改通用通信逻辑或发布 npm。

`createBridgeDispatcher` 拒绝未注册的方法、无处理函数的方法、非法参数和不合合同的结果。它不负责识别 Electron IPC 调用者；主进程必须先验证发送窗口、主 frame 和可信地址，再派发。预加载只暴露受限的 `invoke`，不要向页面暴露整个 `ipcRenderer`。

## 通信入口

| 宿主 | 默认入口 | 数据 |
| --- | --- | --- |
| Electron | `window.hostBridge.invoke(request)` | 对象，返回 Promise 或响应对象 |
| iOS | `window.webkit.messageHandlers[method].postMessage(request)`，回退 `NativeBridge` | 对象，异步全局回调 |
| Android | `window.Android[method](json)`，回退 `callNative` | JSON 字符串，同步响应或异步全局回调 |

已有桌面客户端的 `window.ddjsqHost.invoke` 作为兼容别名保留，优先级低于 `hostBridge`。接口检测只读取实际注入的函数，不依据 User-Agent 推断宿主。

通用 `client` / `server` 入口使用的 v1 请求（活动入口使用上述无版本格式）：

```json
{"protocolVersion":1,"method":"calculate","params":{"values":[2,3]},"callbackId":"..."}
```

成功响应为 `{ success: true, data, callbackId? }`，失败响应为 `{ success: false, error: { code, message }, callbackId? }`。iOS / Android 可调用 `window.__handleNativeCallback(callbackId, response)`；字符串 JSON 响应也受支持。v1 的 `call` 返回经过合同校验的 `data`，失败时拒绝 Promise 并抛出 `BridgeError`。

## 显式兼容旧协议

其他业务需要无版本格式时，可使用独立的 `legacy` 入口并传入本业务的方法合同；活动页面已由 `activity` 入口封装，无需再用这里的示例：

```ts
import { createLegacyBridge } from 'cross-host-bridge/legacy'
import { methods } from './methods.js'

const legacy = createLegacyBridge(methods)
const response = await legacy.call('calculate', { values: [2, 3] })
if (response.success) console.log(response.data)
else console.warn(response.error.message)
```

`legacy.call` 发送 `{ method, params, callbackId }`，返回完整的标准响应；原生业务失败保留为 `success: false`。非法参数、响应格式/结果不合合同、超时、释放或连接失败会拒绝 Promise。旧版字符串 `error` 归一化为 `{ code: 'NATIVE_ERROR', message }`。无 `data` 的成功响应必须在业务合同中显式允许，例如 `result: schema.optional(schema.json())`。

旧版无回执业务使用 `await legacy.notify(method, params)`，只发送 `{ method, params }`，不生成 `callbackId`，返回值为 `undefined`。它只表示调用已发送，不表示宿主业务执行成功；不要据此显示业务成功状态。发送异常仍会拒绝 Promise。

通用 `createBridgeDispatcher` 仍严格要求 v1。活动专用的 `createActivityDispatcher` 同时处理无版本请求和已有 PC v1 请求，并拒绝多余字段、非法回调标识、未知方法或页面。

## 原生事件与生命周期

两个客户端入口均支持：

```ts
const unsubscribe = bridge.on('stateChanged', (payload) => {
  // Validate event payload in your business layer before using it.
})
// Native: window.__NativeBridgeCallback.stateChanged(payload)
unsubscribe()
// Or bridge.off('stateChanged', listener), bridge.off('stateChanged')
bridge.dispose()
```

`on` 返回取消订阅函数，`off` 只移除此实例的订阅。`dispose` 取消此实例尚未完成的调用和订阅；最后一个实例释放时恢复已有全局回调。v1、legacy 及不同 bundle 中的底座副本共享窗口级回调中心，加载次序不影响请求归属。事件会分发给全部订阅者及已有处理函数；单个监听器抛错不会阻断其他订阅者。

SSR 创建实例不会访问不存在的 `window`；宿主调用会以 `UNSUPPORTED_HOST` 拒绝。组件应在挂载后创建/使用客户端，在卸载时释放。每次 SSR 请求应各自创建实例，不把带请求状态的 bridge 放到服务端共享单例中。

选项：`window`（测试或嵌入注入）、`timeoutMs`（默认 10000）、`readyTimeoutMs`（默认 600，等待宿主延迟注入）。

## 校验工具

`schema` 提供 `string`、`number({ min, max, integer })`、`boolean`、`literal`、`enum`、`optional`、`array`、`object`、`record`、`json` 与 `unknown`。`object` 拒绝多余字段；`json` 拒绝循环引用、非有限数值及非 JSON 数据。`unknown` 仅适合确实无法约束的兼容边界，优先定义更具体的业务合同。

请求参数会序列化快照并再次校验，请求大小上限为 32768 个字符。客户端/服务端错误使用 `BridgeError.code`，包括 `UNSUPPORTED_METHOD`、`INVALID_PARAMS`、`INVALID_REQUEST`、`INVALID_RESPONSE`、`UNSUPPORTED_HOST`、`TIMEOUT`、`BRIDGE_DISPOSED` 和 `NATIVE_ERROR`。

iOS / Android 历史 v1 参考代码见 [native/README.md](native/README.md)；本次活动使用已有官网协议，不要求采用这些参考代码。

在本 SDK 已安装 TypeScript 时，运行 `npm test` 检查全部 JS 测试；也可以先从消费项目运行上述编译命令，再运行 `node --test ../cross-host-bridge/tests/*.test.mjs`。原生编译和真机联调仍在对应 App 工程完成。
