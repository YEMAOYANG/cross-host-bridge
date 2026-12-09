import type { BridgeContract, MethodParams, MethodResult } from './core.js'
import { createRuntime } from './runtime.js'
import type { BridgeOptions, NativeEventListener, Platform } from './runtime.js'
import { createCompatDispatcher } from './server.js'

export { BridgeError } from './core.js'
export { createCompatDispatcher as createLegacyDispatcher }
export type { BridgeHandlers, PartialBridgeHandlers, UnversionedBridgeResponse as LegacyDispatcherResponse } from './server.js'
export type { LegacyRequest, BridgeWindow as LegacyBridgeWindow, NativeEventListener, Platform } from './runtime.js'
export type LegacyBridgeOptions = BridgeOptions
export type LegacyBridgeResponse<T = unknown> =
  | { success: true; data?: T; callbackId?: string }
  | { success: false; error: { code: string; message: string }; callbackId?: string }

export interface LegacyBridge<C extends BridgeContract> {
  call: <K extends keyof C & string>(method: K, params: MethodParams<C, K>) => Promise<LegacyBridgeResponse<MethodResult<C, K>>>
  /** Resolves when sent; this is not an acknowledgement of native execution. */
  notify: <K extends keyof C & string>(method: K, params: MethodParams<C, K>) => Promise<void>
  detectPlatform: () => Platform
  on: (event: string, listener: NativeEventListener) => () => void
  off: (event: string, listener?: NativeEventListener) => void
  dispose: () => void
}

/** Explicit compatibility mode for hosts expecting an unversioned envelope. */
export function createLegacyBridge<C extends BridgeContract>(contract: C, options: LegacyBridgeOptions = {}): LegacyBridge<C> {
  const runtime = createRuntime(contract, options)
  return {
    async call(method, params) {
      return await runtime.request(method, params, false) as LegacyBridgeResponse<MethodResult<C, typeof method>>
    },
    async notify(method, params) { await runtime.request(method, params, false, true) },
    detectPlatform: runtime.detectPlatform,
    on: runtime.on,
    off: runtime.off,
    dispose: runtime.dispose,
  }
}
