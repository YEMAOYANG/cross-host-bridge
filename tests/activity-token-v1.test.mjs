import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHostBridge } from 'cross-host-bridge/client'
import { activityContract, createActivityDispatcher } from 'cross-host-bridge/activity'

// Only synthetic values. The v1 client must preserve the same result contract
// as the activity entry while retaining its versioned request envelope.
for (const platform of ['ios', 'android']) {
  test(`${platform} v1 getToken completes correlated native callbacks for empty, ordinary and maximum-length tokens`, async t => {
    let token = ''
    const requests = []
    const target = {}
    const dispatch = createActivityDispatcher({ getToken: () => ({ token }) })
    const receive = request => {
      requests.push(request)
      void dispatch(request).then(response => {
        target.__handleNativeCallback(request.callbackId, response)
      })
    }
    if (platform === 'ios')
      target.webkit = { messageHandlers: { NativeBridge: { postMessage: receive } } }
    else
      target.Android = { callNative: text => receive(JSON.parse(text)) }
    const bridge = createHostBridge(activityContract, { window: target, readyTimeoutMs: 0, timeoutMs: 200 })
    t.after(() => bridge.dispose())

    for (const value of ['', 'synthetic-v1-token', 'x'.repeat(16384)]) {
      token = value
      assert.deepEqual(await bridge.call('getToken', {}), { token: value })
    }
    assert.equal(new Set(requests.map(request => request.callbackId)).size, 3)
    for (const request of requests) {
      assert.deepEqual(Object.keys(request).sort(), ['callbackId', 'method', 'params', 'protocolVersion'])
      assert.equal(request.protocolVersion, 1)
      assert.equal(request.method, 'getToken')
      assert.deepEqual(request.params, {})
      assert.match(request.callbackId, /^ddbridge_/)
    }
  })
}

test('v1 getToken rejects extra params at both client and host before reading any token', async t => {
  let sends = 0
  let reads = 0
  const dispatch = createActivityDispatcher({ getToken: () => { reads++; return { token: 'synthetic-v1-token' } } })
  const bridge = createHostBridge(activityContract, { window: { hostBridge: { invoke(request) { sends++; return dispatch(request) } } } })
  t.after(() => bridge.dispose())
  for (const params of [{ extra: true }, { token: 'synthetic-input-token' }, { refresh: true }]) {
    await assert.rejects(bridge.call('getToken', params), { code: 'INVALID_PARAMS' })
    const response = await dispatch({ protocolVersion: 1, callbackId: 'token_invalid_params', method: 'getToken', params })
    assert.equal(response.success, false)
    assert.equal(response.error.code, 'INVALID_PARAMS')
  }
  assert.equal(sends, 0)
  assert.equal(reads, 0)
})
