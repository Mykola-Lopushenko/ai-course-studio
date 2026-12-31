import type { PaymentProvider } from "./types";

/** Placeholder. Charges nothing, records nothing. Replace with Stripe later. */
export class NoopPaymentProvider implements PaymentProvider {
  readonly name = "noop-payment-provider";

  async isAvailable(): Promise<boolean> {
    return true;
  }
}
