import { BridgeError, hasMethod, parseResponse } from './core.js'
import type { BridgeContract, BridgeRequest, BridgeResponse } from './core.js'

export interface LegacyRequest {
  method: string
  params: unknown
  callbackId?: string
}

export type WireRequest = BridgeRequest | LegacyRequest
export type Platform = 'electron' | 'ios' | 'android' | 'web'
export type NativeEventListener = (data: unknown) => void

export interface BridgeWindow {
  hostBridge?: { invoke: (request: WireRequest) => unknown }
  /** Compatibility alias for existing desktop clients. New hosts use hostBridge. */
  ddjsqHost?: { invoke: (request: WireRequest) => unknown }
  webkit?: { messageHandlers?: Record<string, { postMessage: (request: WireRequest) => unknown } | undefined> }
  Android?: Record<string, unknown>
  __handleNativeCallback?: (callbackId: string, response: unknown) => void
  __NativeBridgeCallback?: Record<string, NativeEventListener | undefined>
}

export interface BridgeOptions {
  /** Defaults to window in a browser; remains unavailable during SSR. */
  window?: BridgeWindow
  timeoutMs?: number
  /** Wait briefly for a native interface injected after page initialization. */
  readyTimeoutMs?: number
}

interface EventSlot {
  listeners: Set<NativeEventListener>
  previous: NativeEventListener | undefined
  listener: NativeEventListener
  target: NonNullable<BridgeWindow['__NativeBridgeCallback']>
}

interface CallbackHub {
  callbacks: Map<string, (response: unknown) => void>
  previous: BridgeWindow['__handleNativeCallback']
  listener: NonNullable<BridgeWindow['__handleNativeCallback']>
  events: Map<string, EventSlot>
  createdEventTarget?: BridgeWindow['__NativeBridgeCallback']
  owners: number
}

// Shared by v1, legacy, and multiple bundled copies of this package. A module-local
// WeakMap alone would allow the last imported bundle to steal native callbacks.
const hubKey = Symbol.for('cross-host-bridge/callback-hub/v1')
const counterKey = Symbol.for('cross-host-bridge/request-counter/v1')
type HubWindow = BridgeWindow & { [hubKey]?: CallbackHub; [counterKey]?: { value: number } }

function nextCallbackId(target: HubWindow): string {
  // Keep the counter for the window's lifetime, so a delayed response from a
  // disposed hub can never collide with a newly created bridge in that window.
  if (!target[counterKey]) Object.defineProperty(target, counterKey, { value: { value: 0 } })
  return 'ddbridge_' + Date.now().toString(36) + '_' + (++target[counterKey]!.value).toString(36)
}

function acquireHub(target: HubWindow): CallbackHub {
  const existing = target[hubKey]
  if (existing) { existing.owners++; return existing }
  const hub: CallbackHub = {
    callbacks: new Map(), events: new Map(), previous: target.__handleNativeCallback,
    owners: 1,
    listener: (id, response) => {
      if (typeof id !== 'string') return
      const callback = hub.callbacks.get(id)
      if (callback) callback(response)
      else if (!id.startsWith('ddbridge_')) hub.previous?.(id, response)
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
      listeners: new Set(), previous, target: events,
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

type Transport = { platform: Exclude<Platform, 'web'>; promiseResult: boolean; send: (request: WireRequest) => unknown }

function resolveTransport(target: BridgeWindow, method: string): Transport | undefined {
  if (typeof target.hostBridge?.invoke === 'function')
    return { platform: 'electron', promiseResult: true, send: request => target.hostBridge!.invoke(request) }
  if (typeof target.ddjsqHost?.invoke === 'function')
    return { platform: 'electron', promiseResult: true, send: request => target.ddjsqHost!.invoke(request) }
  const handlers = target.webkit?.messageHandlers
  if (handlers) {
    const methodHandler = handlers[method]
    const handler = typeof methodHandler?.postMessage === 'function' ? methodHandler : handlers.NativeBridge
    if (typeof handler?.postMessage === 'function')
      return { platform: 'ios', promiseResult: false, send: request => handler.postMessage(request) }
  }
  const android = target.Android
  if (android) {
    const handler = typeof android[method] === 'function' ? android[method] : android.callNative
    if (typeof handler === 'function')
      return { platform: 'android', promiseResult: false, send: request => handler.call(android, JSON.stringify(request)) }
  }
  return undefined
}

export function createRuntime(contract: BridgeContract, options: BridgeOptions = {}) {
  const target = options.window ?? (typeof window !== 'undefined' ? window as unknown as BridgeWindow : undefined)
  const timeoutMs = Math.max(1, options.timeoutMs ?? 10000)
  const readyTimeoutMs = Math.max(0, Math.min(timeoutMs, options.readyTimeoutMs ?? 600))
  const hub = target ? acquireHub(target) : undefined
  const pending = new Set<(error: BridgeError) => void>()
  // Instance wrappers prevent identical functions subscribed by different owners
  // from being accidentally removed when just one owner is disposed.
  const subscriptions = new Map<string, Map<NativeEventListener, NativeEventListener>>()
  let disposed = false

  const request = (method: string, params: unknown, versioned: boolean, notification = false,
    inspectNotificationResponse = false): Promise<BridgeResponse | void> => {
    if (disposed) return Promise.reject(new BridgeError('BRIDGE_DISPOSED', '桥接实例已释放'))
    if (typeof method !== 'string' || !hasMethod(contract, method))
      return Promise.reject(new BridgeError('UNSUPPORTED_METHOD', '未注册此桥接方法'))
    const definition = contract[method]
    if (!definition.params.is(params)) return Promise.reject(new BridgeError('INVALID_PARAMS', '桥接参数不符合方法定义'))
    if (!target || !hub) return Promise.reject(new BridgeError('UNSUPPORTED_HOST', '当前环境未提供客户端桥接接口'))
    const callbackId = notification ? undefined : nextCallbackId(target)
    let wire: WireRequest
    try {
      const serialized = JSON.stringify({ ...(versioned ? { protocolVersion: 1 } : {}), method, params, ...(callbackId ? { callbackId } : {}) })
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
          const transport = resolveTransport(target, method)
          if (!transport) {
            if (Date.now() - startedAt < readyTimeoutMs) { readinessTimer = setTimeout(sendWhenReady, 20); return }
            const nativePresent = Boolean(target.hostBridge || target.ddjsqHost || target.Android || target.webkit?.messageHandlers)
            fail(new BridgeError(nativePresent ? 'UNSUPPORTED_METHOD' : 'UNSUPPORTED_HOST',
              nativePresent ? '当前客户端未提供此桥接方法' : '当前环境未提供客户端桥接接口'))
            return
          }
          inspectResponse = notification && inspectNotificationResponse && transport.platform === 'electron'
          const result = transport.send(wire)
          const thenable = result !== null && (typeof result === 'object' || typeof result === 'function')
            && typeof (result as { then?: unknown }).then === 'function'
          // Native void notifications finish when sent; actual transport promise
          // rejections still fail. Only Electron invoke responses are inspected.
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
      for (const method of [...Object.keys(contract), 'NativeBridge', 'callNative']) {
        const transport = resolveTransport(target, method)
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
