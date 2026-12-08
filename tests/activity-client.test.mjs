import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createHostBridge, BridgeError } from 'cross-host-bridge/client'
import { activityContract } from 'cross-host-bridge/activity'

const accepted = { accepted: true }
const success = (data = accepted, callbackId) => ({ success: true, data, ...(callbackId ? { callbackId } : {}) })
function bridge(t, target, options = {}) {
  const instance = createHostBridge(activityContract, { window: target, timeoutMs: 200, readyTimeoutMs: 0, ...options })
  t.after(() => instance.dispose())
  return instance
}
function rejectsCode(promise, code) {
  return assert.rejects(promise, error => error instanceof BridgeError && error.code === code)
}

// Each test receives its own fake WebView global: no actual native APIs or UA spoofing.
test('Electron invoke receives the versioned request and resolves validated data', async (t) => {
  let request
  const target = { ddjsqHost: { async invoke(value) { request = value; return success(accepted, value.callbackId) } } }
  const client = bridge(t, target)
  assert.deepEqual(await client.call('openPage', { page: 'accelerator' }), accepted)
  assert.deepEqual(Object.keys(request).sort(), ['callbackId', 'method', 'params', 'protocolVersion'])
  assert.equal(request.protocolVersion, 1)
  assert.equal(request.method, 'openPage')
  assert.match(request.callbackId, /^ddbridge_[a-z0-9]+_[a-z0-9]+$/)
})

test('Electron returns structured failures and preserves legacy string errors', async (t) => {
  const target = { ddjsqHost: { invoke: async () => ({ success: false, error: { code: 'LOGIN_REQUIRED', message: '请先登录' } }) } }
  const client = bridge(t, target)
  await assert.rejects(client.call('openPage', { page: 'membership' }), { code: 'LOGIN_REQUIRED', message: '请先登录' })
  target.ddjsqHost.invoke = async () => JSON.stringify({ success: false, error: '旧版原生错误' })
  await assert.rejects(client.call('closeWebView', {}), { code: 'NATIVE_ERROR', message: '旧版原生错误' })
})

test('Electron transport exceptions and rejected promises do not expose host internals', async (t) => {
  const target = { ddjsqHost: { invoke() { throw new Error('SECRET_PATH_AND_TOKEN') } } }
  const client = bridge(t, target)
  for (const invoke of [target.ddjsqHost.invoke, async () => { throw new Error('SECRET_PATH_AND_TOKEN') }]) {
    target.ddjsqHost.invoke = invoke
    await assert.rejects(client.call('closeWebView', {}), error => {
      assert.equal(error.code, 'NATIVE_ERROR')
      assert.doesNotMatch(error.message, /SECRET/)
      return true
    })
  }
})

test('Electron rejects a response belonging to a different callbackId', async (t) => {
  const client = bridge(t, { ddjsqHost: { invoke: async () => success(accepted, 'wrong_request') } })
  await rejectsCode(client.call('closeWebView', {}), 'INVALID_RESPONSE')
})

test('iOS prefers the method handler and completes through the global callback', async (t) => {
  let fallbackCalls = 0
  const target = { webkit: { messageHandlers: {
    openPage: { postMessage(request) { target.__handleNativeCallback(request.callbackId, success()) } },
    NativeBridge: { postMessage() { fallbackCalls++ } },
  } } }
  const client = bridge(t, target)
  assert.deepEqual(await client.call('openPage', { page: 'accelerator' }), accepted)
  assert.equal(fallbackCalls, 0)
})

test('iOS NativeBridge fallback accepts an asynchronous JSON callback', async (t) => {
  let request
  const target = { webkit: { messageHandlers: { NativeBridge: { postMessage(value) {
    request = value
    queueMicrotask(() => target.__handleNativeCallback(value.callbackId, JSON.stringify(success())))
  } } } } }
  const client = bridge(t, target)
  assert.deepEqual(await client.call('closeWebView', {}), accepted)
  assert.equal(request.method, 'closeWebView')
})

test('iOS falls back to NativeBridge when a method handler has no callable postMessage', async (t) => {
  for (const methodHandler of [{}, { postMessage: true }]) {
    const target = { webkit: { messageHandlers: {
      closeWebView: methodHandler,
      NativeBridge: { postMessage(request) { target.__handleNativeCallback(request.callbackId, success()) } },
    } } }
    assert.deepEqual(await bridge(t, target).call('closeWebView', {}), accepted)
  }
})

for (const platform of ['ios', 'android']) {
  test(`${platform} generic entry handles all activity methods through v1 with correlated callbacks`, async (t) => {
    const requests = []
    const hostInfo = { platform, appVersion: '1.0.0', bridgeVersion: 1, capabilities: ['getToken', 'getHostInfo', 'openPage', 'closeWebView'] }
    const target = {}
    const receive = (request) => {
      requests.push(request)
      queueMicrotask(() => target.__handleNativeCallback(
        request.callbackId,
        success(request.method === 'getHostInfo' ? hostInfo : request.method === 'getToken' ? { token: 'test-token' } : accepted, request.callbackId),
      ))
    }
    if (platform === 'ios')
      target.webkit = { messageHandlers: { NativeBridge: { postMessage: receive } } }
    else
      target.Android = { callNative: text => receive(JSON.parse(text)) }
    const client = bridge(t, target)
    assert.deepEqual(await client.call('getHostInfo', {}), hostInfo)
    assert.deepEqual(await client.call('getToken', {}), { token: 'test-token' })
    for (const page of ['accelerator', 'membership']) {
      const params = { page }
      assert.deepEqual(await client.call('openPage', params), accepted)
      assert.deepEqual(requests.at(-1).params, params)
    }
    assert.deepEqual(await client.call('closeWebView', {}), accepted)
    assert.deepEqual(requests.map(request => request.method), ['getHostInfo', 'getToken', 'openPage', 'openPage', 'closeWebView'])
    assert.equal(new Set(requests.map(request => request.callbackId)).size, 5)
    for (const request of requests) assert.equal(request.protocolVersion, 1)
  })

  test(`${platform} rejects invalid host info and propagates native business failures`, async (t) => {
    const target = {}
    let response
    const receive = request => queueMicrotask(() => target.__handleNativeCallback(request.callbackId, response))
    if (platform === 'ios')
      target.webkit = { messageHandlers: { NativeBridge: { postMessage: receive } } }
    else
      target.Android = { callNative: text => receive(JSON.parse(text)) }
    const client = bridge(t, target)
    const hostInfo = { platform, appVersion: '1.0.0', bridgeVersion: 1, capabilities: ['getHostInfo'] }
    for (const invalid of [
      { ...hostInfo, platform: 'browser' },
      { ...hostInfo, bridgeVersion: true },
      { ...hostInfo, appVersion: 'v'.repeat(65) },
      { ...hostInfo, capabilities: new Array(101).fill('openPage') },
      { ...hostInfo, capabilities: ['x'.repeat(65)] },
    ]) {
      response = success(invalid)
      await rejectsCode(client.call('getHostInfo', {}), 'INVALID_RESPONSE')
    }
    response = { success: false, error: { code: 'UNSUPPORTED_METHOD', message: '当前客户端未提供会员页' } }
    await assert.rejects(client.call('openPage', { page: 'membership' }), response.error)
    response = success(accepted, 'another_request')
    await rejectsCode(client.call('closeWebView', {}), 'INVALID_RESPONSE')
  })
}

for (const handlerName of ['openPage', 'callNative']) {
  test(`Android ${handlerName} parses synchronous JSON results with the correct receiver`, async (t) => {
    let request
    const android = { [handlerName](text) {
      assert.equal(this, android)
      assert.equal(typeof text, 'string')
      request = JSON.parse(text)
      return JSON.stringify(success(accepted, request.callbackId))
    } }
    const client = bridge(t, { Android: android })
    assert.deepEqual(await client.call('openPage', { page: 'membership' }), accepted)
    assert.equal(request.protocolVersion, 1)
  })

  test(`Android ${handlerName} supports asynchronous native callbacks`, async (t) => {
    const target = { Android: { [handlerName](text) {
      const request = JSON.parse(text)
      queueMicrotask(() => target.__handleNativeCallback(request.callbackId, success()))
      return undefined
    } } }
    const client = bridge(t, target)
    assert.deepEqual(await client.call('openPage', { page: 'accelerator' }), accepted)
  })
}

test('Android method handler wins over callNative and permits an object result', async (t) => {
  let fallback = 0
  const client = bridge(t, { Android: { openPage: () => success(), callNative() { fallback++; return success() } } })
  assert.deepEqual(await client.call('openPage', { page: 'accelerator' }), accepted)
  assert.equal(fallback, 0)
})

test('native double callback plus synchronous result settles only the first outcome', async (t) => {
  let request
  let previousCalls = 0
  const target = {
    __handleNativeCallback() { previousCalls++ },
    Android: { callNative(text) {
      request = JSON.parse(text)
      target.__handleNativeCallback(request.callbackId, success())
      target.__handleNativeCallback(request.callbackId, { success: false, error: 'second callback' })
      return JSON.stringify({ success: false, error: 'sync duplicate' })
    } },
  }
  const client = bridge(t, target)
  let resolutions = 0
  assert.deepEqual(await client.call('closeWebView', {}).then(value => { resolutions++; return value }), accepted)
  target.__handleNativeCallback(request.callbackId, success())
  await delay(5)
  assert.equal(resolutions, 1)
  assert.equal(previousCalls, 0, 'expired SDK callbacks must not be forwarded to a legacy handler')
})

test('multiple bridge instances share the callback hub and restore the legacy callback only after the last dispose', async (t) => {
  const requests = []
  const legacyCalls = []
  const previous = (...args) => legacyCalls.push(args)
  const target = { __handleNativeCallback: previous, Android: { callNative(text) { requests.push(JSON.parse(text)) } } }
  const first = bridge(t, target)
  const listener = target.__handleNativeCallback
  const second = bridge(t, target)
  assert.equal(target.__handleNativeCallback, listener)
  const one = first.call('openPage', { page: 'accelerator' })
  const two = second.call('openPage', { page: 'membership' })
  assert.notEqual(requests[0].callbackId, requests[1].callbackId)
  const rejected = rejectsCode(one, 'BRIDGE_DISPOSED')
  first.dispose()
  await rejected
  assert.equal(target.__handleNativeCallback, listener)
  target.__handleNativeCallback(requests[1].callbackId, success())
  assert.deepEqual(await two, accepted)
  target.__handleNativeCallback('legacy_id', { ok: true })
  target.__handleNativeCallback(requests[0].callbackId, success())
  assert.deepEqual(legacyCalls, [['legacy_id', { ok: true }]])
  second.dispose()
  assert.equal(target.__handleNativeCallback, previous)
})

test('dispose deletes its callback when no predecessor exists and is idempotent', (t) => {
  const target = {}
  const client = bridge(t, target)
  assert.equal(typeof target.__handleNativeCallback, 'function')
  client.dispose()
  client.dispose()
  assert.equal(Object.hasOwn(target, '__handleNativeCallback'), false)
})

test('dispose preserves a callback installed later by a third party', (t) => {
  const target = {}
  const client = bridge(t, target)
  const replacement = () => {}
  target.__handleNativeCallback = replacement
  client.dispose()
  assert.equal(target.__handleNativeCallback, replacement)
})

test('a delayed injected bridge is detected and receives a snapshot of validated parameters', async (t) => {
  const target = {}
  const client = bridge(t, target, { timeoutMs: 500, readyTimeoutMs: 400 })
  const params = { page: 'accelerator' }
  const result = client.call('openPage', params)
  params.page = 'membership'
  await delay(25)
  let sent
  target.Android = { callNative(text) { sent = JSON.parse(text); return JSON.stringify(success()) } }
  assert.deepEqual(await result, accepted)
  assert.deepEqual(sent.params, { page: 'accelerator' })
})

test('no bridge is UNSUPPORTED_HOST even if the user agent claims iPhone or Android', async (t) => {
  for (const userAgent of ['iPhone AppleWebKit', 'Android Chrome', 'Electron']) {
    const client = bridge(t, { navigator: { userAgent } })
    await rejectsCode(client.call('closeWebView', {}), 'UNSUPPORTED_HOST')
  }
  const target = { ddjsqHost: { invoke: async () => success() } }
  Object.defineProperty(target, 'navigator', { get() { throw new Error('UA must not be read') } })
  assert.deepEqual(await bridge(t, target).call('closeWebView', {}), accepted)
})

test('a known native object without the requested handler is UNSUPPORTED_METHOD', async (t) => {
  for (const target of [{ Android: {} }, { webkit: { messageHandlers: {} } }, { ddjsqHost: {} }])
    await rejectsCode(bridge(t, target).call('closeWebView', {}), 'UNSUPPORTED_METHOD')
})

test('server side use without any window fails clearly', async (t) => {
  const client = createHostBridge(activityContract, { timeoutMs: 30, readyTimeoutMs: 0 })
  t.after(() => client.dispose())
  await rejectsCode(client.call('closeWebView', {}), 'UNSUPPORTED_HOST')
})

test('unknown and prototype method names are rejected before transport invocation', async (t) => {
  let calls = 0
  const client = bridge(t, { ddjsqHost: { invoke() { calls++; return success() } } })
  for (const method of ['missing', 'constructor', '__proto__', 'toString'])
    await rejectsCode(client.call(method, {}), 'UNSUPPORTED_METHOD')
  assert.equal(calls, 0)
})

test('invalid, missing and excessive parameters never reach the host', async (t) => {
  let calls = 0
  const client = bridge(t, { ddjsqHost: { invoke() { calls++; return success() } } })
  for (const params of [null, [], {}, { page: 'home' }, { page: 'accelerator', extra: true }, { page: 'accelerator', params: { source: 'x'.repeat(65) } }])
    await rejectsCode(client.call('openPage', params), 'INVALID_PARAMS')
  assert.equal(calls, 0)
})

test('serialization cannot replace already validated parameters with an invalid payload', async (t) => {
  let calls = 0
  const client = bridge(t, { ddjsqHost: { invoke() { calls++; return success() } } })
  const params = { page: 'accelerator' }
  Object.defineProperty(params, 'toJSON', { value: () => ({ page: 'UNAUTHORIZED_TARGET' }) })
  await rejectsCode(client.call('openPage', params), 'INVALID_PARAMS')
  assert.equal(calls, 0)
})

test('malformed, mismatched and schema-invalid host responses reject', async (t) => {
  const target = { ddjsqHost: { invoke: async () => undefined } }
  const client = bridge(t, target)
  for (const response of [undefined, null, [], 'not JSON', {}, { success: 'yes' }, { success: true, data: accepted, callbackId: 7 }, success(NaN), success(() => {})]) {
    target.ddjsqHost.invoke = async () => response
    await rejectsCode(client.call('closeWebView', {}), 'INVALID_RESPONSE')
  }
})

test('an unrelated callbackId cannot complete the outstanding request', async (t) => {
  let request
  const target = { Android: { callNative(text) { request = JSON.parse(text) } } }
  const client = bridge(t, target)
  let completed = false
  const result = client.call('closeWebView', {}).then(value => { completed = true; return value })
  target.__handleNativeCallback('ddbridge_unknown', success())
  await delay(5)
  assert.equal(completed, false)
  target.__handleNativeCallback(request.callbackId, success())
  assert.deepEqual(await result, accepted)
})

test('malformed native callback identifiers are ignored without throwing or forwarding', async (t) => {
  let request
  let legacyCalls = 0
  const target = { __handleNativeCallback() { legacyCalls++ }, Android: { callNative(text) { request = JSON.parse(text) } } }
  const client = bridge(t, target)
  const result = client.call('closeWebView', {})
  for (const id of [undefined, null, 7, {}, [], true])
    assert.doesNotThrow(() => target.__handleNativeCallback(id, success()))
  assert.equal(legacyCalls, 0)
  target.__handleNativeCallback(request.callbackId, success())
  assert.deepEqual(await result, accepted)
})

test('timeout cleans callbacks and drops late native replies', async (t) => {
  let request
  let legacyCalls = 0
  const target = { __handleNativeCallback() { legacyCalls++ }, Android: { callNative(text) { request = JSON.parse(text) } } }
  const client = bridge(t, target, { timeoutMs: 20 })
  await rejectsCode(client.call('closeWebView', {}), 'TIMEOUT')
  assert.doesNotThrow(() => target.__handleNativeCallback(request.callbackId, success()))
  assert.equal(legacyCalls, 0)
})

test('dispose rejects pending work, cancels readiness polling and rejects subsequent calls', async (t) => {
  const target = {}
  const client = bridge(t, target, { timeoutMs: 200, readyTimeoutMs: 150 })
  const rejection = rejectsCode(client.call('closeWebView', {}), 'BRIDGE_DISPOSED')
  client.dispose()
  await rejection
  let calls = 0
  target.Android = { callNative() { calls++; return success() } }
  await delay(45)
  assert.equal(calls, 0)
  assert.equal(Object.hasOwn(target, '__handleNativeCallback'), false)
  await rejectsCode(client.call('closeWebView', {}), 'BRIDGE_DISPOSED')
})
