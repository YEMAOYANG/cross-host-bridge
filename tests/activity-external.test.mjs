import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  activityContract,
  createActivityBridge,
  createActivityDispatcher,
  normalizeActivityExternalUrl,
} from 'cross-host-bridge/activity'

const validUrl = 'https://www.example.com/offer?campaign=activity#details'
const hostInfo = { platform: 'electron', appVersion: '1.0.0', bridgeVersion: 1,
  capabilities: ['getToken', 'getHostInfo', 'openPage', 'closeWebView'] }
const invalidUrls = [
  undefined, null, 12, {}, '', '/offer', '//www.example.com/offer', 'https:example.com',
  'javascript:alert(1)', 'data:text/html,hi', 'file:///private', 'mailto:a@example.com',
  ' https://example.com', 'https://example.com ', 'https://example.com\n',
  'https://exa\tmple.com', 'https://example.com/\u0000offer', 'https://example.com/\u007f',
  'https://example.com\\offer', 'https://user@example.com', 'https://user:pass@example.com',
  'https://@example.com', 'https://', 'https://example.com/' + 'a'.repeat(4096),
]

function client(t, target) {
  const bridge = createActivityBridge({ window: target, readyTimeoutMs: 0, timeoutMs: 100 })
  t.after(() => bridge.dispose())
  return bridge
}

function dispatcher(openPage) {
  return createActivityDispatcher({
    getToken: () => ({ token: '' }),
    getHostInfo: () => hostInfo,
    openPage,
    closeWebView: () => undefined,
  })
}

test('external URL normalization accepts full HTTP(S) URLs and rejects unsafe or ambiguous inputs', () => {
  assert.equal(normalizeActivityExternalUrl(validUrl), validUrl)
  assert.equal(normalizeActivityExternalUrl('HTTP://EXAMPLE.COM:80'), 'http://example.com/')
  assert.equal(normalizeActivityExternalUrl('https://example.com/活动'), 'https://example.com/%E6%B4%BB%E5%8A%A8')
  const prefix = 'https://example.com/'
  const longest = prefix + 'a'.repeat(4096 - prefix.length)
  assert.equal(normalizeActivityExternalUrl(longest), longest)
  for (const url of invalidUrls)
    assert.equal(normalizeActivityExternalUrl(url), null, String(url))
})

test('openPage contract keeps externalBrowser and internal business parameters as strict branches', () => {
  const params = activityContract.openPage.params
  assert.equal(params.is({ page: 'externalBrowser', url: validUrl }), true)
  for (const page of ['accelerator', 'membership', 'closePage', 'bindPhone', 'realNameVerify', 'appStoreRating']) {
    assert.equal(params.is({ page }), true)
    assert.equal(params.is({ page, url: validUrl }), false)
  }
  for (const invalid of [
    { page: 'externalBrowser' },
    { page: 'externalBrowser', params: { url: validUrl } },
    { page: 'externalBrowser', url: validUrl, extra: true },
    { page: 'externalbrowser', url: validUrl },
    ...invalidUrls.map(url => ({ page: 'externalBrowser', url })),
  ])
    assert.equal(params.is(invalid), false)
})

for (const entry of ['ios-method', 'ios-generic', 'android-method', 'android-generic', 'electron-standard', 'electron-existing']) {
  test(`externalBrowser sends one existing openPage notification through ` + entry, async t => {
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
    assert.equal(await client(t, target).openPage('externalBrowser', { url: validUrl }), undefined)
    assert.deepEqual(sent, [{ method: 'openPage', params: { page: 'externalBrowser', url: validUrl } }])
  })
}

test('invalid external facade calls reject before any transport invocation', async t => {
  let sent = 0
  const bridge = client(t, { hostBridge: { invoke() { sent++; return { success: true } } } })
  const invalidArgs = [
    ['externalBrowser'], ['externalBrowser', null], ['externalBrowser', { url: validUrl, extra: true }],
    ['externalBrowser', { url: validUrl, page: 'membership' }], ['externalBrowser', { url: validUrl }, true],
    ['membership', { url: validUrl }], ['closePage', {}],
    ...invalidUrls.map(url => ['externalBrowser', { url }]),
  ]
  for (const args of invalidArgs)
    await assert.rejects(bridge.openPage(...args), { code: 'INVALID_PARAMS' })
  assert.equal(sent, 0)
})

test('dispatcher validates external URLs before host business execution in both envelope formats', async () => {
  const opened = []
  const dispatch = dispatcher(params => { opened.push(params) })
  const params = { page: 'externalBrowser', url: validUrl }
  assert.deepEqual(await dispatch({ method: 'openPage', params }), { success: true })
  assert.deepEqual(await dispatch({ protocolVersion: 1, callbackId: 'external_pc', method: 'openPage', params }),
    { success: true, data: undefined, callbackId: 'external_pc' })
  assert.deepEqual(opened, [params, params])
  for (const invalid of [
    { page: 'externalBrowser' },
    { page: 'externalBrowser', params: { url: validUrl } },
    { page: 'externalBrowser', url: validUrl, token: 'forbidden' },
    { page: 'membership', url: validUrl },
    ...invalidUrls.map(url => ({ page: 'externalBrowser', url })),
  ]) {
    const notification = await dispatch({ method: 'openPage', params: invalid })
    assert.equal(notification.success, false)
    assert.equal(typeof notification.error, 'string')
    const versioned = await dispatch({ protocolVersion: 1, callbackId: 'invalid_external', method: 'openPage', params: invalid })
    assert.equal(versioned.success, false)
    assert.equal(versioned.error.code, 'INVALID_PARAMS')
  }
  assert.equal(opened.length, 2)
})

test('Electron external browser host failures propagate through the activity notification', async t => {
  const dispatch = dispatcher(() => { throw new Error('PRIVATE_PATH') })
  const bridge = client(t, { ddjsqHost: { invoke: dispatch } })
  await assert.rejects(bridge.openPage('externalBrowser', { url: validUrl }), error =>
    error.code === 'NATIVE_ERROR' && !error.message.includes('PRIVATE_PATH'))
})
