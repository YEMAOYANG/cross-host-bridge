import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import {
  BridgeError,
  createBundleManifest,
  defineContract,
  defineMethod,
  normalizeHttpUrl,
  schema,
  verifyBundleCompatibility,
} from '../dist/core.js'
import {
  createBridgeDispatcher,
  createCompatDispatcher,
  getRegisteredCapabilities,
} from '../dist/server.js'

const contract = defineContract({
  sum: defineMethod({ params: schema.object({ values: schema.array(schema.number()) }), result: schema.number() }),
  ping: defineMethod({ params: schema.object({}), result: schema.optional(schema.json()) }),
})
const request = (params, method = 'sum') => ({ protocolVersion: 1, method, params, callbackId: 'test_1' })

test('custom registered methods dispatch without changing the transport package', async () => {
  const dispatch = createBridgeDispatcher(contract, { sum: ({ values }) => values.reduce((a, b) => a + b, 0) })
  assert.deepEqual(await dispatch(request({ values: [2, 3] })), { success: true, data: 5, callbackId: 'test_1' })
  assert.equal(Object.isFrozen(contract), true)
})

test('dispatcher rejects unknown, inherited, and missing handler registrations', async () => {
  const dispatch = createBridgeDispatcher(contract, { sum: () => 1, hidden: () => 2 })
  for (const method of ['hidden', 'toString', '__proto__', 'ping'])
    assert.equal((await dispatch(request({ values: [] }, method))).error.code, 'UNSUPPORTED_METHOD')
  const inherited = Object.create({ sum: () => 1 })
  assert.equal((await createBridgeDispatcher(contract, inherited)(request({ values: [] }))).error.code, 'UNSUPPORTED_METHOD')
  assert.deepEqual(getRegisteredCapabilities(contract, { sum: () => 1 }), ['sum'])
})

test('dispatcher enforces the v1 envelope, exact envelope keys, and request size', async () => {
  const dispatch = createBridgeDispatcher(contract, { sum: () => 1 })
  for (const invalid of [
    null,
    [],
    {},
    { ...request({ values: [] }), protocolVersion: 2 },
    { ...request({ values: [] }), callbackId: 'unsafe id' },
    { ...request({ values: [] }), extra: true },
    { ...request({ values: [1] }), params: { values: ['x'.repeat(33000)] } },
  ])
    assert.equal((await dispatch(invalid)).error.code, 'INVALID_REQUEST')
})

test('dispatcher validates inputs and outputs and hides unexpected handler details', async () => {
  const dispatch = createBridgeDispatcher(contract, { sum: () => 'invalid' })
  assert.equal((await dispatch(request({ values: ['3'] }))).error.code, 'INVALID_PARAMS')
  assert.equal((await dispatch(request({ values: [] }))).error.code, 'INVALID_RESPONSE')
  const throws = createBridgeDispatcher(contract, { sum: () => { throw new Error('secret') } })
  const response = await throws(request({ values: [] }))
  assert.equal(response.error.code, 'NATIVE_ERROR')
  assert.doesNotMatch(response.error.message, /secret/)
})

test('createCompatDispatcher handles both unversioned notifications/calls and v1 envelopes', async () => {
  const dispatch = createCompatDispatcher(contract, {
    sum: ({ values }) => values.reduce((a, b) => a + b, 0),
    ping: () => undefined,
  })
  assert.deepEqual(await dispatch({ method: 'ping', params: {} }), { success: true })
  assert.deepEqual(await dispatch({ method: 'sum', params: { values: [4, 6] }, callbackId: 'legacy_1' }), {
    success: true,
    data: 10,
    callbackId: 'legacy_1',
  })
  assert.deepEqual(await dispatch(request({ values: [1, 2] })), {
    success: true,
    data: 3,
    callbackId: 'test_1',
  })
  const errDispatch = createCompatDispatcher(contract, {
    ping: () => { throw new BridgeError('DENIED', 'Not permitted') },
  })
  assert.deepEqual(await errDispatch({ method: 'ping', params: {} }), {
    success: false,
    error: 'Not permitted',
  })
})

test('number, string, nullable, union, and refine schemas enforce strict runtime constraints', () => {
  const integer = schema.number({ min: 0, max: 10, integer: true })
  for (const value of [0, 5, 10]) assert.equal(integer.is(value), true)
  for (const value of [-1, 11, 2.5, NaN, Infinity, '1']) assert.equal(integer.is(value), false)
  assert.equal(schema.boolean().is(false), true)
  assert.equal(schema.boolean().is(0), false)

  const nonEmpty = schema.string(8, { minLength: 2 })
  assert.equal(nonEmpty.is('ok'), true)
  assert.equal(nonEmpty.is('a'), false)
  assert.equal(nonEmpty.is('123456789'), false)

  const nullableText = schema.nullable(schema.string())
  assert.equal(nullableText.is(null), true)
  assert.equal(nullableText.is('hi'), true)
  assert.equal(nullableText.is(undefined), false)

  const route = schema.union([
    schema.object({ type: schema.literal('local'), name: schema.string() }),
    schema.object({ type: schema.literal('remote'), url: schema.httpUrl() }),
  ])
  assert.equal(route.is({ type: 'local', name: 'settings' }), true)
  assert.equal(route.is({ type: 'remote', url: 'https://example.com/docs' }), true)
  assert.equal(route.is({ type: 'remote', url: 'javascript:alert(1)' }), false)
  assert.equal(route.is({ type: 'local', name: 'settings', url: 'https://example.com' }), false)

  const even = schema.refine(schema.number({ integer: true }), n => n % 2 === 0)
  assert.equal(even.is(4), true)
  assert.equal(even.is(3), false)
})

test('normalizeHttpUrl validates strict external HTTP(S) destinations', () => {
  assert.equal(normalizeHttpUrl('https://example.com/path?x=1#top'), 'https://example.com/path?x=1#top')
  assert.equal(normalizeHttpUrl('HTTP://EXAMPLE.COM:80'), 'http://example.com/')
  for (const bad of [
    '',
    '/relative',
    '//example.com',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'https://user:pass@example.com',
    'https://example.com\\evil',
    ' https://example.com',
  ])
    assert.equal(normalizeHttpUrl(bad), null)
})

test('record, exact object, and array schemas reject prototype pollution and sparse arrays', () => {
  const record = schema.record(schema.number(), 2)
  assert.equal(record.is({ a: 1, b: 2 }), true)
  for (const value of [{ a: '1' }, { a: 1, b: 2, c: 3 }, [], new Date()]) assert.equal(record.is(value), false)

  const object = schema.object({ name: schema.string(), enabled: schema.optional(schema.boolean()) })
  assert.equal(object.is({ name: 'sample' }), true)
  assert.equal(object.is({ name: 'sample', unexpected: 1 }), false)
  assert.equal(object.is(Object.create({ name: 'inherited' })), false)

  const strings = schema.array(schema.string())
  assert.equal(strings.is(new Array(1)), false)
  const withHole = ['first', 'second', 'third']
  delete withHole[1]
  assert.equal(strings.is(withHole), false)
  assert.equal(strings.is(['first', 'second']), true)

  const pageParams = schema.object({ page: schema.string() })
  const original = Object.getOwnPropertyDescriptor(Object.prototype, 'page')
  try {
    Object.defineProperty(Object.prototype, 'page', { value: 'injected', configurable: true })
    assert.equal(pageParams.is({}), false)
    assert.equal(pageParams.is({ page: 'home' }), true)
    assert.equal(pageParams.is(Object.create(null)), false)
  }
  finally {
    if (original) Object.defineProperty(Object.prototype, 'page', original)
    else delete Object.prototype.page
  }
})

test('JSON schema rejects cycles, sparse arrays, nonfinite and non-JSON values', () => {
  const json = schema.json()
  const circular = {}; circular.self = circular
  for (const value of [undefined, NaN, Infinity, () => {}, new Date(), circular, [undefined], Array(1)])
    assert.equal(json.is(value), false)
  for (const value of [null, false, 1, 'text', [1, { a: true }], { values: [] }]) assert.equal(json.is(value), true)
  const shared = { a: 1 }
  assert.equal(json.is({ left: shared, right: shared }), true)
  assert.equal(schema.optional(json).is(undefined), true)
})

test('offline bundle manifest creation and capability verification work end to end', () => {
  const manifest = createBundleManifest(contract, {
    name: 'demo-offline-bundle',
    version: '1.0.0',
    optionalMethods: ['ping'],
    checksum: 'sha256-demo',
  })
  assert.deepEqual(manifest.capabilities, { required: ['sum'], optional: ['ping'] })
  assert.deepEqual(verifyBundleCompatibility(manifest, ['sum']), {
    compatible: true,
    missingRequired: [],
    unsupportedOptional: ['ping'],
  })
  assert.deepEqual(verifyBundleCompatibility(manifest, []), {
    compatible: false,
    missingRequired: ['sum'],
    unsupportedOptional: ['ping'],
  })
})

test('CommonJS build can be loaded via require()', () => {
  const require = createRequire(import.meta.url)
  const cjs = require('../dist/cjs/index.js')
  assert.equal(typeof cjs.createHostBridge, 'function')
  assert.equal(typeof cjs.createBridgeDispatcher, 'function')
  assert.equal(typeof cjs.defineContract, 'function')
})
