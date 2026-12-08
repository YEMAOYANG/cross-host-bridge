import { activityContract } from './activity-contract.js'
import type { HostBridge, HostBridgeOptions } from './client.js'
import { BridgeError, isRecord } from './core.js'
import type { BridgeResponse, MethodParams, MethodResult } from './core.js'
import { createRuntime } from './runtime.js'
import { createBridgeDispatcher } from './server.js'
import type { BridgeHandlers } from './server.js'

export { activityContract, normalizeActivityExternalUrl } from './activity-contract.js'
export type { ActivityInviteInfo, ActivityOpenPageParams, ActivityShareInviteParams } from './activity-contract.js'
export { BridgeError } from './core.js'
export type { BridgeRequest, BridgeResponse, MethodParams, MethodResult } from './core.js'
export type { BridgeWindow, NativeEventListener, Platform } from './client.js'

export type ActivityBusinessId = MethodParams<typeof activityContract, 'openPage'>['page']
export type ActivityOpenPageArgs =
  | [businessId: Exclude<ActivityBusinessId, 'externalBrowser'>]
  | [businessId: 'externalBrowser', options: { url: string }]
/** @deprecated Use ActivityBusinessId in business code. */
export type ActivityPage = ActivityBusinessId
export interface ActivityBridge extends HostBridge<typeof activityContract> {
  /** Business facade: returns the current raw access token, or an empty token when logged out. */
  getToken: () => Promise<{ token: string }>
  /** Business facade: returns referral rules, copy, base URL, and user promo code from host APIs. */
  getInviteInfo: () => Promise<MethodResult<typeof activityContract, 'getInviteInfo'>>
  /** Business facade: triggers native share sheet on mobile with validated share copy and URL. */
  shareInvite: (options: MethodParams<typeof activityContract, 'shareInvite'>) => Promise<void>
  /** Business facade: notifies the host client to refresh cached user profile info (e.g. VIP status). */
  refreshUserInfo: () => Promise<void>
  /** Business facade: externalBrowser additionally requires its HTTP(S) destination. */
  openPage: (...args: ActivityOpenPageArgs) => Promise<void>
  /** Mobile resolves when sent; Electron also checks its invoke response for errors. */
  notify: <K extends keyof typeof activityContract & string>(method: K, params: MethodParams<typeof activityContract, K>) => Promise<void>
}
export type ActivityBridgeOptions = HostBridgeOptions
type OptionalActivityMethod = 'getInviteInfo' | 'shareInvite' | 'refreshUserInfo'
export type ActivityHandlers =
  Omit<BridgeHandlers<typeof activityContract>, OptionalActivityMethod>
  & Partial<Pick<BridgeHandlers<typeof activityContract>, OptionalActivityMethod>>
export type ActivityLegacyResponse =
  | { success: true; data?: unknown; callbackId?: string }
  | { success: false; error: string; callbackId?: string }

/** Uses the existing website/native envelope: { method, params, callbackId? }. */
export function createActivityBridge(options: ActivityBridgeOptions = {}): ActivityBridge {
  const runtime = createRuntime(activityContract, options)
  const call: ActivityBridge['call'] = async (method, params) => {
    const response = await runtime.request(method, params, false)
    if (!response) throw new BridgeError('INVALID_RESPONSE', '客户端返回了无效响应')
    if (!response.success) throw new BridgeError(response.error.code, response.error.message)
    return response.data as MethodResult<typeof activityContract, typeof method>
  }
  const notify: ActivityBridge['notify'] = async (method, params) => {
    await runtime.request(method, params, false, true, true)
  }
  const openPage: ActivityBridge['openPage'] = (...args) => {
    const [businessId, options] = args
    if (businessId === 'externalBrowser'
      ? args.length !== 2 || !isRecord(options) || Object.keys(options).length !== 1
        || !Object.prototype.hasOwnProperty.call(options, 'url')
      : args.length !== 1)
      return Promise.reject(new BridgeError('INVALID_PARAMS', '桥接参数不符合方法定义'))
    return notify('openPage', businessId === 'externalBrowser'
      ? { page: businessId, url: options.url }
      : { page: businessId })
  }
  return {
    call,
    notify,
    getToken: () => call('getToken', {}),
    getInviteInfo: () => call('getInviteInfo', {}),
    shareInvite: options => notify('shareInvite', options),
    refreshUserInfo: () => notify('refreshUserInfo', {}),
    openPage,
    detectPlatform: runtime.detectPlatform, on: runtime.on, off: runtime.off, dispose: runtime.dispose,
  }
}

/** The host validates sender identity before dispatch; v1 remains supported for older PC callers. */
export function createActivityDispatcher(handlers: ActivityHandlers): (request: unknown) => Promise<BridgeResponse | ActivityLegacyResponse> {
  const dispatch = createBridgeDispatcher(activityContract, handlers as BridgeHandlers<typeof activityContract>)
  return async (request) => {
    let versioned = false
    let callbackId: string | undefined
    try {
      if (!isRecord(request)) throw new BridgeError('INVALID_REQUEST', '桥接请求格式无效')
      versioned = Object.prototype.hasOwnProperty.call(request, 'protocolVersion')
      if (Object.prototype.hasOwnProperty.call(request, 'callbackId')) {
        if (typeof request.callbackId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(request.callbackId))
          throw new BridgeError('INVALID_REQUEST', '桥接请求格式无效')
        callbackId = request.callbackId
      }
      const fields = versioned ? ['protocolVersion', 'method', 'params', 'callbackId'] : ['method', 'params', 'callbackId']
      if (Object.keys(request).some(key => !fields.includes(key)))
        throw new BridgeError('INVALID_REQUEST', '桥接请求包含未约定的字段')
      if (versioned) return await dispatch(request)

      // Reuse strict method/parameter validation; the internal identifier is never
      // returned for a notification and is not sent to any native transport.
      const response = await dispatch({ ...request, protocolVersion: 1, callbackId: callbackId ?? 'activity_notification' })
      const correlation = callbackId === undefined ? {} : { callbackId }
      if (!response.success) return { success: false, error: response.error.message, ...correlation }
      return { success: true, ...(response.data === undefined ? {} : { data: response.data }), ...correlation }
    }
    catch (error) {
      const safe = error instanceof BridgeError ? error : new BridgeError('INVALID_REQUEST', '桥接请求格式无效')
      const correlation = callbackId === undefined ? {} : { callbackId }
      return versioned
        ? { success: false, error: { code: safe.code, message: safe.message }, ...correlation }
        : { success: false, error: safe.message, ...correlation }
    }
  }
}
