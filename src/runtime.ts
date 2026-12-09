import { BridgeError, hasMethod, parseResponse } from './core.js'
import type { BridgeContract, BridgeNotification, BridgeRequest, BridgeResponse } from './core.js'

export interface LegacyRequest {
  method: string
  params: unknown
  callbackId?: string
}

export type WireRequest = BridgeRequest | BridgeNotification | LegacyRequest
export type Platform = 'ios' | 'android' | 'electron' | 'flutter' | 'react-native' | 'webview2' | 'custom' | 'web'
export type NativeEventListener = (data: unknown) => void

export interface BridgeTransport {
  platform?: Exclude<Platform, 'web'>
  /**
   * True when `send` returns a Promise/response envelope containing the business result
   * (e.g. Electron IPC invoke or Flutter callHandler). False when completion arrives via
   * the global callback (e.g. iOS WKWebView, Android JavascriptInterface, React Native, WebView2).
   */
  promiseResult?: boolean
  send: (request: WireRequest) => unknown
}

export type BridgeTransportResolver =
  | BridgeTransport
  | ((method: string, target: BridgeWindow) => BridgeTransport | undefined)

export interface BridgeWindow {
  hostBridge?: { invoke: (request: WireRequest) => unknown }
  webkit?: { messageHandlers?: Record<string, { postMessage: (request: WireRequest) => unknown } | undefined> }
  Android?: Record<string, unknown>
  flutter_inappwebview?: { callHandler?: (handlerName: string, ...args: unknown[]) => unknown }
  ReactNativeWebView?: { postMessage?: (message: string) => unknown }
  chrome?: { webview?: { postMessage?: (message: unknown) => unknown } }
  __handleNativeCallback?: (callbackId: string, response: unknown) => void
  __NativeBridgeCallback?: Record<string, NativeEventListener | undefined>
}

export interface BridgeOptions {
  /** Defaults to window in a browser; remains unavailable during SSR. */
  window?: BridgeWindow
  timeoutMs?: number
  /** Wait briefly for a native interface injected after page initialization. */
  readyTimeoutMs?: number
  /** Prefix for generated callback IDs. Defaults to 'chb_'. */
  callbackIdPrefix?: string
  /**
   * Desktop/IPC bridge object names checked on `window` (each exposing `.invoke(request)`).
   * Checked in order. Defaults to `['hostBridge']`.
   */
  hostGlobals?: readonly string[]
  /**
   * Android JavascriptInterface object names checked on `window`.
   * Checked in order. Defaults to `['Android']`.
   */
  androidGlobals?: readonly string[]
  /** Fallback method name on the Android interface object. Defaults to `'callNative'`. */
  androidFallbackMethod?: string
  /** Fallback handler name in `window.webkit.messageHandlers`. Defaults to `'NativeBridge'`. */
  iosFallbackHandler?: string
  /** Handler name passed to `window.flutter_inappwebview.callHandler`. Defaults to `'NativeBridge'`. */
  flutterHandlerName?: string
  /** Custom transport or resolver for additional host containers (HarmonyOS ArkWeb, Tauri, CEF, iframe, etc.). */
  transport?: BridgeTransportResolver
}

interface EventSlot {
  listeners: Set<NativeEventListener>
  previous: NativeEventListener | undefined
  listener: NativeEventListener
  target: NonNullable<BridgeWindow['__NativeBridgeCallback']>
}

interface CallbackHub {
  callbacks: Map<string, (response: unknown) => void>
  prefixes: Set<string>
  previous: BridgeWindow['__handleNativeCallback']
  listener: NonNullable<BridgeWindow['__handleNativeCallback']>
  events: Map<string, EventSlot>
  createdEventTarget?: BridgeWindow['__NativeBridgeCallback']
  owners: number
}

const DEFAULT_CALLBACK_PREFIX = 'chb_'
const PREFIX_PATTERN = /^[a-zA-Z0-9_-]{1,32}$/
const IDENTIFIER_PATTERN = /^[a-zA-Z_$][a-zA-Z0-9_$]{0,63}$/

// Shared by v1, legacy, and multiple bundled copies of this package. A module-local
// WeakMap alone would allow the last imported bundle to steal native callbacks.
const hubKey = Symbol.for('cross-host-bridge/callback-hub/v1')
const counterKey = Symbol.for('cross-host-bridge/request-counter/v1')
type HubWindow = BridgeWindow & { [hubKey]?: CallbackHub; [counterKey]?: { value: number } }

function nextCallbackId(target: HubWindow, prefix: string): string {
  // Keep the counter for the window's lifetime, so a delayed response from a
  // disposed hub can never collide with a newly created bridge in that window.
  if (!target[counterKey]) Object.defineProperty(target, counterKey, { value: { value: 0 } })
  return prefix + Date.now().toString(36) + '_' + (++target[counterKey]!.value).toString(36)
}

function isOwnedPrefix(hub: CallbackHub, id: string): boolean {
  if (hub.prefixes instanceof Set) {
    for (const prefix of hub.prefixes) {
      if (id.startsWith(prefix)) return true
    }
    return false
  }
  return id.startsWith(DEFAULT_CALLBACK_PREFIX)
}

function acquireHub(target: HubWindow, prefix: string): CallbackHub {
  const existing = target[hubKey]
  if (existing) {
    existing.owners++
    if (!(existing.prefixes instanceof Set))
      existing.prefixes = new Set([DEFAULT_CALLBACK_PREFIX])
    existing.prefixes.add(prefix)
    return existing
  }
  const prefixes = new Set<string>([DEFAULT_CALLBACK_PREFIX, prefix])
  const hub: CallbackHub = {
    callbacks: new Map(),
    prefixes,
    events: new Map(),
    previous: target.__handleNativeCallback,
    owners: 1,
    listener: (id, response) => {
      if (typeof id !== 'string') return
      const callback = hub.callbacks.get(id)
      if (callback) callback(response)
      else if (!isOwnedPrefix(hub, id)) hub.previous?.(id, response)
    },
  }
  Object.defineProperty(target, hubKey, { configurable: true, value: hub })
  target.__handleNativeCallback = hub.listener
  return hub
}

function releaseHub(target: HubWindow, hub: CallbackHub) {
  if (--hub.owners > 0) return
  if (target.__handleNativeCallback === hub.listener) {
    if (hub.previous) target.__handleNativeCallback = hub.previous
    else delete target.__handleNativeCallback
  }
  if (target[hubKey] === hub) delete target[hubKey]
}

function addEvent(target: BridgeWindow, hub: CallbackHub, event: string, listener: NativeEventListener) {
  let slot = hub.events.get(event)
  if (!slot) {
    if (!target.__NativeBridgeCallback) {
      target.__NativeBridgeCallback = Object.create(null) as NonNullable<BridgeWindow['__NativeBridgeCallback']>
      hub.createdEventTarget = target.__NativeBridgeCallback
    }
    const events = target.__NativeBridgeCallback
    const previous = Object.prototype.hasOwnProperty.call(events, event) ? events[event] : undefined
    const created: EventSlot = {
      listeners: new Set(),
      previous,
      target: events,
      listener: (data) => {
        // One consumer must not prevent delivery to another consumer.
        for (const handler of [...created.listeners]) {
          try { handler(data) } catch { /* Event listeners own their application errors. */ }
        }
        try { created.previous?.(data) } catch { /* Preserve fan-out even for older consumers. */ }
      },
    }
    Object.defineProperty(events, event, { configurable: true, enumerable: true, writable: true, value: created.listener })
    hub.events.set(event, created)
    slot = created
  }
  slot.listeners.add(listener)
}

function removeEvent(target: BridgeWindow, hub: CallbackHub, event: string, listener: NativeEventListener) {
  const slot = hub.events.get(event)
  if (!slot) return
  slot.listeners.delete(listener)
  if (slot.listeners.size > 0) return
  if (slot.target[event] === slot.listener) {
    if (slot.previous) slot.target[event] = slot.previous
    else delete slot.target[event]
  }
  hub.events.delete(event)
  if (hub.events.size === 0 && target.__NativeBridgeCallback === hub.createdEventTarget
    && Object.keys(target.__NativeBridgeCallback ?? {}).length === 0) {
    delete target.__NativeBridgeCallback
    hub.createdEventTarget = undefined
  }
}

interface TransportConfig {
  hostGlobals: readonly string[]
  androidGlobals: readonly string[]
  androidFallbackMethod: string
  iosFallbackHandler: string
  flutterHandlerName: string
  customTransport?: BridgeTransportResolver
}

type ResolvedTransport = {
  platform: Exclude<Platform, 'web'>
  promiseResult: boolean
  send: (request: WireRequest) => unknown
}

function validateGlobalNames(names: readonly string[], label: string): readonly string[] {
  if (!Array.isArray(names) || names.length === 0 || names.some(name => typeof name !== 'string' || !IDENTIFIER_PATTERN.test(name)))
    throw new BridgeError('INVALID_PARAMS', `无效的宿主全局配置: ${label}`)
  return names
}

function resolveTransport(target: BridgeWindow, method: string, config: TransportConfig): ResolvedTransport | undefined {
  if (config.customTransport) {
    const resolved = typeof config.customTransport === 'function'
      ? config.customTransport(method, target)
      : config.customTransport
    if (resolved && typeof resolved.send === 'function') {
      return {
        platform: resolved.platform ?? 'custom',
        promiseResult: Boolean(resolved.promiseResult),
        send: request => resolved.send(request),
      }
    }
  }
  const globals = target as Record<string, unknown>
  for (const name of config.hostGlobals) {
    const candidate = globals[name]
    if (candidate && typeof candidate === 'object' && typeof (candidate as { invoke?: unknown }).invoke === 'function') {
      const invoke = (candidate as { invoke: (request: WireRequest) => unknown }).invoke
      return { platform: 'electron', promiseResult: true, send: request => invoke.call(candidate, request) }
    }
  }
  const objectProto = Object.prototype as Record<string, unknown>
  const handlers = target.webkit?.messageHandlers
  if (handlers) {
    // Real WKWebView UserMessageHandlersNamespace resolves slots dynamically on prototype/host objects.
    // Allow non-Object.prototype lookups directly while blocking Object.prototype builtins.
    const methodHandler = method in Object.prototype && !Object.prototype.hasOwnProperty.call(handlers, method)
      ? undefined
      : handlers[method]
    const fallbackHandler = config.iosFallbackHandler in Object.prototype && !Object.prototype.hasOwnProperty.call(handlers, config.iosFallbackHandler)
      ? undefined
      : handlers[config.iosFallbackHandler]
    const handler = typeof methodHandler?.postMessage === 'function' ? methodHandler : fallbackHandler
    if (typeof handler?.postMessage === 'function')
      return { platform: 'ios', promiseResult: false, send: request => handler.postMessage(request) }
  }
  for (const name of config.androidGlobals) {
    const android = globals[name]
    if (android && typeof android === 'object') {
      const record = android as Record<string, unknown>
      const dedicated = typeof record[method] === 'function' && record[method] !== objectProto[method]
        ? record[method]
        : undefined
      const fallback = typeof record[config.androidFallbackMethod] === 'function' && record[config.androidFallbackMethod] !== objectProto[config.androidFallbackMethod]
        ? record[config.androidFallbackMethod]
        : undefined
      const handler = (dedicated ?? fallback) as ((json: string) => unknown) | undefined
      if (typeof handler === 'function')
        return { platform: 'android', promiseResult: false, send: request => handler.call(android, JSON.stringify(request)) }
    }
  }
  const flutter = target.flutter_inappwebview
  if (flutter && typeof flutter.callHandler === 'function') {
    return {
      platform: 'flutter',
      promiseResult: true,
      send: request => flutter.callHandler!(config.flutterHandlerName, request),
    }
  }
  const rn = target.ReactNativeWebView
  if (rn && typeof rn.postMessage === 'function') {
    return {
      platform: 'react-native',
      promiseResult: false,
      send: request => rn.postMessage!(JSON.stringify(request)),
    }
  }
  const webview2 = target.chrome?.webview
  if (webview2 && typeof webview2.postMessage === 'function') {
    return {
      platform: 'webview2',
      promiseResult: false,
      send: request => webview2.postMessage!(request),
    }
  }
  return undefined
}

function hasAnyNativeContainer(target: BridgeWindow, config: TransportConfig): boolean {
  const globals = target as Record<string, unknown>
  return Boolean(
    config.hostGlobals.some(name => Boolean(globals[name]))
    || config.androidGlobals.some(name => Boolean(globals[name]))
    || target.webkit?.messageHandlers
    || target.flutter_inappwebview
    || target.ReactNativeWebView
    || target.chrome?.webview,
  )
}

export function createRuntime(contract: BridgeContract, options: BridgeOptions = {}) {
  const callbackIdPrefix = options.callbackIdPrefix ?? DEFAULT_CALLBACK_PREFIX
  if (typeof callbackIdPrefix !== 'string' || !PREFIX_PATTERN.test(callbackIdPrefix))
    throw new BridgeError('INVALID_PARAMS', '回调标识前缀无效')
  const transportConfig: TransportConfig = {
    hostGlobals: validateGlobalNames(options.hostGlobals ?? ['hostBridge'], 'hostGlobals'),
    androidGlobals: validateGlobalNames(options.androidGlobals ?? ['Android'], 'androidGlobals'),
    androidFallbackMethod: options.androidFallbackMethod ?? 'callNative',
    iosFallbackHandler: options.iosFallbackHandler ?? 'NativeBridge',
    flutterHandlerName: options.flutterHandlerName ?? 'NativeBridge',
    customTransport: options.transport,
  }
  if (!IDENTIFIER_PATTERN.test(transportConfig.androidFallbackMethod)
    || !IDENTIFIER_PATTERN.test(transportConfig.iosFallbackHandler)
    || !IDENTIFIER_PATTERN.test(transportConfig.flutterHandlerName))
    throw new BridgeError('INVALID_PARAMS', '宿主桥接处理器名称无效')

  const target = options.window ?? (typeof window !== 'undefined' ? window as unknown as BridgeWindow : undefined)
  const timeoutMs = Math.max(1, options.timeoutMs ?? 10000)
  const readyTimeoutMs = Math.max(0, Math.min(timeoutMs, options.readyTimeoutMs ?? 600))
  const hub = target ? acquireHub(target, callbackIdPrefix) : undefined
  const pending = new Set<(error: BridgeError) => void>()
  // Instance wrappers prevent identical functions subscribed by different owners
  // from being accidentally removed when just one owner is disposed.
  const subscriptions = new Map<string, Map<NativeEventListener, NativeEventListener>>()
  let disposed = false

  const request = (
    method: string,
    params: unknown,
    versioned: boolean,
    notification = false,
    inspectNotificationResponse = false,
  ): Promise<BridgeResponse | void> => {
    if (disposed) return Promise.reject(new BridgeError('BRIDGE_DISPOSED', '桥接实例已释放'))
    if (typeof method !== 'string' || !hasMethod(contract, method))
      return Promise.reject(new BridgeError('UNSUPPORTED_METHOD', '未注册此桥接方法'))
    const definition = contract[method]
    if (!definition.params.is(params)) return Promise.reject(new BridgeError('INVALID_PARAMS', '桥接参数不符合方法定义'))
    if (!target || !hub) return Promise.reject(new BridgeError('UNSUPPORTED_HOST', '当前环境未提供客户端桥接接口'))
    const callbackId = notification ? undefined : nextCallbackId(target, callbackIdPrefix)
    let wire: WireRequest
    try {
      const serialized = JSON.stringify({
        ...(versioned ? { protocolVersion: 1 } : {}),
        method,
        params,
        ...(callbackId ? { callbackId } : {}),
      })
      if (serialized.length > 32768) throw new Error('large')
      wire = JSON.parse(serialized) as WireRequest
      if (!definition.params.is(wire.params)) throw new Error('invalid serialized parameters')
    }
    catch { return Promise.reject(new BridgeError('INVALID_PARAMS', '桥接参数无法序列化或超过大小限制')) }

    return new Promise((resolve, reject) => {
      let settled = false
      let inspectResponse = false
      let readinessTimer: ReturnType<typeof setTimeout> | undefined
      const timeout = setTimeout(() => fail(new BridgeError('TIMEOUT', '客户端响应超时')), timeoutMs)
      const cleanup = () => {
        clearTimeout(timeout)
        if (readinessTimer) clearTimeout(readinessTimer)
        if (callbackId) hub.callbacks.delete(callbackId)
        pending.delete(fail)
      }
      const fail = (error: BridgeError) => {
        if (settled) return
        settled = true; cleanup(); reject(error)
      }
      const complete = (raw?: unknown) => {
        if (settled) return
        try {
          if (notification && !inspectResponse) { settled = true; cleanup(); resolve(); return }
          const response = parseResponse(raw)
          if (response.callbackId !== undefined && response.callbackId !== callbackId)
            throw new BridgeError('INVALID_RESPONSE', '客户端响应与当前请求不匹配')
          if (response.success && !definition.result.is(response.data))
            throw new BridgeError('INVALID_RESPONSE', '客户端返回的数据不符合方法定义')
          if (notification) {
            if (!response.success) throw new BridgeError(response.error.code, response.error.message)
            settled = true; cleanup(); resolve(); return
          }
          settled = true; cleanup(); resolve(response)
        }
        catch (error) {
          fail(error instanceof BridgeError ? error : new BridgeError('INVALID_RESPONSE', '客户端返回了无效响应'))
        }
      }
      if (callbackId) hub.callbacks.set(callbackId, complete)
      pending.add(fail)
      const startedAt = Date.now()
      const sendWhenReady = () => {
        if (settled) return
        try {
          const transport = resolveTransport(target, method, transportConfig)
          if (!transport) {
            if (Date.now() - startedAt < readyTimeoutMs) { readinessTimer = setTimeout(sendWhenReady, 20); return }
            const nativePresent = hasAnyNativeContainer(target, transportConfig)
            fail(new BridgeError(nativePresent ? 'UNSUPPORTED_METHOD' : 'UNSUPPORTED_HOST',
              nativePresent ? '当前客户端未提供此桥接方法' : '当前环境未提供客户端桥接接口'))
            return
          }
          inspectResponse = notification && inspectNotificationResponse && transport.promiseResult
          const result = transport.send(wire)
          const thenable = result !== null && (typeof result === 'object' || typeof result === 'function')
            && typeof (result as { then?: unknown }).then === 'function'
          // Native void notifications finish when sent; actual transport promise
          // rejections still fail. Promise-based RPC transports (Electron/Flutter) are inspected when requested.
          if (transport.promiseResult || thenable)
            Promise.resolve(result).then(complete, () => fail(new BridgeError('NATIVE_ERROR', '无法连接客户端')))
          else if (notification) complete()
          else if (transport.platform === 'android' && result !== undefined && result !== null && result !== '') complete(result)
        }
        catch (error) { fail(error instanceof BridgeError ? error : new BridgeError('NATIVE_ERROR', '无法连接客户端')) }
      }
      sendWhenReady()
    })
  }

  const off = (event: string, listener?: NativeEventListener) => {
    const entries = subscriptions.get(event)
    if (!entries || !target || !hub) return
    for (const [original, wrapped] of entries) {
      if (listener && listener !== original) continue
      removeEvent(target, hub, event, wrapped)
      entries.delete(original)
    }
    if (entries.size === 0) subscriptions.delete(event)
  }

  return {
    request,
    detectPlatform(): Platform {
      if (disposed || !target) return 'web'
      for (const method of [...Object.keys(contract), transportConfig.iosFallbackHandler, transportConfig.androidFallbackMethod]) {
        const transport = resolveTransport(target, method, transportConfig)
        if (transport) return transport.platform
      }
      return 'web'
    },
    on(event: string, listener: NativeEventListener): () => void {
      if (disposed) throw new BridgeError('BRIDGE_DISPOSED', '桥接实例已释放')
      if (typeof event !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(event) || typeof listener !== 'function')
        throw new BridgeError('INVALID_PARAMS', '原生事件名称或处理函数无效')
      if (!target || !hub) return () => {}
      let entries = subscriptions.get(event)
      if (!entries) { entries = new Map(); subscriptions.set(event, entries) }
      if (!entries.has(listener)) {
        const wrapped = (data: unknown) => listener(data)
        entries.set(listener, wrapped)
        addEvent(target, hub, event, wrapped)
      }
      const wrapped = entries.get(listener)
      return () => {
        if (subscriptions.get(event)?.get(listener) === wrapped) off(event, listener)
      }
    },
    off,
    dispose() {
      if (disposed) return
      disposed = true
      for (const fail of [...pending]) fail(new BridgeError('BRIDGE_DISPOSED', '桥接实例已释放'))
      for (const event of [...subscriptions.keys()]) off(event)
      if (target && hub) releaseHub(target, hub)
    },
  }
}
