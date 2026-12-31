import { prisma } from "../../lib/prisma";
import { createProviderSpendExpiryService } from "../providerSpend/providerSpend.service";
import { SLIDE_PLAN_RUNTIME_ENV, parseSlidePlanMaintenanceConfig } from "../slidePlanAvailability/slidePlanProduction.config";
import { installSpendMaintenancePort } from "./generation.worker";

/**
 * A4-R3-4C.5B.3 (Decision I, D-C4.48). COMPOSITION ROOT helper: installs the EXPIRY-ONLY provider-spend maintenance for the worker whenever the ONE value it needs
 * (the financial lock timeout) is valid, INDEPENDENT of `PRODUCTION_EXECUTION_READY`, of the activation switch and of the send-authorization configuration.
 *
 * The installed object (`createProviderSpendExpiryService`) has exactly one method: it converts expired SEND_AUTHORIZED attempts to UNKNOWN_COST using database
 * time and SKIP LOCKED (exposure retained, never a release, no counter written). It holds no limits, no pricing, no bindings and no ticket issuer, so it can
 * neither authorize nor send nor settle. Invalid send configuration therefore still blocks new sends (the full service is not constructed) while maintenance
 * of EXISTING attempts keeps working.
 *
 * A missing or invalid lock timeout installs nothing and logs ONE fixed, sanitized line (no variable name, no value): expired authorizations are then NOT swept
 * until it is supplied, and that operational condition is stated explicitly. No default is invented. The cadence is the worker's existing poll tick; each sweep is
 * bounded (100 attempts) and never overlaps within one instance (generation.worker).
 */
export function composeSlidePlanSpendMaintenance(): boolean {
  const parsed = parseSlidePlanMaintenanceConfig({ [SLIDE_PLAN_RUNTIME_ENV.lockTimeoutMs]: process.env[SLIDE_PLAN_RUNTIME_ENV.lockTimeoutMs] });
  if (!parsed.ok) {
    console.error("[generation-worker] provider spend maintenance NOT installed: invalid maintenance configuration (expired send authorizations will not be swept)");
    return false;
  }
  installSpendMaintenancePort(createProviderSpendExpiryService({ db: prisma, lockTimeoutMs: parsed.lockTimeoutMs }));
  return true;
}
