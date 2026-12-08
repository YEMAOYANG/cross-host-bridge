import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgeError, createActivityBridge, createActivityDispatcher } from 'cross-host-bridge/activity'

const hostInfo = { platform: 'electron', appVersion: '1.0.0', bridgeVersion: 1,
  capabilities: ['getToken', 'getHostInfo', 'openPage', 'closeWebView'] }

test('activity entry completes page-to-host calls without a separately imported contract', async t => {
  const opened = []
  let closed = 0
  const dispatch = createActivityDispatcher({
    getToken: () => ({ token: 'test-token' }),
    getHostInfo: () => hostInfo,
    openPage: params => { opened.push(params); return { accepted: true } },
    closeWebView: () => { closed++; return { accepted: true } },
  })
  const bridge = createActivityBridge({ window: { hostBridge: { invoke: dispatch } } })
  t.after(() => bridge.dispose())

  assert.deepEqual(await bridge.call('getHostInfo', {}), hostInfo)
  assert.deepEqual(await bridge.getToken(), { token: 'test-token' })
  assert.equal(await bridge.openPage('membership'), undefined)
  assert.equal(await bridge.openPage('bindPhone'), undefined)
  assert.equal(await bridge.openPage('realNameVerify'), undefined)
  assert.equal(await bridge.openPage('appStoreRating'), undefined)
  assert.deepEqual(opened, [{ page: 'membership' }, { page: 'bindPhone' }, { page: 'realNameVerify' }, { page: 'appStoreRating' }])
  assert.deepEqual(await bridge.call('closeWebView', {}), { accepted: true })
  assert.equal(closed, 1)
})

test('activity entry rejects invalid page targets before invoking host business code', async t => {
  let calls = 0
  const dispatch = createActivityDispatcher({
    getToken: () => ({ token: '' }),
    getHostInfo: () => hostInfo,
    openPage: () => { calls++; return { accepted: true } },
    closeWebView: () => ({ accepted: true }),
  })
  const bridge = createActivityBridge({ window: { hostBridge: { invoke: dispatch } } })
  t.after(() => bridge.dispose())

  await assert.rejects(bridge.call('openPage', { page: 'unregistered' }),
    error => error instanceof BridgeError && error.code === 'INVALID_PARAMS')
  const response = await dispatch({ protocolVersion: 1, callbackId: 'invalid_page',
    method: 'openPage', params: { page: 'unregistered' } })
  assert.equal(response.success, false)
  assert.equal(response.error.code, 'INVALID_PARAMS')
  for (const page of ['bindPhone', 'realNameVerify', 'appStoreRating']) {
    const invalid = await dispatch({
      protocolVersion: 1,
      callbackId: 'identity_params',
      method: 'openPage',
      params: { page, url: 'https://example.com' },
    })
    assert.equal(invalid.success, false)
    assert.equal(invalid.error.code, 'INVALID_PARAMS')
  }
  assert.equal(calls, 0)
})

test('activity entry releases pending native callbacks and rejects further calls', async () => {
  let sends = 0
  const previous = () => {}
  const target = { __handleNativeCallback: previous, Android: { callNative() { sends++ } } }
  const bridge = createActivityBridge({ window: target })
  const pending = assert.rejects(bridge.call('closeWebView', {}),
    error => error instanceof BridgeError && error.code === 'BRIDGE_DISPOSED')
  bridge.dispose()
  await pending
  assert.equal(target.__handleNativeCallback, previous)
  await assert.rejects(bridge.call('closeWebView', {}), { code: 'BRIDGE_DISPOSED' })
  assert.equal(sends, 1)
})
