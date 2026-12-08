import { BridgeError, hasMethod, isRecord } from './core.js'
import type { BridgeContract, BridgeResponse, MethodParams, MethodResult } from './core.js'

export type BridgeHandlers<C extends BridgeContract> = {
  [K in keyof C]: (params: MethodParams<C, K>) => MethodResult<C, K> | Promise<MethodResult<C, K>>
}

/** Validate caller identity in the host BEFORE invoking this dispatcher. */
export function createBridgeDispatcher<C extends BridgeContract>(
  contract: C,
  handlers: BridgeHandlers<C>,
): (request: unknown) => Promise<BridgeResponse> {
  return async (request) => {
    let callbackId: string | undefined
    try {
      if (!isRecord(request)
        || request.protocolVersion !== 1
        || typeof request.method !== 'string'
        || typeof request.callbackId !== 'string'
        || !/^[a-zA-Z0-9_-]{1,160}$/.test(request.callbackId))
        throw new BridgeError('INVALID_REQUEST', '桥接请求格式无效')
      callbackId = request.callbackId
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
      return { success: true, data, callbackId }
    }
    catch (error) {
      return {
        success: false,
        callbackId,
        error: error instanceof BridgeError
          ? { code: error.code, message: error.message }
          : { code: 'NATIVE_ERROR', message: '客户端暂时无法完成此操作，请稍后重试' },
      }
    }
  }
}
