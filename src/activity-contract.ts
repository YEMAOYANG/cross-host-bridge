import { defineContract, defineMethod, schema } from './core.js'
import type { Schema } from './core.js'

export { defineContract, defineMethod, schema } from './core.js'
export type { MethodParams, MethodResult, BridgeContract } from './core.js'

const internalPages = ['accelerator', 'membership', 'points', 'closePage', 'bindPhone', 'realNameVerify', 'appStoreRating'] as const

export type ActivityOpenPageParams =
  | { page: (typeof internalPages)[number] }
  | { page: 'externalBrowser'; url: string }

export interface ActivityInviteInfo {
  invite_rules: string
  invite_text: string
  invite_url: string
  promo_code: string
}

export interface ActivityShareInviteParams {
  text: string
  url: string
}

/** Shared H5/host boundary: only complete HTTP(S) addresses may leave the activity. */
export function normalizeActivityExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 4096
    || value !== value.trim() || /[\u0000-\u001f\u007f-\u009f\\]/.test(value)
    || !/^https?:\/\//i.test(value))
    return null
  try {
    const url = new URL(value)
    const authority = value.slice(value.indexOf('//') + 2).split(/[/?#]/, 1)[0]
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname
      || url.username || url.password || authority.includes('@') || url.href.length > 4096)
      return null
    return url.href
  }
  catch {
    return null
  }
}

const internalPageParams = schema.object({
  page: schema.enum(internalPages),
})
const externalPageParams = schema.object({
  page: schema.literal('externalBrowser'),
  url: schema.string(4096),
})
const openPageParams: Schema<ActivityOpenPageParams> = {
  is: (value): value is ActivityOpenPageParams => internalPageParams.is(value)
    || (externalPageParams.is(value) && normalizeActivityExternalUrl(value.url) !== null),
}
const shareInviteShape = schema.object({
  text: schema.string(4096),
  url: schema.string(4096),
})
const shareInviteParams: Schema<ActivityShareInviteParams> = {
  is: (value): value is ActivityShareInviteParams =>
    shareInviteShape.is(value)
    && (value.url === '' || normalizeActivityExternalUrl(value.url) !== null)
    && (value.text.trim().length > 0 || value.url.length > 0),
}
const inviteInfoResult: Schema<ActivityInviteInfo> = schema.object({
  invite_rules: schema.string(16384),
  invite_text: schema.string(2048),
  invite_url: schema.string(2048),
  promo_code: schema.string(128),
})

/**
 * The shared source of truth for method names, parameters and responses.
 * Extend this registry, then add its host handler. Transport code stays unchanged.
 */
export const activityContract = defineContract({
  getToken: defineMethod({
    params: schema.object({}),
    result: schema.object({ token: schema.string(16384) }),
  }),
  getInviteInfo: defineMethod({
    params: schema.object({}),
    result: inviteInfoResult,
  }),
  shareInvite: defineMethod({
    params: shareInviteParams,
    result: schema.optional(schema.json()),
  }),
  refreshUserInfo: defineMethod({
    params: schema.object({}),
    result: schema.optional(schema.json()),
  }),
  getHostInfo: defineMethod({
    params: schema.object({}),
    result: schema.object({
      platform: schema.enum(['electron', 'ios', 'android']),
      appVersion: schema.string(64),
      bridgeVersion: schema.literal(1),
      capabilities: schema.array(schema.string(64)),
    }),
  }),
  openPage: defineMethod({
    params: openPageParams,
    result: schema.optional(schema.json()),
  }),
  closeWebView: defineMethod({
    params: schema.object({}),
    result: schema.optional(schema.json()),
  }),
})
