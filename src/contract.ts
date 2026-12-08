// Contracts belong to the consuming application. This entry point only exports
// the reusable registration and validation primitives.
export { defineContract, defineMethod, schema } from './core.js'
export type { BridgeContract, MethodDefinition, MethodParams, MethodResult, Schema, Infer, JsonValue } from './core.js'
