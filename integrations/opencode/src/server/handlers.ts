import type { Register, RegisterInert } from './contracts.js';

/** Registers the RPC handlers of the `mastra-om` contract. A stub until WP6 replaces this file. */
export const register: Register = async () => {};

/**
 * Registers handlers that answer without a runtime when the options are invalid, so the TUI can
 * name the bad field. A stub until WP6 replaces this file.
 */
export const registerInert: RegisterInert = async () => {};
