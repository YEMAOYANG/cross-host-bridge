import assert from 'node:assert/strict'
import { test } from 'node:test'
import { schema } from 'cross-host-bridge/core'

test('array schema rejects sparse entries instead of skipping their validation', () => {
  const strings = schema.array(schema.string())
  assert.equal(strings.is(new Array(1)), false)
  const withHole = ['first', 'second', 'third']
  delete withHole[1]
  assert.equal(strings.is(withHole), false)
  assert.equal(strings.is(['first', undefined]), false)
  assert.equal(strings.is(['first', 'second']), true)
})

// node --test isolates this file in its own process; this test itself is synchronous.
test('required object fields must be own properties, never inherited from Object.prototype', () => {
  const pageParams = schema.object({ page: schema.string() })
  const original = Object.getOwnPropertyDescriptor(Object.prototype, 'page')
  try {
    Object.defineProperty(Object.prototype, 'page', { value: 'accelerator', configurable: true })
    assert.equal(pageParams.is({}), false)
    assert.equal(pageParams.is({ page: 'membership' }), true)
    assert.equal(pageParams.is(Object.create(null)), false)
  }
  finally {
    if (original) Object.defineProperty(Object.prototype, 'page', original)
    else delete Object.prototype.page
  }
})
