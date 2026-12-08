import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BridgeError, createActivityBridge, createActivityDispatcher } from 'cross-host-bridge/activity'

const hostInfo = {
  platform: 'electron',
  appVersion: '1.0.0',
  bridgeVersion: 1,
  capabilities: ['getToken', 'getInviteInfo', 'shareInvite', 'refreshUserInfo', 'getHostInfo', 'openPage', 'closeWebView'],
}

test('refreshUserInfo sends unversioned empty-params notification across Electron, iOS, and Android transports', async (t) => {
  let refreshed = 0
  const dispatch = createActivityDispatcher({
    getToken: () => ({ token: 'tok' }),
    refreshUserInfo: () => {
      refreshed++
      return { accepted: true }
    },
    getHostInfo: () => hostInfo,
    openPage: () => ({ accepted: true }),
    closeWebView: () => ({ accepted: true }),
  })
  const electronRequests = []
  const electronBridge = createActivityBridge({
    window: {
      ddjsqHost: {
        invoke(req) {
          electronRequests.push(req)
          return dispatch(req)
        },
      },
    },
  })
  t.after(() => electronBridge.dispose())

  await electronBridge.refreshUserInfo()
  assert.equal(refreshed, 1)
  assert.deepEqual(electronRequests, [{ method: 'refreshUserInfo', params: {} }])

  for (const handlerName of ['refreshUserInfo', 'NativeBridge']) {
    const iosMessages = []
    const iosBridge = createActivityBridge({
      window: {
        webkit: {
          messageHandlers: {
            [handlerName]: {
              postMessage(req) {
                iosMessages.push(req)
              },
            },
          },
        },
      },
    })
    t.after(() => iosBridge.dispose())

    await iosBridge.refreshUserInfo()
    assert.deepEqual(iosMessages, [{ method: 'refreshUserInfo', params: {} }])
    assert.equal('callbackId' in iosMessages[0], false)
    assert.equal('protocolVersion' in iosMessages[0], false)
  }

  for (const handlerName of ['refreshUserInfo', 'callNative']) {
    const androidMessages = []
    const androidBridge = createActivityBridge({
      window: {
        Android: {
          [handlerName](raw) {
            androidMessages.push(JSON.parse(raw))
          },
        },
      },
    })
    t.after(() => androidBridge.dispose())

    await androidBridge.refreshUserInfo()
    assert.deepEqual(androidMessages, [{ method: 'refreshUserInfo', params: {} }])
    assert.equal('callbackId' in androidMessages[0], false)
    assert.equal('protocolVersion' in androidMessages[0], false)
  }
})

test('refreshUserInfo stays optional on older hosts and rejects non-empty params', async (t) => {
  const legacyDispatch = createActivityDispatcher({
    getToken: () => ({ token: '' }),
    getHostInfo: () => hostInfo,
    openPage: () => ({ accepted: true }),
    closeWebView: () => ({ accepted: true }),
  })
  const legacyBridge = createActivityBridge({ window: { hostBridge: { invoke: legacyDispatch } } })
  t.after(() => legacyBridge.dispose())

  await assert.rejects(
    legacyBridge.refreshUserInfo(),
    error => error instanceof BridgeError && error.code === 'NATIVE_ERROR',
  )

  const strictDispatch = createActivityDispatcher({
    getToken: () => ({ token: '' }),
    refreshUserInfo: () => ({ accepted: true }),
    getHostInfo: () => hostInfo,
    openPage: () => ({ accepted: true }),
    closeWebView: () => ({ accepted: true }),
  })
  const invalidResponse = await strictDispatch({
    method: 'refreshUserInfo',
    params: { vip_hours: 24 },
  })
  assert.equal(invalidResponse.success, false)
  assert.equal(typeof invalidResponse.error, 'string')
})
