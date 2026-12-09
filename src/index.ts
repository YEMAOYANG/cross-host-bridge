export {
  BridgeError,
  bundleManifestSchema,
  createBundleManifest,
  defineContract,
  defineMethod,
  hasMethod,
  isRecord,
  normalizeHttpUrl,
  parseResponse,
  schema,
  verifyBundleCompatibility,
} from './core.js'
export type {
  BridgeBundleManifest,
  BridgeContract,
  BridgeNotification,
  BridgeRequest,
  BridgeResponse,
  BundleCompatibilityResult,
  BundleManifestOptions,
  HttpUrlOptions,
  Infer,
  JsonValue,
  MethodDefinition,
  MethodParams,
  MethodResult,
  OptionalSchema,
  Schema,
} from './core.js'

export { createHostBridge } from './client.js'
export type {
  BridgeOptions,
  BridgeTransport,
  BridgeTransportResolver,
  BridgeWindow,
  HostBridge,
  HostBridgeOptions,
  NativeEventListener,
  Platform,
} from './client.js'

export { createLegacyBridge, createLegacyDispatcher } from './legacy.js'
export type {
  LegacyBridge,
  LegacyBridgeOptions,
  LegacyBridgeResponse,
  LegacyBridgeWindow,
  LegacyDispatcherResponse,
  LegacyRequest,
} from './legacy.js'

export {
  createBridgeDispatcher,
  createCompatDispatcher,
  getRegisteredCapabilities,
} from './server.js'
export type {
  BridgeHandlers,
  PartialBridgeHandlers,
  UnversionedBridgeResponse,
} from './server.js'
