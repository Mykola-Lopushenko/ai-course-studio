/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL: string;
  // Vite's built-in env vars (normally provided by the vite/client
  // reference above) - re-declared explicitly because this file's
  // `ImportMetaEnv`/`ImportMeta` overrides replace rather than extend the
  // ambient ones, so DEV/PROD/MODE/SSR need to be listed here too or any
  // code that reads them (e.g. gating dev-only UI) fails to type-check.
  readonly DEV: boolean;
  readonly PROD: boolean;
  readonly MODE: string;
  readonly SSR: boolean;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
