import { BridgeError, hasMethod, isRecord } from './core.js'
import type { BridgeContract, BridgeResponse, MethodParams, MethodResult } from './core.js'

export type BridgeHandlers<C extends BridgeContract> = {
  [K in keyof C]: (params: MethodParams<C, K>) => MethodResult<C, K> | Promise<MethodResult<C, K>>
}

export type PartialBridgeHandlers<C extends BridgeContract> = Partial<BridgeHandlers<C>>

export type UnversionedBridgeResponse =
  | { success: true; data?: unknown; callbackId?: string }
  | { success: false; error: string; callbackId?: string }

/** Returns the contract method names that have an active own function handler registered. */
export function getRegisteredCapabilities<C extends BridgeContract>(
  contract: C,
  handlers: PartialBridgeHandlers<C>,
): (keyof C & string)[] {
  return Object.keys(contract).filter((name): name is keyof C & string =>
    hasMethod(contract, name)
    && Object.prototype.hasOwnProperty.call(handlers, name)
    && typeof handlers[name] === 'function',
  )
}

/**
 * Validate caller identity in the host BEFORE invoking this strict v1 dispatcher.
 * Accepts correlated v1 calls (`callbackId` present) and one-way v1 notifications (`callbackId` omitted).
 */
export function createBridgeDispatcher<C extends BridgeContract>(
  contract: C,
  handlers: PartialBridgeHandlers<C>,
): (request: unknown) => Promise<BridgeResponse> {
  return async (request) => {
    let callbackId: string | undefined
    try {
      if (!isRecord(request)
        || request.protocolVersion !== 1
        || typeof request.method !== 'string'
        || !Object.prototype.hasOwnProperty.call(request, 'params')
        || Object.keys(request).some(key => key !== 'protocolVersion' && key !== 'method' && key !== 'params' && key !== 'callbackId'))
        throw new BridgeError('INVALID_REQUEST', '桥接请求格式无效')
      if (Object.prototype.hasOwnProperty.call(request, 'callbackId')) {
        if (typeof request.callbackId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(request.callbackId))
          throw new BridgeError('INVALID_REQUEST', '桥接请求格式无效')
        callbackId = request.callbackId
      }
      let payload: string
      try { payload = JSON.stringify(request) }
      catch { throw new BridgeError('INVALID_REQUEST', '桥接参数必须可序列化') }
      if (payload.length > 32768)
        throw new BridgeError('INVALID_REQUEST', '桥接请求超过大小限制')
      const { method, params } = request
      if (!hasMethod(contract, method) || !Object.prototype.hasOwnProperty.call(handlers, method)
        || typeof handlers[method] !== 'function')
        throw new BridgeError('UNSUPPORTED_METHOD', '当前客户端暂不支持此功能')
      const definition = contract[method]
      if (!definition.params.is(params))
        throw new BridgeError('INVALID_PARAMS', '桥接参数不符合方法定义')
      const handler = handlers[method] as (value: unknown) => unknown
      const data = await handler(params)
      if (!definition.result.is(data))
        throw new BridgeError('INVALID_RESPONSE', '客户端处理结果不符合方法定义')
      return {
        success: true,
        data,
        ...(callbackId === undefined ? {} : { callbackId }),
      }
    }
    catch (error) {
      return {
        success: false,
        ...(callbackId === undefined ? {} : { callbackId }),
        error: error instanceof BridgeError
          ? { code: error.code, message: error.message }
          : { code: 'NATIVE_ERROR', message: '客户端暂时无法完成此操作，请稍后重试' },
      }
    }
  }
}

/**
 * Dual-protocol dispatcher supporting both unversioned `{ method, params, callbackId? }`
 * requests (including one-way notifications without `callbackId`) and v1 requests.
 * Validate caller identity in the host BEFORE invoking this dispatcher.
 */
export function createCompatDispatcher<C extends BridgeContract>(
  contract: C,
  handlers: PartialBridgeHandlers<C>,
): (request: unknown) => Promise<BridgeResponse | UnversionedBridgeResponse> {
  const dispatchV1 = createBridgeDispatcher(contract, handlers)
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
      const allowedFields = versioned
        ? ['protocolVersion', 'method', 'params', 'callbackId']
        : ['method', 'params', 'callbackId']
      if (Object.keys(request).some(key => !allowedFields.includes(key)))
        throw new BridgeError('INVALID_REQUEST', '桥接请求包含未约定的字段')
      if (versioned) return await dispatchV1(request)

      // Reuse strict v1 validation without leaking the synthetic correlation token on notifications.
      const response = await dispatchV1({
        ...request,
        protocolVersion: 1,
        callbackId: callbackId ?? '__compat_notification__',
      })
      const correlation = callbackId === undefined ? {} : { callbackId }
      if (!response.success) return { success: false, error: response.error.message, ...correlation }
      return {
        success: true,
        ...(response.data === undefined ? {} : { data: response.data }),
        ...correlation,
      }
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
