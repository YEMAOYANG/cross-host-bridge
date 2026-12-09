import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { readFile } from 'node:fs/promises'
import { createHostBridge } from '../dist/client.js'
import { createLegacyBridge } from '../dist/legacy.js'
import { defineContract, defineMethod, schema } from '../dist/core.js'

const contract = defineContract({
  echo: defineMethod({ params: schema.object({ text: schema.string() }), result: schema.string() }),
  signal: defineMethod({ params: schema.object({}), result: schema.optional(schema.json()) }),
})
const ok = (data, callbackId) => ({ success: true, data, callbackId })
const rejects = (promise, code) => assert.rejects(promise, { code })
function create(t, factory, target, options = {}) {
  const bridge = factory(contract, { window: target, timeoutMs: 100, readyTimeoutMs: 0, ...options })
  t.after(() => bridge.dispose())
  return bridge
}

test('v1 sends a versioned envelope through the generic Electron entry', async t => {
  let request
  const target = { hostBridge: { async invoke(value) { request = value; return ok(value.params.text, value.callbackId) } } }
  const bridge = create(t, createHostBridge, target)
  assert.equal(await bridge.call('echo', { text: 'hello' }), 'hello')
  assert.deepEqual(Object.keys(request).sort(), ['callbackId', 'method', 'params', 'protocolVersion'])
  assert.equal(request.protocolVersion, 1)
  assert.match(request.callbackId, /^chb_[a-z0-9]+_[a-z0-9]+$/)
  assert.equal(bridge.detectPlatform(), 'electron')
})

test('configured hostGlobals support custom desktop aliases in priority order', async t => {
  const fallbackOnly = create(
    t,
    createHostBridge,
    { legacyHost: { invoke: () => ok('legacy desktop') } },
    { hostGlobals: ['hostBridge', 'legacyHost'] },
  )
  assert.equal(await fallbackOnly.call('echo', { text: '' }), 'legacy desktop')

  const prioritized = create(
    t,
    createHostBridge,
    {
      hostBridge: { invoke: () => ok('generic') },
      legacyHost: { invoke: () => { throw new Error('must not run') } },
    },
    { hostGlobals: ['hostBridge', 'legacyHost'] },
  )
  assert.equal(await prioritized.call('echo', { text: '' }), 'generic')
})

test('legacy call sends no protocolVersion and returns the whole validated response', async t => {
  let request
  const target = { Android: { callNative(text) { request = JSON.parse(text); return JSON.stringify(ok('reply', request.callbackId)) } } }
  const bridge = create(t, createLegacyBridge, target)
  const response = await bridge.call('echo', { text: 'hello' })
  assert.deepEqual(response, ok('reply', request.callbackId))
  assert.deepEqual(Object.keys(request).sort(), ['callbackId', 'method', 'params'])
  assert.equal(bridge.detectPlatform(), 'android')
})

test('legacy business errors remain responses while v1 rejects them', async t => {
  const target = { hostBridge: { invoke: () => ({ success: false, error: 'native failure' }) } }
  const legacy = create(t, createLegacyBridge, target)
  assert.deepEqual(await legacy.call('echo', { text: '' }), {
    success: false, error: { code: 'NATIVE_ERROR', message: 'native failure' }, callbackId: undefined,
  })
  await rejects(create(t, createHostBridge, target).call('echo', { text: '' }), 'NATIVE_ERROR')
})

test('legacy success without data is only allowed by the method result schema', async t => {
  const bridge = create(t, createLegacyBridge, { Android: { callNative: () => '{"success":true}' } })
  assert.equal((await bridge.call('signal', {})).success, true)
  await rejects(bridge.call('echo', { text: '' }), 'INVALID_RESPONSE')
})

test('notify is one-way: no callbackId, no protocolVersion on legacy, no fabricated response', async t => {
  let request
  const bridge = create(t, createLegacyBridge, { webkit: { messageHandlers: { NativeBridge: {
    postMessage(value) { request = value },
  } } } })
  assert.equal(await bridge.notify('signal', {}), undefined)
  assert.deepEqual(request, { method: 'signal', params: {} })
})

test('notify reports send errors and rejected promises instead of pretending success', async t => {
  const target = { hostBridge: { invoke() { throw new Error('secret') } } }
  const bridge = create(t, createLegacyBridge, target)
  await rejects(bridge.notify('signal', {}), 'NATIVE_ERROR')
  target.hostBridge.invoke = () => Promise.reject(new Error('secret'))
  await rejects(bridge.notify('signal', {}), 'NATIVE_ERROR')
})

for (const factory of [createHostBridge, createLegacyBridge]) {
  test(`${factory.name} rejects unregistered methods and malformed params before sending`, async t => {
    let sends = 0
    const bridge = create(t, factory, { hostBridge: { invoke() { sends++; return ok('') } } })
    await rejects(bridge.call('unknown', {}), 'UNSUPPORTED_METHOD')
    await rejects(bridge.call('toString', {}), 'UNSUPPORTED_METHOD')
    await rejects(bridge.call('echo', { text: 1 }), 'INVALID_PARAMS')
    await rejects(bridge.call('echo', { text: '', extra: 1 }), 'INVALID_PARAMS')
    assert.equal(sends, 0)
  })
}

test('iOS prefers the registered method handler and accepts JSON native callbacks', async t => {
  let fallback = 0
  const target = { webkit: { messageHandlers: {
    echo: { postMessage(request) { queueMicrotask(() => target.__handleNativeCallback(request.callbackId, JSON.stringify(ok('iOS')))) } },
    NativeBridge: { postMessage() { fallback++ } },
  } } }
  const bridge = create(t, createLegacyBridge, target)
  assert.equal((await bridge.call('echo', { text: '' })).data, 'iOS')
  assert.equal(bridge.detectPlatform(), 'ios')
  assert.equal(fallback, 0)
})

test('Android method handler supports asynchronous native callbacks', async t => {
  const target = { Android: { echo(text) {
    const request = JSON.parse(text)
    queueMicrotask(() => target.__handleNativeCallback(request.callbackId, ok('android')))
  } } }
  const bridge = create(t, createHostBridge, target)
  assert.equal(await bridge.call('echo', { text: '' }), 'android')
})

test('thenable transport results are supported across execution realms', async t => {
  const bridge = create(t, createLegacyBridge, { Android: { callNative: () => ({ then(resolve) { resolve(ok('thenable')) } }) } })
  assert.equal((await bridge.call('echo', { text: '' })).data, 'thenable')
})

test('both factories are SSR-safe and never infer native capability from a user agent', async t => {
  for (const factory of [createHostBridge, createLegacyBridge]) {
    const ssr = factory(contract)
    t.after(() => ssr.dispose())
    assert.equal(ssr.detectPlatform(), 'web')
    await rejects(ssr.call('echo', { text: '' }), 'UNSUPPORTED_HOST')
    const browser = create(t, factory, { navigator: { userAgent: 'iPhone Android' }, webkit: { messageHandlers: {} } })
    assert.equal(browser.detectPlatform(), 'web')
    await rejects(browser.call('echo', { text: '' }), 'UNSUPPORTED_METHOD')
  }
})

test('delayed native injection uses a validated snapshot of parameters', async t => {
  const target = {}
  const bridge = create(t, createHostBridge, target, { readyTimeoutMs: 80, timeoutMs: 200 })
  const params = { text: 'before' }
  const pending = bridge.call('echo', params)
  params.text = 'after'
  target.Android = { callNative: text => ok(JSON.parse(text).params.text) }
  assert.equal(await pending, 'before')
})

test('response correlation, format and result schema are enforced', async t => {
  const target = { hostBridge: { invoke: () => null } }
  const bridge = create(t, createLegacyBridge, target)
  for (const response of [null, [], 'invalid JSON', { success: 'yes' }, ok(1), ok('data', 'other_id'), { success: true, callbackId: 7 }]) {
    target.hostBridge.invoke = () => response
    await rejects(bridge.call('echo', { text: '' }), 'INVALID_RESPONSE')
  }
})

test('double replies and late callbacks settle once without leaking into older callbacks', async t => {
  let oldCalls = 0
  let request
  const target = {
    __handleNativeCallback() { oldCalls++ },
    Android: { callNative(text) {
      request = JSON.parse(text)
      target.__handleNativeCallback(request.callbackId, ok('first'))
      target.__handleNativeCallback(request.callbackId, ok('second'))
      return ok('third')
    } },
  }
  const bridge = create(t, createLegacyBridge, target)
  assert.equal((await bridge.call('echo', { text: '' })).data, 'first')
  target.__handleNativeCallback(request.callbackId, ok('late'))
  target.__handleNativeCallback(null, ok('malformed'))
  assert.equal(oldCalls, 0)
})

for (const reverse of [false, true]) {
  test(`v1 and legacy share callbacks and ownership in ${reverse ? 'legacy-first' : 'v1-first'} creation order`, async t => {
    const requests = []
    const priorCalls = []
    const previous = (...args) => priorCalls.push(args)
    const target = { __handleNativeCallback: previous, Android: { callNative: text => { requests.push(JSON.parse(text)) } } }
    const first = create(t, reverse ? createLegacyBridge : createHostBridge, target)
    const second = create(t, reverse ? createHostBridge : createLegacyBridge, target)
    const firstCall = first.call('echo', { text: 'one' })
    const firstRejected = rejects(firstCall, 'BRIDGE_DISPOSED')
    const secondCall = second.call('echo', { text: 'two' })
    assert.notEqual(requests[0].callbackId, requests[1].callbackId)
    first.dispose()
    await firstRejected
    target.__handleNativeCallback(requests[1].callbackId, ok('two'))
    const response = await secondCall
    assert.equal(reverse ? response : response.data, 'two')
    target.__handleNativeCallback('old_callback', { success: true })
    assert.equal(priorCalls.length, 1)
    second.dispose()
    assert.equal(target.__handleNativeCallback, previous)
  })
}

test('separately bundled runtime copies share the same callback hub', async t => {
  const runtimeUrl = new URL('../dist/runtime.js', import.meta.url)
  const source = (await readFile(runtimeUrl, 'utf8')).replaceAll("'./core.js'", JSON.stringify(new URL('../dist/core.js', import.meta.url).href))
  const duplicate = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
  const requests = []
  const target = { Android: { callNative: text => { requests.push(JSON.parse(text)) } } }
  const first = create(t, createHostBridge, target)
  const second = duplicate.createRuntime(contract, { window: target, timeoutMs: 100, readyTimeoutMs: 0 })
  t.after(() => second.dispose())
  const firstCall = first.call('echo', { text: 'one' })
  const secondCall = second.request('echo', { text: 'two' }, false)
  assert.notEqual(requests[0].callbackId, requests[1].callbackId)
  target.__handleNativeCallback(requests[0].callbackId, ok('one'))
  target.__handleNativeCallback(requests[1].callbackId, ok('two'))
  assert.equal(await firstCall, 'one')
  assert.equal((await secondCall).data, 'two')
})

test('callback identifiers cannot be reused after dispose and recreate', async t => {
  const requests = []
  const target = { Android: { callNative: text => { requests.push(JSON.parse(text)) } } }
  const originalNow = Date.now
  Date.now = () => 123
  t.after(() => { Date.now = originalNow })
  const first = create(t, createHostBridge, target)
  const firstPending = rejects(first.call('echo', { text: '' }), 'BRIDGE_DISPOSED')
  first.dispose()
  await firstPending
  const second = create(t, createHostBridge, target)
  const secondPending = second.call('echo', { text: '' })
  assert.notEqual(requests[0].callbackId, requests[1].callbackId)
  target.__handleNativeCallback(requests[0].callbackId, ok('old'))
  target.__handleNativeCallback(requests[1].callbackId, ok('new'))
  assert.equal(await secondPending, 'new')
})

test('timeouts remove pending callbacks and dispose cancels delayed injection work', async t => {
  let request
  const target = { Android: { callNative: text => { request = JSON.parse(text) } } }
  const bridge = create(t, createLegacyBridge, target, { timeoutMs: 15 })
  await rejects(bridge.call('echo', { text: '' }), 'TIMEOUT')
  assert.doesNotThrow(() => target.__handleNativeCallback(request.callbackId, ok('late')))
  const delayedTarget = {}
  const delayed = create(t, createLegacyBridge, delayedTarget, { readyTimeoutMs: 50 })
  const pending = rejects(delayed.notify('signal', {}), 'BRIDGE_DISPOSED')
  delayed.dispose()
  await pending
  let sends = 0
  delayedTarget.Android = { callNative() { sends++ } }
  await delay(25)
  assert.equal(sends, 0)
  await rejects(delayed.call('echo', { text: '' }), 'BRIDGE_DISPOSED')
  assert.equal(delayed.detectPlatform(), 'web')
})

test('native events fan out across v1/legacy instances and restore the previous listener', t => {
  const seen = []
  const old = data => seen.push(['old', data])
  const callbacks = { changed: old }
  const target = { __NativeBridgeCallback: callbacks }
  const v1 = create(t, createHostBridge, target)
  const legacy = create(t, createLegacyBridge, target)
  const listener = data => seen.push(['new', data])
  const unsubscribe = v1.on('changed', listener)
  legacy.on('changed', listener)
  target.__NativeBridgeCallback.changed(1)
  assert.deepEqual(seen, [['new', 1], ['new', 1], ['old', 1]])
  unsubscribe(); unsubscribe()
  v1.dispose()
  target.__NativeBridgeCallback.changed(2)
  assert.deepEqual(seen.slice(-2), [['new', 2], ['old', 2]])
  legacy.off('changed')
  assert.equal(target.__NativeBridgeCallback.changed, old)
  assert.equal(target.__NativeBridgeCallback, callbacks)
})

test('event cleanup removes newly created globals and preserves third-party replacements', t => {
  const target = {}
  const bridge = create(t, createLegacyBridge, target)
  const off = bridge.on('ready', () => {})
  off()
  assert.equal(target.__NativeBridgeCallback, undefined)
  bridge.on('ready', () => {})
  const replacement = () => {}
  target.__NativeBridgeCallback.ready = replacement
  target.__handleNativeCallback = replacement
  bridge.dispose(); bridge.dispose()
  assert.equal(target.__NativeBridgeCallback.ready, replacement)
  assert.equal(target.__handleNativeCallback, replacement)
})

test('stale unsubscribes cannot remove a later subscription using the same function', t => {
  const target = {}
  const bridge = create(t, createLegacyBridge, target)
  let count = 0
  const listener = () => { count++ }
  const oldOff = bridge.on('ready', listener)
  oldOff()
  bridge.on('ready', listener)
  oldOff()
  target.__NativeBridgeCallback.ready({})
  assert.equal(count, 1)
})

test('event validation, SSR cleanup and subscriber failure isolation', t => {
  const target = {}
  const bridge = create(t, createLegacyBridge, target)
  assert.throws(() => bridge.on('invalid event', () => {}), { code: 'INVALID_PARAMS' })
  let delivered = false
  bridge.on('ready', () => { throw new Error('application error') })
  bridge.on('ready', () => { delivered = true })
  assert.doesNotThrow(() => target.__NativeBridgeCallback.ready({}))
  assert.equal(delivered, true)
  const ssr = createLegacyBridge(contract)
  assert.doesNotThrow(ssr.on('ready', () => {}))
  ssr.dispose()
  assert.throws(() => ssr.on('ready', () => {}), { code: 'BRIDGE_DISPOSED' })
})
