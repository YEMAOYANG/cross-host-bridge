import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgeError, createActivityBridge, createActivityDispatcher } from 'cross-host-bridge/activity'

const hostInfo = {
  platform: 'electron',
  appVersion: '1.0.0',
  bridgeVersion: 1,
  capabilities: ['getToken', 'getInviteInfo', 'shareInvite', 'getHostInfo', 'openPage', 'closeWebView'],
}

const sampleInvite = {
  invite_rules: '1.点击分享\n2.分享到社交软件\n3.活动最终解释权归本公司所有',
  invite_text: '邀请好友领取免费时长',
  invite_url: 'https://example.com/invite?code=',
  promo_code: '343323',
}

test('getInviteInfo returns validated referral payload via Electron dispatcher and mobile callbacks', async (t) => {
  const dispatch = createActivityDispatcher({
    getToken: () => ({ token: 'tok' }),
    getInviteInfo: async () => sampleInvite,
    getHostInfo: () => hostInfo,
    openPage: () => ({ accepted: true }),
    closeWebView: () => ({ accepted: true }),
  })
  const electronBridge = createActivityBridge({ window: { hostBridge: { invoke: dispatch } } })
  t.after(() => electronBridge.dispose())

  assert.deepEqual(await electronBridge.getInviteInfo(), sampleInvite)

  const iosReceived = []
  const iosWindow = {
    webkit: {
      messageHandlers: {
        NativeBridge: {
          postMessage(req) {
            iosReceived.push(req)
            setTimeout(() => {
              iosWindow.__handleNativeCallback(req.callbackId, { success: true, data: sampleInvite })
            }, 0)
          },
        },
      },
    },
  }
  const iosBridge = createActivityBridge({ window: iosWindow })
  t.after(() => iosBridge.dispose())

  assert.deepEqual(await iosBridge.getInviteInfo(), sampleInvite)
  assert.equal(iosReceived[0].method, 'getInviteInfo')
  assert.deepEqual(iosReceived[0].params, {})

  const androidReceived = []
  const androidWindow = {
    Android: {
      callNative(raw) {
        const req = JSON.parse(raw)
        androidReceived.push(req)
        setTimeout(() => {
          androidWindow.__handleNativeCallback(req.callbackId, { success: true, data: sampleInvite })
        }, 0)
      },
    },
  }
  const androidBridge = createActivityBridge({ window: androidWindow })
  t.after(() => androidBridge.dispose())

  assert.deepEqual(await androidBridge.getInviteInfo(), sampleInvite)
  assert.equal(androidReceived[0].method, 'getInviteInfo')
})

test('getInviteInfo rejects malformed host payloads and remains optional on older hosts', async (t) => {
  const legacyDispatch = createActivityDispatcher({
    getToken: () => ({ token: '' }),
    getHostInfo: () => hostInfo,
    openPage: () => ({ accepted: true }),
    closeWebView: () => ({ accepted: true }),
  })
  const legacyBridge = createActivityBridge({ window: { hostBridge: { invoke: legacyDispatch } } })
  t.after(() => legacyBridge.dispose())

  await assert.rejects(
    legacyBridge.getInviteInfo(),
    error => error instanceof BridgeError && error.code === 'NATIVE_ERROR',
  )

  const invalidDispatch = createActivityDispatcher({
    getToken: () => ({ token: '' }),
    getInviteInfo: () => ({ invite_rules: '1.ok', promo_code: 12345 }),
    getHostInfo: () => hostInfo,
    openPage: () => ({ accepted: true }),
    closeWebView: () => ({ accepted: true }),
  })
  const invalidBridge = createActivityBridge({ window: { hostBridge: { invoke: invalidDispatch } } })
  t.after(() => invalidBridge.dispose())

  await assert.rejects(
    invalidBridge.getInviteInfo(),
    error => error instanceof BridgeError,
  )
})

test('shareInvite sends validated one-way share notification on mobile and rejects unsafe URLs', async (t) => {
  const iosMessages = []
  const iosBridge = createActivityBridge({
    window: {
      webkit: {
        messageHandlers: {
          NativeBridge: {
            postMessage(req) {
              iosMessages.push(req)
            },
          },
        },
      },
    },
  })
  t.after(() => iosBridge.dispose())

  await iosBridge.shareInvite({
    text: '邀请好友领取免费时长',
    url: 'https://example.com/invite?code=343323',
  })
  assert.equal(iosMessages.length, 1)
  assert.equal(iosMessages[0].method, 'shareInvite')
  assert.equal('callbackId' in iosMessages[0], false)
  assert.deepEqual(iosMessages[0].params, {
    text: '邀请好友领取免费时长',
    url: 'https://example.com/invite?code=343323',
  })

  // Text-only share when invite_url is empty is valid.
  await iosBridge.shareInvite({ text: '我的邀请码：343323', url: '' })
  assert.equal(iosMessages.length, 2)

  // Unsafe URLs or completely empty payloads are rejected before crossing the bridge.
  for (const invalid of [
    { text: '', url: '' },
    { text: '   ', url: '' },
    { text: 'ok', url: 'javascript:alert(1)' },
    { text: 'ok', url: 'file:///etc/passwd' },
    { text: 'ok', url: 'https://user:pass@example.com/invite' },
    { text: 'ok', url: 'https://example.com/invite', extra: true },
  ]) {
    await assert.rejects(
      iosBridge.shareInvite(invalid),
      error => error instanceof BridgeError && error.code === 'INVALID_PARAMS',
    )
  }
  assert.equal(iosMessages.length, 2)
})

test('openPage accepts points business ID across Electron and mobile transports', async (t) => {
  const opened = []
  const dispatch = createActivityDispatcher({
    getToken: () => ({ token: 'tok' }),
    getHostInfo: () => hostInfo,
    openPage: (params) => {
      opened.push(params)
      return { accepted: true }
    },
    closeWebView: () => ({ accepted: true }),
  })
  const bridge = createActivityBridge({ window: { hostBridge: { invoke: dispatch } } })
  t.after(() => bridge.dispose())

  await bridge.openPage('points')
  assert.deepEqual(opened, [{ page: 'points' }])
})
