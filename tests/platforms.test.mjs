import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import {
  BridgeError,
  createBridgeDispatcher,
  createHostBridge,
  defineContract,
  defineMethod,
  schema,
} from '../dist/index.js'

const contract = defineContract({
  getDevice: defineMethod({
    params: schema.object({}),
    result: schema.object({ platform: schema.string(), version: schema.string() }),
  }),
  trackEvent: defineMethod({
    params: schema.object({ name: schema.string() }),
    result: schema.optional(schema.json()),
  }),
})

test('Flutter InAppWebView transport calls callHandler and inspects promise responses', async (t) => {
  const calls = []
  const target = {
    flutter_inappwebview: {
      async callHandler(handlerName, request) {
        calls.push([handlerName, request])
        if (request.method === 'getDevice') {
          return {
            success: true,
            data: { platform: 'flutter', version: '3.24' },
            callbackId: request.callbackId,
          }
        }
        return { success: true }
      },
    },
  }
  const bridge = createHostBridge(contract, { window: target, readyTimeoutMs: 0 })
  t.after(() => bridge.dispose())

  assert.equal(bridge.detectPlatform(), 'flutter')
  assert.deepEqual(await bridge.call('getDevice', {}), { platform: 'flutter', version: '3.24' })
  await bridge.notify('trackEvent', { name: 'opened' })
  assert.equal(calls.length, 2)
  assert.equal(calls[0][0], 'NativeBridge')
  assert.equal(calls[1][1].callbackId, undefined)
  assert.equal(calls[1][1].protocolVersion, 1)
})

test('React Native WebView transport posts JSON string and resolves via global callback', async (t) => {
  const posted = []
  const target = {
    ReactNativeWebView: {
      postMessage(raw) {
        const req = JSON.parse(raw)
        posted.push(req)
        if (req.callbackId) {
          queueMicrotask(() => {
            target.__handleNativeCallback(req.callbackId, {
              success: true,
              data: { platform: 'react-native', version: '0.76' },
              callbackId: req.callbackId,
            })
          })
        }
      },
    },
  }
  const bridge = createHostBridge(contract, { window: target, readyTimeoutMs: 0 })
  t.after(() => bridge.dispose())

  assert.equal(bridge.detectPlatform(), 'react-native')
  assert.deepEqual(await bridge.call('getDevice', {}), { platform: 'react-native', version: '0.76' })
  await bridge.notify('trackEvent', { name: 'tap' })
  assert.equal(posted.length, 2)
  assert.equal('callbackId' in posted[1], false)
})

test('Windows WebView2 transport posts structured objects and resolves via global callback', async (t) => {
  const posted = []
  const target = {
    chrome: {
      webview: {
        postMessage(req) {
          posted.push(req)
          if (req.callbackId) {
            queueMicrotask(() => {
              target.__handleNativeCallback(req.callbackId, {
                success: true,
                data: { platform: 'webview2', version: '131.0' },
                callbackId: req.callbackId,
              })
            })
          }
        },
      },
    },
  }
  const bridge = createHostBridge(contract, { window: target, readyTimeoutMs: 0 })
  t.after(() => bridge.dispose())

  assert.equal(bridge.detectPlatform(), 'webview2')
  assert.deepEqual(await bridge.call('getDevice', {}), { platform: 'webview2', version: '131.0' })
  assert.equal(posted.length, 1)
})

test('custom transport adapter supports HarmonyOS ArkWeb / Tauri / custom WebView hosts', async (t) => {
  const target = {}
  const bridge = createHostBridge(contract, {
    window: target,
    readyTimeoutMs: 0,
    transport: {
      platform: 'custom',
      promiseResult: true,
      async send(request) {
        return {
          success: true,
          data: { platform: 'harmonyos', version: String(request.protocolVersion) },
          callbackId: request.callbackId,
        }
      },
    },
  })
  t.after(() => bridge.dispose())

  assert.equal(bridge.detectPlatform(), 'custom')
  assert.deepEqual(await bridge.call('getDevice', {}), { platform: 'harmonyos', version: '1' })
})

test('custom Android global names, iOS fallback handlers, and unversioned HostBridge mode work together', async (t) => {
  const androidTarget = {
    CustomAndroid: {
      dispatchJson(raw) {
        const req = JSON.parse(raw)
        assert.equal('protocolVersion' in req, false)
        assert.match(req.callbackId, /^myapp_/)
        return JSON.stringify({
          success: true,
          data: { platform: 'android', version: '15' },
          callbackId: req.callbackId,
        })
      },
    },
  }
  const bridge = createHostBridge(contract, {
    window: androidTarget,
    envelope: 'unversioned',
    callbackIdPrefix: 'myapp_',
    androidGlobals: ['CustomAndroid'],
    androidFallbackMethod: 'dispatchJson',
    readyTimeoutMs: 0,
  })
  t.after(() => bridge.dispose())

  assert.equal(bridge.detectPlatform(), 'android')
  assert.deepEqual(await bridge.call('getDevice', {}), { platform: 'android', version: '15' })

  assert.throws(
    () => createHostBridge(contract, { callbackIdPrefix: 'invalid prefix!' }),
    error => error instanceof BridgeError && error.code === 'INVALID_PARAMS',
  )

  // Cross-realm hostBridge objects (e.g. Electron contextBridge / VM realms) must be detected.
  const crossRealmHost = vm.runInNewContext('({ invoke: (req) => ({ success: true, data: { platform: "electron", version: "33.0" }, callbackId: req.callbackId }) })')
  const realmBridge = createHostBridge(contract, { window: { hostBridge: crossRealmHost }, readyTimeoutMs: 0 })
  t.after(() => realmBridge.dispose())
  assert.equal(realmBridge.detectPlatform(), 'electron')
  assert.deepEqual({ ...(await realmBridge.call('getDevice', {})) }, { platform: 'electron', version: '33.0' })
})

test('v1 createHostBridge call() and notify() interoperate end-to-end with createBridgeDispatcher', async (t) => {
  const tracked = []
  let denyNotify = false
  const dispatch = createBridgeDispatcher(contract, {
    getDevice: () => ({ platform: 'electron', version: '1.0.0' }),
    trackEvent: ({ name }) => {
      if (denyNotify) throw new BridgeError('TRACK_DENIED', 'Tracking disabled')
      tracked.push(name)
      return { ok: true }
    },
  })
  const bridge = createHostBridge(contract, {
    window: { hostBridge: { invoke: dispatch } },
    readyTimeoutMs: 0,
  })
  t.after(() => bridge.dispose())

  assert.deepEqual(await bridge.call('getDevice', {}), { platform: 'electron', version: '1.0.0' })
  await bridge.notify('trackEvent', { name: 'app_open' })
  assert.deepEqual(tracked, ['app_open'])

  denyNotify = true
  await assert.rejects(
    bridge.notify('trackEvent', { name: 'blocked' }),
    { code: 'TRACK_DENIED', message: 'Tracking disabled' },
  )
})

test('iOS prototype-backed messageHandlers work and Android ignores Object.prototype builtins', async (t) => {
  const iosReceived = []
  // Simulate WebKit C++ UserMessageHandlersNamespace where handlers live on prototype rather than own properties.
  const webkitNamespace = Object.create({
    trackEvent: {
      postMessage(req) {
        iosReceived.push(req)
      },
    },
  })
  const iosBridge = createHostBridge(contract, {
    window: { webkit: { messageHandlers: webkitNamespace } },
    readyTimeoutMs: 0,
  })
  t.after(() => iosBridge.dispose())
  assert.equal(iosBridge.detectPlatform(), 'ios')
  await iosBridge.notify('trackEvent', { name: 'ios_proto' })
  assert.equal(iosReceived.length, 1)

  const builtinContract = defineContract({
    valueOf: defineMethod({ params: schema.object({}), result: schema.string() }),
  })
  const emptyAndroidBridge = createHostBridge(builtinContract, {
    window: { Android: {} },
    readyTimeoutMs: 0,
  })
  t.after(() => emptyAndroidBridge.dispose())
  await assert.rejects(emptyAndroidBridge.call('valueOf', {}), { code: 'UNSUPPORTED_METHOD' })
})
