import type { ObservationalMemoryModel, Register, Role, Runtime } from './contracts.js';

/** Registers the `generate` hook that rewrites helper session requests. A stub until WP4 replaces this file. */
export const register: Register = async () => {};

/**
 * The dynamic model function the engine calls for a role. A stub until WP4 replaces this file
 * with the shim over `ctx.session.generate`; it fails every call so nothing reaches a provider
 * the user did not choose.
 */
export function roleModel(role: Role, _runtime: Runtime): ObservationalMemoryModel {
  return () => {
    throw new Error(`The ${role} model is not available yet`);
  };
}
