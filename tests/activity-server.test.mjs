import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createBridgeDispatcher } from 'cross-host-bridge/server'
import { activityContract } from 'cross-host-bridge/activity'
import { BridgeError } from 'cross-host-bridge/core'

const accepted = { accepted: true }
const hostInfo = { platform: 'electron', appVersion: '1.0.0', bridgeVersion: 1, capabilities: ['getToken', 'getHostInfo', 'openPage', 'closeWebView'] }
const request = (overrides = {}) => ({ protocolVersion: 1, method: 'openPage', params: { page: 'accelerator' }, callbackId: 'request_1', ...overrides })
const handlers = (overrides = {}) => ({ getToken: () => ({ token: '' }), getHostInfo: () => hostInfo, openPage: () => accepted, closeWebView: () => accepted, ...overrides })
function assertFailure(response, code) {
  assert.equal(response.success, false)
  assert.equal(response.error.code, code)
  assert.equal(typeof response.error.message, 'string')
  assert.equal('stack' in response, false)
}

test('dispatcher validates a request, executes the handler and echoes callbackId', async () => {
  let received
  const dispatch = createBridgeDispatcher(activityContract, handlers({ openPage: async params => { received = params; return accepted } }))
  assert.deepEqual(await dispatch(request()), { success: true, data: accepted, callbackId: 'request_1' })
  assert.deepEqual(received, { page: 'accelerator' })
  assert.deepEqual(await dispatch(request({ method: 'getHostInfo', params: {} })), { success: true, data: hostInfo, callbackId: 'request_1' })
})

test('dispatcher refuses malformed envelopes and invalid protocol versions', async () => {
  const dispatch = createBridgeDispatcher(activityContract, handlers())
  for (const value of [undefined, null, [], 'JSON is parsed by the host', new Date(), {}, request({ protocolVersion: 2 }), request({ method: 3 }), request({ callbackId: undefined }), request({ callbackId: '' }), request({ callbackId: "x');evil();//" }), request({ callbackId: 'x'.repeat(161) }), Object.create(request())])
    assertFailure(await dispatch(value), 'INVALID_REQUEST')
})

test('dispatcher rejects unknown/prototype method names without calling a handler', async () => {
  let calls = 0
  const dispatch = createBridgeDispatcher(activityContract, handlers({ openPage() { calls++; return accepted } }))
  for (const method of ['missing', 'constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const response = await dispatch(request({ method }))
    assertFailure(response, 'UNSUPPORTED_METHOD')
    assert.equal(response.callbackId, 'request_1')
  }
  assert.equal(calls, 0)
})

test('dispatcher requires an own handler and rejects inherited or absent implementations', async () => {
  for (const registry of [{}, Object.create(handlers())])
    assertFailure(await createBridgeDispatcher(activityContract, registry)(request()), 'UNSUPPORTED_METHOD')
})

test('dispatcher validates nested parameters and strict object fields', async () => {
  let calls = 0
  const dispatch = createBridgeDispatcher(activityContract, handlers({ openPage() { calls++; return accepted } }))
  for (const params of [undefined, null, [], {}, { page: 'accelerate' }, { page: 'accelerator', token: 'not allowed' }, { page: 'membership', params: { source: 12 } }, { page: 'accelerator', params: { source: 'x'.repeat(65) } }])
    assertFailure(await dispatch(request({ params })), 'INVALID_PARAMS')
  assert.equal(calls, 0)
})

test('dispatcher rejects non-serializable and oversized request envelopes', async () => {
  const dispatch = createBridgeDispatcher(activityContract, handlers())
  const circular = request()
  circular.self = circular
  assertFailure(await dispatch(circular), 'INVALID_REQUEST')
  assertFailure(await dispatch(request({ padding: 'x'.repeat(32768) })), 'INVALID_REQUEST')
})

test('dispatcher accepts a null-prototype plain request', async () => {
  const dispatch = createBridgeDispatcher(activityContract, handlers())
  const value = Object.assign(Object.create(null), request())
  assert.equal((await dispatch(value)).success, true)
})

test('dispatcher rejects non-JSON activity handler results', async () => {
  const circular = {}
  circular.self = circular
  for (const result of [NaN, Infinity, () => {}, Symbol('invalid'), new Date(), circular]) {
    const dispatch = createBridgeDispatcher(activityContract, handlers({ openPage: () => result }))
    assertFailure(await dispatch(request()), 'INVALID_RESPONSE')
  }
})

test('dispatcher masks unexpected host exceptions instead of sending internals to H5', async () => {
  for (const error of [new Error('SECRET_DB_PASSWORD'), { message: 'SECRET_FILE_PATH', stack: 'SECRET_STACK' }, 'SECRET_INTERNAL']) {
    const dispatch = createBridgeDispatcher(activityContract, handlers({ openPage() { throw error } }))
    const response = await dispatch(request())
    assertFailure(response, 'NATIVE_ERROR')
    assert.doesNotMatch(JSON.stringify(response), /SECRET/)
    assert.deepEqual(Object.keys(response.error).sort(), ['code', 'message'])
  }
})

test('dispatcher preserves explicitly safe BridgeError codes and messages', async () => {
  const dispatch = createBridgeDispatcher(activityContract, handlers({ openPage() { throw new BridgeError('LOGIN_REQUIRED', '请先登录') } }))
  assert.deepEqual(await dispatch(request()), {
    success: false, callbackId: 'request_1', error: { code: 'LOGIN_REQUIRED', message: '请先登录' },
  })
})
