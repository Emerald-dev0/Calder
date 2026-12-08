import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { paystackPlanCode, paymentsConfigured } from "./billing.js";

/**
 * A Paystack plan is currency-specific, so the plan code is looked up per
 * (tier, currency). The dangerous failure is a cross-currency fallback: charging
 * a naira customer through a dollar plan would settle $7 for a ₦9,500 order.
 */
describe("paystack plan codes", () => {
  const KEYS = [
    "PAYSTACK_SECRET_KEY",
    "PAYSTACK_USD_ENABLED",
    "PAYSTACK_PLAN_STARTER",
    "PAYSTACK_PLAN_STARTER_NGN",
    "PAYSTACK_PLAN_STARTER_USD",
    "PAYSTACK_PLAN_PRO_NGN",
    "PAYSTACK_PLAN_SCALE_NGN",
  ] as const;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    // The variable only has to be non-empty; a provider-shaped literal is what
    // a secret scanner exists to catch, however obviously fake it reads.
    process.env.PAYSTACK_SECRET_KEY = "1";
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("uses the code for the currency being charged", () => {
    process.env.PAYSTACK_PLAN_STARTER_NGN = "PLN_ngn_starter";
    process.env.PAYSTACK_PLAN_STARTER_USD = "PLN_usd_starter";
    expect(paystackPlanCode("starter", "NGN")).toBe("PLN_ngn_starter");
    expect(paystackPlanCode("starter", "USD")).toBe("PLN_usd_starter");
  });

  it("never falls back across currencies", () => {
    // Only a dollar code exists. An NGN checkout must fail loudly instead of
    // reusing it: the plan carries the price, and the price is wrong.
    process.env.PAYSTACK_PLAN_STARTER = "PLN_usd_legacy";
    expect(paystackPlanCode("starter", "USD")).toBe("PLN_usd_legacy");
    expect(() => paystackPlanCode("starter", "NGN")).toThrow(/PAYSTACK_PLAN_STARTER_NGN/);
  });

  it("covers Growth and Scale in naira, not just Starter", () => {
    process.env.PAYSTACK_PLAN_PRO_NGN = "PLN_ngn_growth";
    process.env.PAYSTACK_PLAN_SCALE_NGN = "PLN_ngn_scale";
    expect(paystackPlanCode("pro", "NGN")).toBe("PLN_ngn_growth");
    expect(paystackPlanCode("scale", "NGN")).toBe("PLN_ngn_scale");
  });

  it("reports only whether payments exist and whether dollars are enabled", () => {
    // Naira needs no capability flag, so a configured account without the USD
    // switch can still take money — just not from a dollar-priced workspace.
    expect(paymentsConfigured()).toEqual({ configured: true, usd: false });
    process.env.PAYSTACK_USD_ENABLED = "true";
    expect(paymentsConfigured()).toEqual({ configured: true, usd: true });
    delete process.env.PAYSTACK_SECRET_KEY;
    expect(paymentsConfigured().configured).toBe(false);
  });
});
