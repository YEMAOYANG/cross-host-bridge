import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgeError, createActivityBridge, createActivityDispatcher } from 'cross-host-bridge/activity'

const response = (token, callbackId) => ({ success: true, data: { token }, ...(callbackId ? { callbackId } : {}) })
const handlers = getToken => ({
  getToken,
  getHostInfo: () => ({ platform: 'electron', appVersion: '1', bridgeVersion: 1, capabilities: ['getToken'] }),
  openPage() {},
  closeWebView() {},
})
function client(t, target, options = {}) {
  const bridge = createActivityBridge({ window: target, readyTimeoutMs: 0, timeoutMs: 200, ...options })
  t.after(() => bridge.dispose())
  return bridge
}
function assertTokenRequest(request) {
  assert.deepEqual(Object.keys(request).sort(), ['callbackId', 'method', 'params'])
  assert.equal(request.method, 'getToken')
  assert.deepEqual(request.params, {})
  assert.match(request.callbackId, /^ddbridge_[a-z0-9]+_[a-z0-9]+$/)
}

for (const platform of ['ios', 'android']) {
  for (const dedicated of [true, false]) {
    test(`${platform} ${dedicated ? 'getToken' : 'generic'} entry receives an unversioned token query and answers via callback`, async t => {
      const target = {}
      let fallbackCalls = 0
      let sent
      const receive = request => {
        sent = request
        queueMicrotask(() => target.__handleNativeCallback(request.callbackId, response('native-test-token', request.callbackId)))
      }
      if (platform === 'ios') {
        target.webkit = { messageHandlers: { NativeBridge: { postMessage: dedicated ? () => { fallbackCalls++ } : receive } } }
        if (dedicated) target.webkit.messageHandlers.getToken = { postMessage: receive }
      }
      else {
        target.Android = { callNative: dedicated ? () => { fallbackCalls++ } : text => receive(JSON.parse(text)) }
        if (dedicated) target.Android.getToken = text => receive(JSON.parse(text))
      }
      assert.deepEqual(await client(t, target).call('getToken', {}), { token: 'native-test-token' })
      assertTokenRequest(sent)
      assert.equal(fallbackCalls, 0)
    })
  }
}

test('Android getToken also accepts an existing synchronous JSON callback envelope', async t => {
  const target = { Android: { getToken(text) {
    const request = JSON.parse(text)
    assertTokenRequest(request)
    return JSON.stringify(response('android-test-token', request.callbackId))
  } } }
  assert.deepEqual(await client(t, target).call('getToken', {}), { token: 'android-test-token' })
})

test('Electron getToken queries the current value for every call, including logout', async t => {
  let token = 'first-test-token'
  const sent = []
  const dispatch = createActivityDispatcher(handlers(() => ({ token })))
  const target = { ddjsqHost: { invoke(request) { sent.push(request); return dispatch(request) } } }
  const bridge = client(t, target)
  assert.deepEqual(await bridge.call('getToken', {}), { token: 'first-test-token' })
  token = 'updated-test-token'
  assert.deepEqual(await bridge.call('getToken', {}), { token: 'updated-test-token' })
  token = ''
  assert.deepEqual(await bridge.call('getToken', {}), { token: '' })
  sent.forEach(assertTokenRequest)
  assert.equal(new Set(sent.map(request => request.callbackId)).size, 3)
})

test('getToken permits an empty token and the documented maximum string length', async t => {
  let token = ''
  const bridge = client(t, { hostBridge: { invoke: request => response(token, request.callbackId) } })
  assert.deepEqual(await bridge.call('getToken', {}), { token: '' })
  token = 'x'.repeat(16384)
  assert.deepEqual(await bridge.call('getToken', {}), { token })
})

test('getToken rejects missing, wrongly named, extra or oversized result fields without including token values in errors', async t => {
  let data
  const bridge = client(t, { hostBridge: { invoke: () => ({ success: true, data }) } })
  for (const invalid of [
    undefined, null, [], 'PRIVATE_TOKEN', {}, { token: null }, { token: 12 },
    { accessToken: 'PRIVATE_TOKEN' }, { token: 'PRIVATE_TOKEN', refreshToken: 'PRIVATE_REFRESH_TOKEN' },
    { token: 'PRIVATE_TOKEN', error: 'private detail' }, { token: 'x'.repeat(16385) },
  ]) {
    data = invalid
    await assert.rejects(bridge.call('getToken', {}), error => {
      assert.equal(error.code, 'INVALID_RESPONSE')
      assert.doesNotMatch(error.message, /PRIVATE|private detail/)
      return true
    })
  }
})

test('getToken rejects non-empty parameters before sending a request', async t => {
  let sends = 0
  const bridge = client(t, { hostBridge: { invoke() { sends++; return response('test-token') } } })
  for (const params of [undefined, null, [], { token: 'test-token' }, { refresh: true }])
    await assert.rejects(bridge.call('getToken', params), { code: 'INVALID_PARAMS' })
  assert.equal(sends, 0)
})

test('simultaneous token callbacks are correlated even when the host answers out of order', async t => {
  const sent = []
  const target = { Android: { callNative(text) { sent.push(JSON.parse(text)) } } }
  const bridge = client(t, target)
  const first = bridge.call('getToken', {})
  const second = bridge.call('getToken', {})
  target.__handleNativeCallback('ddbridge_unknown_callback', response('unrelated-test-token'))
  target.__handleNativeCallback(sent[1].callbackId, response('second-test-token', sent[1].callbackId))
  target.__handleNativeCallback(sent[0].callbackId, response('first-test-token', sent[0].callbackId))
  assert.deepEqual(await Promise.all([first, second]), [{ token: 'first-test-token' }, { token: 'second-test-token' }])
})

test('getToken refuses a response carrying another callback id and preserves explicit native failures', async t => {
  let result = response('wrong-test-token', 'different_request')
  const target = { webkit: { messageHandlers: { getToken: { postMessage(request) {
    queueMicrotask(() => target.__handleNativeCallback(request.callbackId, result))
  } } } } }
  const bridge = client(t, target)
  await assert.rejects(bridge.call('getToken', {}), { code: 'INVALID_RESPONSE' })
  result = { success: false, error: '无法读取登录状态' }
  await assert.rejects(bridge.call('getToken', {}), { code: 'NATIVE_ERROR', message: '无法读取登录状态' })
})

test('getToken timeout, missing native implementation and dispose reject instead of returning a token', async t => {
  await assert.rejects(client(t, { Android: { openPage() {} } }).call('getToken', {}), { code: 'UNSUPPORTED_METHOD' })
  const target = { Android: { getToken() {} } }
  await assert.rejects(client(t, target, { timeoutMs: 10 }).call('getToken', {}), { code: 'TIMEOUT' })
  const bridge = client(t, target)
  const pending = assert.rejects(bridge.call('getToken', {}), { code: 'BRIDGE_DISPOSED' })
  bridge.dispose()
  await pending
})

test('dispatcher validates getToken results and retains both website and v1 response formats', async () => {
  let tokenResult = { token: 'test-token' }
  let reads = 0
  const dispatch = createActivityDispatcher(handlers(() => { reads++; return tokenResult }))
  const query = { method: 'getToken', params: {}, callbackId: 'token_query' }
  for (const request of [query, { ...query, protocolVersion: 1 }])
    assert.deepEqual(await dispatch(request), response('test-token', 'token_query'))
  for (const data of [undefined, {}, { token: 2 }, { token: 'x'.repeat(16385) }, { token: 'PRIVATE_TOKEN', extra: true }]) {
    tokenResult = data
    const legacy = await dispatch(query)
    assert.equal(legacy.success, false)
    assert.equal(typeof legacy.error, 'string')
    assert.doesNotMatch(JSON.stringify(legacy), /PRIVATE_TOKEN/)
    const versioned = await dispatch({ ...query, protocolVersion: 1 })
    assert.equal(versioned.error.code, 'INVALID_RESPONSE')
  }
  const readsBeforeInvalidParams = reads
  assert.equal((await dispatch({ ...query, params: { token: 'unexpected' } })).success, false)
  assert.equal(reads, readsBeforeInvalidParams)
  const failure = createActivityDispatcher(handlers(() => { throw new BridgeError('AUTH_UNAVAILABLE', '登录状态暂不可用') }))
  assert.deepEqual(await failure(query), { success: false, callbackId: 'token_query', error: '登录状态暂不可用' })
})
