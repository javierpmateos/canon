// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { CanonContract, CanonSettings } from "canon-off-chain";
//
// Node-only helpers (reading the blueprint from disk, building a wallet from
// environment variables, persisting the Settings deployment) live behind the
// "canon-off-chain/node" subpath so they never reach a browser
// bundle.
export * from "./contract.js";
export * from "./settings.js";
export * from "./canon.js";
export * from "./canon-settings.js";
export * from "./yield.js";
export * from "./valuation.js";
export * from "./market.js";
