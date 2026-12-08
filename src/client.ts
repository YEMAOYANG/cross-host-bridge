import { BridgeError } from './core.js'
import type { BridgeContract, MethodParams, MethodResult } from './core.js'
import { createRuntime } from './runtime.js'
import type { BridgeOptions, NativeEventListener, Platform } from './runtime.js'

export { BridgeError } from './core.js'
export type { BridgeWindow, Platform, NativeEventListener } from './runtime.js'
export type HostBridgeOptions = BridgeOptions

export interface HostBridge<C extends BridgeContract> {
  call: <K extends keyof C & string>(method: K, params: MethodParams<C, K>) => Promise<MethodResult<C, K>>
  detectPlatform: () => Platform
  on: (event: string, listener: NativeEventListener) => () => void
  off: (event: string, listener?: NativeEventListener) => void
  dispose: () => void
}

/** v1 calls return validated data and reject native business failures. */
export function createHostBridge<C extends BridgeContract>(contract: C, options: HostBridgeOptions = {}): HostBridge<C> {
  const runtime = createRuntime(contract, options)
  return {
    async call(method, params) {
      const response = await runtime.request(method, params, true)
      if (!response) throw new BridgeError('INVALID_RESPONSE', '客户端返回了无效响应')
      if (!response.success) throw new BridgeError(response.error.code, response.error.message)
      return response.data as MethodResult<C, typeof method>
    },
    detectPlatform: runtime.detectPlatform, on: runtime.on, off: runtime.off, dispose: runtime.dispose,
  }
}
