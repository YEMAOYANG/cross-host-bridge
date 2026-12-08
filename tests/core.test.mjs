import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defineContract, defineMethod, schema } from '../dist/core.js'
import { createBridgeDispatcher } from '../dist/server.js'

const contract = defineContract({
  sum: defineMethod({ params: schema.object({ values: schema.array(schema.number()) }), result: schema.number() }),
})
const request = (params, method = 'sum') => ({ protocolVersion: 1, method, params, callbackId: 'test_1' })

test('custom registered methods dispatch without changing the transport package', async () => {
  const dispatch = createBridgeDispatcher(contract, { sum: ({ values }) => values.reduce((a, b) => a + b, 0) })
  assert.deepEqual(await dispatch(request({ values: [2, 3] })), { success: true, data: 5, callbackId: 'test_1' })
  assert.equal(Object.isFrozen(contract), true)
})

test('dispatcher rejects unknown, inherited, and missing handler registrations', async () => {
  const dispatch = createBridgeDispatcher(contract, { sum: () => 1, hidden: () => 2 })
  for (const method of ['hidden', 'toString', '__proto__'])
    assert.equal((await dispatch(request({ values: [] }, method))).error.code, 'UNSUPPORTED_METHOD')
  const inherited = Object.create({ sum: () => 1 })
  assert.equal((await createBridgeDispatcher(contract, inherited)(request({ values: [] }))).error.code, 'UNSUPPORTED_METHOD')
})

test('dispatcher enforces the v1 envelope and request size', async () => {
  const dispatch = createBridgeDispatcher(contract, { sum: () => 1 })
  for (const invalid of [null, [], {}, { ...request({ values: [] }), protocolVersion: 2 },
    { ...request({ values: [] }), callbackId: 'unsafe id' },
    { ...request({ values: [] }), extra: 'x'.repeat(33000) }])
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

test('number and boolean schemas enforce finite values and declared bounds', () => {
  const integer = schema.number({ min: 0, max: 10, integer: true })
  for (const value of [0, 5, 10]) assert.equal(integer.is(value), true)
  for (const value of [-1, 11, 2.5, NaN, Infinity, '1']) assert.equal(integer.is(value), false)
  assert.equal(schema.boolean().is(false), true)
  assert.equal(schema.boolean().is(0), false)
})

test('record and exact object schemas preserve runtime validation', () => {
  const record = schema.record(schema.number(), 2)
  assert.equal(record.is({ a: 1, b: 2 }), true)
  for (const value of [{ a: '1' }, { a: 1, b: 2, c: 3 }, [], new Date()]) assert.equal(record.is(value), false)
  const object = schema.object({ name: schema.string(), enabled: schema.optional(schema.boolean()) })
  assert.equal(object.is({ name: 'sample' }), true)
  assert.equal(object.is({ name: 'sample', unexpected: 1 }), false)
  assert.equal(object.is(Object.create({ name: 'inherited' })), false)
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
