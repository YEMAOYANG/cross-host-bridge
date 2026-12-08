import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { BridgeError, createActivityBridge, createActivityDispatcher } from 'cross-host-bridge/activity'
import { createLegacyBridge } from 'cross-host-bridge/legacy'
import { activityContract } from 'cross-host-bridge/activity'

const hostInfo = { platform: 'electron', appVersion: '1.0.0', bridgeVersion: 1, capabilities: ['getToken', 'getHostInfo', 'openPage', 'closeWebView'] }
const handlers = overrides => ({ getToken: () => ({ token: '' }), getHostInfo: () => hostInfo, openPage: () => undefined, closeWebView: () => undefined, ...overrides })
const request = overrides => ({ method: 'openPage', params: { page: 'accelerator' }, ...overrides })
function client(t, target, options = {}) {
  const bridge = createActivityBridge({ window: target, readyTimeoutMs: 0, timeoutMs: 100, ...options })
  t.after(() => bridge.dispose())
  return bridge
}

for (const platform of ['ios', 'android']) {
  for (const dedicated of [true, false]) {
    test(`${platform} ${dedicated ? 'method' : 'generic'} notification sends the existing envelope once without waiting for a callback`, async t => {
      const sent = []
      const target = {}
      if (platform === 'ios') target.webkit = { messageHandlers: {
        [dedicated ? 'openPage' : 'NativeBridge']: { postMessage: value => { sent.push(value) } },
      } }
      else target.Android = { [dedicated ? 'openPage' : 'callNative']: text => { sent.push(JSON.parse(text)) } }
      const bridge = client(t, target, { timeoutMs: 10 })
      const pages = ['membership', 'bindPhone', 'realNameVerify', 'appStoreRating']
      for (const page of pages)
        assert.equal(await bridge.openPage(page), undefined)
      await delay(20)
      assert.deepEqual(sent, pages.map(page => ({ method: 'openPage', params: { page } })))
    })
  }

  test(`${platform} notification does not interpret native return values as business receipts but reports transport rejections`, async t => {
    const target = {}
    let rejection = false
    const receive = async () => {
      if (rejection) throw new Error('private transport failure')
      return { success: false, error: 'not a mobile execution receipt' }
    }
    if (platform === 'ios') target.webkit = { messageHandlers: { closeWebView: { postMessage: receive } } }
    else target.Android = { closeWebView: receive }
    const bridge = client(t, target)
    assert.equal(await bridge.notify('closeWebView', {}), undefined)
    rejection = true
    await assert.rejects(bridge.notify('closeWebView', {}), { code: 'NATIVE_ERROR' })
  })

  test(`${platform} optional activity calls use callbackId without protocolVersion and allow success without data`, async t => {
    let sent
    let response = { success: true }
    const target = {}
    const receive = value => {
      sent = value
      queueMicrotask(() => target.__handleNativeCallback(value.callbackId, response))
    }
    if (platform === 'ios') target.webkit = { messageHandlers: { NativeBridge: { postMessage: receive } } }
    else target.Android = { callNative: text => receive(JSON.parse(text)) }
    const bridge = client(t, target)
    assert.equal(await bridge.call('closeWebView', {}), undefined)
    assert.deepEqual(Object.keys(sent).sort(), ['callbackId', 'method', 'params'])
    assert.match(sent.callbackId, /^ddbridge_/)
    response = { success: false, error: '客户端不支持此页面' }
    await assert.rejects(bridge.call('openPage', { page: 'membership' }), { code: 'NATIVE_ERROR', message: '客户端不支持此页面' })
  })
}

for (const entry of ['ios-method', 'ios-generic', 'android-method', 'android-generic', 'electron-standard', 'electron-existing']) {
  test(`closePage business ID uses the existing openPage notification through ${entry}`, async t => {
    const sent = []
    const receive = value => { sent.push(value); return { success: true } }
    let target
    if (entry.startsWith('ios-')) target = { webkit: { messageHandlers: {
      [entry === 'ios-method' ? 'openPage' : 'NativeBridge']: { postMessage: receive },
    } } }
    else if (entry.startsWith('android-')) target = { Android: {
      [entry === 'android-method' ? 'openPage' : 'callNative']: text => receive(JSON.parse(text)),
    } }
    else target = { [entry === 'electron-standard' ? 'hostBridge' : 'ddjsqHost']: { invoke: receive } }
    const bridge = client(t, target, { timeoutMs: 10 })
    assert.equal(await bridge.openPage('closePage'), undefined)
    await delay(20)
    assert.deepEqual(sent, [{ method: 'openPage', params: { page: 'closePage' } }])
  })
}

test('mobile notifications prefer dedicated entries and never send twice', async t => {
  for (const platform of ['ios', 'android']) {
    let dedicated = 0
    let generic = 0
    const target = platform === 'ios'
      ? { webkit: { messageHandlers: { openPage: { postMessage() { dedicated++ } }, NativeBridge: { postMessage() { generic++ } } } } }
      : { Android: { openPage() { dedicated++ }, callNative() { generic++ } } }
    await client(t, target).notify('openPage', { page: 'accelerator' })
    assert.equal(dedicated, 1)
    assert.equal(generic, 0)
  }
})

test('Electron notifications use an unversioned envelope and validate their returned success/failure', async t => {
  const sent = []
  let response = { success: true }
  const target = { hostBridge: { async invoke(value) { sent.push(value); return response } } }
  const bridge = client(t, target)
  assert.equal(await bridge.notify('openPage', { page: 'accelerator' }), undefined)
  assert.deepEqual(sent, [request()])
  for (const failure of [
    { success: false, error: '打开页面失败' },
    { success: false, error: { code: 'LOGIN_REQUIRED', message: '请先登录' } },
  ]) {
    response = failure
    await assert.rejects(bridge.notify('openPage', { page: 'membership' }), {
      code: typeof failure.error === 'string' ? 'NATIVE_ERROR' : failure.error.code,
      message: typeof failure.error === 'string' ? failure.error : failure.error.message,
    })
  }
  for (const invalid of [undefined, {}, { success: 'yes' }, { success: true, callbackId: 'unexpected' }]) {
    response = invalid
    await assert.rejects(bridge.notify('closeWebView', {}), { code: 'INVALID_RESPONSE' })
  }
})

test('Electron delayed injection still selects notification response validation at send time', async t => {
  const target = {}
  const bridge = client(t, target, { timeoutMs: 300, readyTimeoutMs: 200 })
  const rejected = assert.rejects(bridge.notify('openPage', { page: 'membership' }), { code: 'NATIVE_ERROR', message: '会员页不可用' })
  target.hostBridge = { async invoke() { return { success: false, error: '会员页不可用' } } }
  await rejected
})

test('activity notifications reject unsupported hosts, invalid pages and synchronous transport failures', async t => {
  await assert.rejects(client(t, {}).notify('closeWebView', {}), { code: 'UNSUPPORTED_HOST' })
  let sent = 0
  const bridge = client(t, { Android: { callNative() { sent++; throw new Error('private details') } } })
  for (const params of [{ page: 'home' }, { page: 'accelerator', extra: true }, { page: 'membership', params: { source: 'activity' } }])
    await assert.rejects(bridge.notify('openPage', params), { code: 'INVALID_PARAMS' })
  assert.equal(sent, 0)
  await assert.rejects(bridge.notify('openPage', { page: 'membership' }), error => error.code === 'NATIVE_ERROR' && !error.message.includes('private'))
  assert.equal(sent, 1)
})

test('legacy notification API retains send-only semantics even for Electron failures', async t => {
  const bridge = createLegacyBridge(activityContract, { window: { hostBridge: { async invoke() { return { success: false, error: 'legacy behavior' } } } } })
  t.after(() => bridge.dispose())
  assert.equal(await bridge.notify('closeWebView', {}), undefined)
})

test('activity dispatcher accepts no-callback notifications and optional callback calls without leaking an internal id', async () => {
  const opened = []
  const dispatch = createActivityDispatcher(handlers({ openPage: params => { opened.push(params) } }))
  assert.deepEqual(await dispatch(request()), { success: true })
  assert.deepEqual(await dispatch(request({ callbackId: 'native_1' })), { success: true, callbackId: 'native_1' })
  assert.deepEqual(opened, [{ page: 'accelerator' }, { page: 'accelerator' }])
  assert.deepEqual(await dispatch({ method: 'closeWebView', params: {} }), { success: true })
})

test('activity dispatcher keeps optional JSON results and safe native failures in the website response format', async () => {
  const withData = createActivityDispatcher(handlers({ openPage: () => ({ opened: true }) }))
  assert.deepEqual(await withData(request()), { success: true, data: { opened: true } })
  const safeFailure = createActivityDispatcher(handlers({ openPage() { throw new BridgeError('UNAVAILABLE', '该页面暂不可用') } }))
  assert.deepEqual(await safeFailure(request({ callbackId: 'native_2' })), { success: false, error: '该页面暂不可用', callbackId: 'native_2' })
  const unexpected = createActivityDispatcher(handlers({ openPage() { throw new Error('SECRET_PATH') } }))
  const response = await unexpected(request())
  assert.equal(response.success, false)
  assert.equal(typeof response.error, 'string')
  assert.doesNotMatch(JSON.stringify(response), /SECRET|activity_notification|callbackId/)
})

test('activity dispatcher accepts closePage as an openPage ID in notification and existing v1 formats', async () => {
  const opened = []
  const dispatch = createActivityDispatcher(handlers({ openPage: params => { opened.push(params); return { accepted: true } } }))
  const close = request({ params: { page: 'closePage' } })
  assert.deepEqual(await dispatch(close), { success: true, data: { accepted: true } })
  assert.deepEqual(await dispatch({ ...close, protocolVersion: 1, callbackId: 'pc_close' }), {
    success: true, data: { accepted: true }, callbackId: 'pc_close',
  })
  assert.deepEqual(opened, [{ page: 'closePage' }, { page: 'closePage' }])
})

test('activity dispatcher rejects malformed callback ids, extra fields, unknown methods and invalid parameters before invoking handlers', async () => {
  let executed = 0
  const dispatch = createActivityDispatcher(handlers({ openPage: () => { executed++ } }))
  for (const invalid of [
    undefined, null, [], 'unparsed JSON', {},
    ...[undefined, null, '', 123, "x');evil()", 'x'.repeat(161)].map(callbackId => request({ callbackId })),
    request({ other: true }), request({ method: 'constructor' }), request({ method: '__proto__' }),
    request({ params: { page: 'unregistered' } }), request({ params: { page: 'membership', extra: true } }),
    request({ params: { page: 'membership', params: { url: 'https://unknown.example' } } }),
    { method: 'closePage', params: {} },
    request({ params: { page: 'closepage' } }), request({ params: { page: 'closePage', extra: true } }),
  ]) {
    const response = await dispatch(invalid)
    assert.equal(response.success, false)
    assert.equal(typeof response.error, 'string')
  }
  assert.equal(executed, 0)
})

test('activity dispatcher preserves the older PC v1 call format while rejecting malformed versioned requests', async () => {
  let executed = 0
  const dispatch = createActivityDispatcher(handlers({ openPage: () => { executed++; return { accepted: true } } }))
  const v1 = request({ protocolVersion: 1, callbackId: 'pc_1' })
  assert.deepEqual(await dispatch(v1), { success: true, data: { accepted: true }, callbackId: 'pc_1' })
  for (const invalid of [{ ...v1, protocolVersion: 2 }, { ...v1, extra: true }, { ...v1, callbackId: undefined }]) {
    const response = await dispatch(invalid)
    assert.equal(response.success, false)
    assert.equal(response.error.code, 'INVALID_REQUEST')
  }
  assert.equal(executed, 1)
})

test('Electron activity notifications surface actual dispatcher business failures', async t => {
  const dispatch = createActivityDispatcher(handlers({ openPage() { throw new BridgeError('UNAVAILABLE', '加速页未准备好') } }))
  const bridge = client(t, { ddjsqHost: { invoke: dispatch } })
  await assert.rejects(bridge.notify('openPage', { page: 'accelerator' }), { code: 'NATIVE_ERROR', message: '加速页未准备好' })
})
