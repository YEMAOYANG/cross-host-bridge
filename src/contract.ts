// Contracts belong to the consuming application. This entry point only exports
// the reusable registration, URL, manifest, and validation primitives.
export {
  bundleManifestSchema,
  createBundleManifest,
  defineContract,
  defineMethod,
  normalizeHttpUrl,
  schema,
  verifyBundleCompatibility,
} from './core.js'
export type {
  BridgeBundleManifest,
  BridgeContract,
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
