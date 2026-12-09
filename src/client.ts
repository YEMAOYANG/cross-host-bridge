import { BridgeError } from './core.js'
import type { BridgeContract, MethodParams, MethodResult } from './core.js'
import { createRuntime } from './runtime.js'
import type { BridgeOptions, NativeEventListener, Platform } from './runtime.js'

export { BridgeError } from './core.js'
export type {
  BridgeOptions,
  BridgeTransport,
  BridgeTransportResolver,
  BridgeWindow,
  NativeEventListener,
  Platform,
} from './runtime.js'

export interface HostBridgeOptions extends BridgeOptions {
  /**
   * Wire request envelope format:
   * - `'v1'` (default): `{ protocolVersion: 1, method, params, callbackId? }`
   * - `'unversioned'`: `{ method, params, callbackId? }` for hosts using legacy envelopes
   */
  envelope?: 'v1' | 'unversioned'
  /**
   * When true (default), one-way `notify()` calls on Promise-based RPC transports
   * (such as Electron `invoke` or Flutter `callHandler`) inspect the returned response
   * and reject if the host reports `{ success: false }`.
   */
  inspectNotificationResponse?: boolean
}

export interface HostBridge<C extends BridgeContract> {
  call: <K extends keyof C & string>(method: K, params: MethodParams<C, K>) => Promise<MethodResult<C, K>>
  /**
   * Sends a one-way notification without a `callbackId`.
   * Mobile message-handler transports resolve once sent; Promise-based RPC transports
   * also inspect returned business errors unless `inspectNotificationResponse` is false.
   */
  notify: <K extends keyof C & string>(method: K, params: MethodParams<C, K>) => Promise<void>
  detectPlatform: () => Platform
  on: (event: string, listener: NativeEventListener) => () => void
  off: (event: string, listener?: NativeEventListener) => void
  dispose: () => void
}

/** Validated bridge client that unwraps `data` and throws `BridgeError` on failures. */
export function createHostBridge<C extends BridgeContract>(contract: C, options: HostBridgeOptions = {}): HostBridge<C> {
  const versioned = (options.envelope ?? 'v1') === 'v1'
  const inspectNotify = options.inspectNotificationResponse ?? true
  const runtime = createRuntime(contract, options)
  return {
    async call(method, params) {
      const response = await runtime.request(method, params, versioned)
      if (!response) throw new BridgeError('INVALID_RESPONSE', '客户端返回了无效响应')
      if (!response.success) throw new BridgeError(response.error.code, response.error.message)
      return response.data as MethodResult<C, typeof method>
    },
    async notify(method, params) {
      await runtime.request(method, params, versioned, true, inspectNotify)
    },
    detectPlatform: runtime.detectPlatform,
    on: runtime.on,
    off: runtime.off,
    dispose: runtime.dispose,
  }
}
