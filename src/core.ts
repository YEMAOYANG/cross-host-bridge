export interface Schema<T> {
  is: (value: unknown) => value is T
}

export interface OptionalSchema<T> extends Schema<T | undefined> {
  readonly __optional: true
}

export type Infer<S> = S extends Schema<infer T> ? T : never
type IsStrictNullChecks = undefined extends string ? false : true
type OptionalKeys<S extends Record<string, Schema<unknown>>> = {
  [K in keyof S]: S[K] extends { readonly __optional: true }
    ? K
    : IsStrictNullChecks extends true
      ? (undefined extends Infer<S[K]> ? K : never)
      : never
}[keyof S]
type ObjectValue<S extends Record<string, Schema<unknown>>>
  = { -readonly [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]> }
    & { -readonly [K in OptionalKeys<S>]?: IsStrictNullChecks extends true ? Exclude<Infer<S[K]>, undefined> : Infer<S[K]> }

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false
  if (Object.prototype.toString.call(value) !== '[object Object]')
    return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype === Object.prototype || prototype === null)
    return true
  // Plain object literals created across realms (Electron contextBridge, iframe, Node vm).
  return Object.getPrototypeOf(prototype) === null
    && typeof prototype.constructor === 'function'
    && prototype.constructor.name === 'Object'
    && prototype.constructor.prototype === prototype
}

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

function isJson(value: unknown, seen = new Set<object>(), depth = 0): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (depth > 100 || typeof value !== 'object' || seen.has(value)) return false
  if (!Array.isArray(value) && !isRecord(value)) return false
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) return false
    }
  }
  seen.add(value)
  const items = Array.isArray(value) ? value : Object.values(value)
  const valid = items.every(item => isJson(item, seen, depth + 1))
  seen.delete(value)
  return valid
}

export interface HttpUrlOptions {
  /** Maximum input and normalized URL length. Defaults to 4096. */
  maxLength?: number
  /** Restrict allowed protocols. Defaults to ['http:', 'https:']. */
  protocols?: readonly ('http:' | 'https:')[]
}

/**
 * Validates and normalizes an external HTTP(S) URL.
 * Rejects relative paths, whitespace/control characters, backslashes, and embedded credentials.
 */
export function normalizeHttpUrl(value: unknown, options: HttpUrlOptions = {}): string | null {
  const maxLength = options.maxLength ?? 4096
  const protocols = options.protocols ?? ['http:', 'https:']
  if (typeof value !== 'string' || !value || value.length > maxLength
    || value !== value.trim() || /[\u0000-\u001f\u007f-\u009f\\]/.test(value)
    || !/^https?:\/\//i.test(value))
    return null
  try {
    const url = new URL(value)
    const authority = value.slice(value.indexOf('//') + 2).split(/[/?#]/, 1)[0]
    if (!protocols.includes(url.protocol as 'http:' | 'https:') || !url.hostname
      || url.username || url.password || authority.includes('@') || url.href.length > maxLength)
      return null
    return url.href
  }
  catch {
    return null
  }
}

export const schema = {
  unknown(): Schema<unknown> {
    return { is: (_value): _value is unknown => true }
  },
  json(): Schema<JsonValue> {
    return { is: (value): value is JsonValue => isJson(value) }
  },
  number(options: { min?: number; max?: number; integer?: boolean } = {}): Schema<number> {
    return {
      is: (value): value is number => typeof value === 'number' && Number.isFinite(value)
        && (options.min === undefined || value >= options.min)
        && (options.max === undefined || value <= options.max)
        && (!options.integer || Number.isInteger(value)),
    }
  },
  boolean(): Schema<boolean> {
    return { is: (value): value is boolean => typeof value === 'boolean' }
  },
  record<T>(inner: Schema<T>, maxKeys = 100): Schema<Record<string, T>> {
    return {
      is: (value): value is Record<string, T> => isRecord(value)
        && Object.keys(value).length <= maxKeys && Object.values(value).every(item => inner.is(item)),
    }
  },
  string(maxLength = 256, options: { minLength?: number } = {}): Schema<string> {
    return {
      is: (value): value is string => typeof value === 'string'
        && value.length <= maxLength
        && (options.minLength === undefined || value.length >= options.minLength),
    }
  },
  httpUrl(options: HttpUrlOptions = {}): Schema<string> {
    return { is: (value): value is string => normalizeHttpUrl(value, options) !== null }
  },
  literal<const T extends string | number | boolean | null>(expected: T): Schema<T> {
    return { is: (value): value is T => value === expected }
  },
  enum<const T extends readonly string[]>(values: T): Schema<T[number]> {
    return { is: (value): value is T[number] => typeof value === 'string' && values.includes(value) }
  },
  optional<T>(inner: Schema<T>): OptionalSchema<T> {
    return { __optional: true, is: (value): value is T | undefined => value === undefined || inner.is(value) }
  },
  nullable<T>(inner: Schema<T>): Schema<T | null> {
    return { is: (value): value is T | null => value === null || inner.is(value) }
  },
  union<const T extends readonly [Schema<unknown>, ...Schema<unknown>[]]>(schemas: T): Schema<Infer<T[number]>> {
    return { is: (value): value is Infer<T[number]> => schemas.some(candidate => candidate.is(value)) }
  },
  refine<T, U extends T = T>(inner: Schema<T>, predicate: (value: T) => boolean): Schema<U> {
    return { is: (value): value is U => inner.is(value) && predicate(value) }
  },
  array<T>(inner: Schema<T>, maxLength = 100): Schema<T[]> {
    return {
      is: (value): value is T[] => {
        if (!Array.isArray(value) || value.length > maxLength) return false
        for (let i = 0; i < value.length; i++) {
          if (!(i in value) || !inner.is(value[i])) return false
        }
        return true
      },
    }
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

export interface BridgeNotification {
  protocolVersion: 1
  method: string
  params: unknown
}

export type BridgeResponse =
  | { success: true; data: unknown; callbackId?: string }
  | { success: false; error: { code: string; message: string }; callbackId?: string }

const bridgeErrorBrand = Symbol.for('cross-host-bridge/error/v1')

export class BridgeError extends Error {
  readonly code: string
  readonly [bridgeErrorBrand] = true

  constructor(code: string, message: string) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    return Boolean(
      value
      && typeof value === 'object'
      && (bridgeErrorBrand in value
        || (value instanceof Error
          && value.name === 'BridgeError'
          && typeof (value as { code?: unknown }).code === 'string')),
    )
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

export interface BridgeBundleManifest {
  schemaVersion: 1
  name: string
  version: string
  entry: string
  capabilities: {
    required: string[]
    optional: string[]
  }
  checksum?: string
  metadata?: Record<string, JsonValue>
}

export interface BundleManifestOptions<C extends BridgeContract> {
  name: string
  version: string
  entry?: string
  /** Defaults to all contract methods not listed in optionalMethods. */
  requiredMethods?: readonly (keyof C & string)[]
  optionalMethods?: readonly (keyof C & string)[]
  checksum?: string
  metadata?: Record<string, JsonValue>
}

export interface BundleCompatibilityResult {
  compatible: boolean
  missingRequired: string[]
  unsupportedOptional: string[]
}

export const bundleManifestSchema: Schema<BridgeBundleManifest> = schema.object({
  schemaVersion: schema.literal(1),
  name: schema.string(128, { minLength: 1 }),
  version: schema.string(64, { minLength: 1 }),
  entry: schema.string(256, { minLength: 1 }),
  capabilities: schema.object({
    required: schema.array(schema.string(64, { minLength: 1 }), 100),
    optional: schema.array(schema.string(64, { minLength: 1 }), 100),
  }),
  checksum: schema.optional(schema.string(256, { minLength: 1 })),
  metadata: schema.optional(schema.record(schema.json(), 50)),
})

/** Generates a self-describing manifest for an offline WebView package from its contract. */
export function createBundleManifest<C extends BridgeContract>(
  contract: C,
  options: BundleManifestOptions<C>,
): BridgeBundleManifest {
  const allMethods = Object.keys(contract)
  for (const key of [...(options.requiredMethods ?? []), ...(options.optionalMethods ?? [])]) {
    if (!hasMethod(contract, key))
      throw new BridgeError('INVALID_PARAMS', `Unknown contract method in manifest: ${key}`)
  }
  const optionalSet = new Set<string>(options.optionalMethods ?? [])
  const required = options.requiredMethods
    ? [...new Set(options.requiredMethods)].filter(method => !optionalSet.has(method))
    : allMethods.filter(method => !optionalSet.has(method))
  const optional = [...optionalSet]
  const manifest: BridgeBundleManifest = {
    schemaVersion: 1,
    name: options.name,
    version: options.version,
    entry: options.entry ?? 'index.html',
    capabilities: { required, optional },
    ...(options.checksum !== undefined ? { checksum: options.checksum } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
  }
  if (!bundleManifestSchema.is(manifest))
    throw new BridgeError('INVALID_PARAMS', 'Invalid offline bundle manifest configuration')
  return manifest
}

/** Verifies whether a host supports all required methods declared by an offline WebView bundle. */
export function verifyBundleCompatibility(
  manifest: unknown,
  hostCapabilities: Iterable<string>,
): BundleCompatibilityResult {
  if (!bundleManifestSchema.is(manifest))
    throw new BridgeError('INVALID_PARAMS', 'Invalid offline bundle manifest')
  const available = new Set(hostCapabilities)
  const missingRequired = manifest.capabilities.required.filter(method => !available.has(method))
  const unsupportedOptional = manifest.capabilities.optional.filter(method => !available.has(method))
  return {
    compatible: missingRequired.length === 0,
    missingRequired,
    unsupportedOptional,
  }
}
