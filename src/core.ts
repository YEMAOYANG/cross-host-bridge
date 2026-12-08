export interface Schema<T> {
  is: (value: unknown) => value is T
}

export type Infer<S> = S extends Schema<infer T> ? T : never
type OptionalKeys<S extends Record<string, Schema<unknown>>> = {
  [K in keyof S]: undefined extends Infer<S[K]> ? K : never
}[keyof S]
type ObjectValue<S extends Record<string, Schema<unknown>>> =
  { [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]> }
  & { [K in OptionalKeys<S>]?: Exclude<Infer<S[K]>, undefined> }

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

function isJson(value: unknown, seen = new Set<object>(), depth = 0): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (depth > 100 || typeof value !== 'object' || seen.has(value)) return false
  if (!Array.isArray(value) && !isRecord(value)) return false
  seen.add(value)
  const valid = (Array.isArray(value) ? Array.from(value) : Object.values(value)).every(item => isJson(item, seen, depth + 1))
  seen.delete(value)
  return valid
}

export const schema = {
  unknown(): Schema<unknown> {
    return { is: (_value): _value is unknown => true }
  },
  json(): Schema<JsonValue> {
    return { is: (value): value is JsonValue => isJson(value) }
  },
  number(options: { min?: number; max?: number; integer?: boolean } = {}): Schema<number> {
    return { is: (value): value is number => typeof value === 'number' && Number.isFinite(value)
      && (options.min === undefined || value >= options.min)
      && (options.max === undefined || value <= options.max)
      && (!options.integer || Number.isInteger(value)) }
  },
  boolean(): Schema<boolean> {
    return { is: (value): value is boolean => typeof value === 'boolean' }
  },
  record<T>(inner: Schema<T>, maxKeys = 100): Schema<Record<string, T>> {
    return { is: (value): value is Record<string, T> => isRecord(value)
      && Object.keys(value).length <= maxKeys && Object.values(value).every(item => inner.is(item)) }
  },
  string(maxLength = 256): Schema<string> {
    return { is: (value): value is string => typeof value === 'string' && value.length <= maxLength }
  },
  literal<const T extends string | number | boolean>(expected: T): Schema<T> {
    return { is: (value): value is T => value === expected }
  },
  enum<const T extends readonly string[]>(values: T): Schema<T[number]> {
    return { is: (value): value is T[number] => typeof value === 'string' && values.includes(value) }
  },
  optional<T>(inner: Schema<T>): Schema<T | undefined> {
    return { is: (value): value is T | undefined => value === undefined || inner.is(value) }
  },
  array<T>(inner: Schema<T>, maxLength = 100): Schema<T[]> {
    return { is: (value): value is T[] => Array.isArray(value) && value.length <= maxLength && Array.from(value).every(item => inner.is(item)) }
  },
  object<const S extends Record<string, Schema<unknown>>>(shape: S): Schema<ObjectValue<S>> {
    return {
      is: (value): value is ObjectValue<S> =>
        isRecord(value)
        && Object.keys(value).every(key => Object.prototype.hasOwnProperty.call(shape, key))
        && Object.entries(shape).every(([key, validator]) => validator.is(Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined)),
    }
  },
}

export interface MethodDefinition<P, R> {
  params: Schema<P>
  result: Schema<R>
}

export function defineMethod<P, R>(definition: MethodDefinition<P, R>): MethodDefinition<P, R> {
  return definition
}

export type BridgeContract = Record<string, MethodDefinition<unknown, unknown>>

export function defineContract<const C extends BridgeContract>(contract: C): C {
  return Object.freeze(contract)
}

export type MethodParams<C extends BridgeContract, K extends keyof C> = C[K] extends MethodDefinition<infer P, unknown> ? P : never
export type MethodResult<C extends BridgeContract, K extends keyof C> = C[K] extends MethodDefinition<unknown, infer R> ? R : never

export interface BridgeRequest {
  protocolVersion: 1
  method: string
  params: unknown
  callbackId: string
}

export type BridgeResponse =
  | { success: true; data: unknown; callbackId?: string }
  | { success: false; error: { code: string; message: string }; callbackId?: string }

export class BridgeError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
  }
}

export function hasMethod<C extends BridgeContract>(contract: C, name: string): name is keyof C & string {
  return Object.prototype.hasOwnProperty.call(contract, name)
}

export function parseResponse(value: unknown): BridgeResponse {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) }
    catch { throw new BridgeError('INVALID_RESPONSE', '客户端返回了无法解析的响应') }
  }
  if (!isRecord(value) || typeof value.success !== 'boolean')
    throw new BridgeError('INVALID_RESPONSE', '客户端返回了无效响应')
  if (value.callbackId !== undefined && typeof value.callbackId !== 'string')
    throw new BridgeError('INVALID_RESPONSE', '客户端响应标识无效')
  if (value.success)
    return { success: true, data: value.data, callbackId: value.callbackId as string | undefined }
  const error = value.error
  // Legacy mobile implementations returned a string instead of the structured error.
  return {
    success: false,
    error: {
      code: isRecord(error) && typeof error.code === 'string' ? error.code : 'NATIVE_ERROR',
      message: isRecord(error) && typeof error.message === 'string' ? error.message
        : typeof error === 'string' ? error : '客户端暂时无法完成此操作',
    },
    callbackId: value.callbackId as string | undefined,
  }
}
