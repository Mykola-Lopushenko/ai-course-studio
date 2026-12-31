/**
 * Same provider-independence pattern as ../ai/types.ts, for billing.
 * No real methods yet - Task 1 explicitly excludes payment integration.
 * This exists so the module boundary is in place before Stripe lands,
 * not so anything calls it yet.
 */
export interface PaymentProvider {
  readonly name: string;
  isAvailable(): Promise<boolean>;
}
