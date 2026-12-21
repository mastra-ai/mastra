/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Local dev only: set to "true" to load the react-grab dev tool. */
  readonly VITE_REACT_GRAB?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface Window {
  /** Injected into index.html by the server (prod) or the Vite runtimeConfigPlugin (dev). */
  __MASTRACODE_CONFIG__?: { authEnabled?: boolean };
}
