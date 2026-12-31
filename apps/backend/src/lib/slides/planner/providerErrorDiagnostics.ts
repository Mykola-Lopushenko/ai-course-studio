/**
 * Compatibility re-export (R3-4C.4B). The implementation moved verbatim to the neutral
 * `lib/providerTransport/safeProviderDiagnostics.ts` so production transport code need not import from the planner area.
 */
export {
  PROVIDER_ERROR_TYPES,
  MAX_PROVIDER_MESSAGE_CHARS,
  sanitizeProviderMessage,
  extractSafeProviderDiagnostics,
} from "../../providerTransport/safeProviderDiagnostics";
export type { SafeProviderDiagnostics } from "../../providerTransport/safeProviderDiagnostics";
