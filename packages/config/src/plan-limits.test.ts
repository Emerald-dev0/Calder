import { describe, expect, it } from "vitest";
import {
  COMMERCIAL_PLAN_ORDER,
  EXEMPT_TIERS,
  KNOWN_TIERS,
  LIMITED_RESOURCES,
  PLAN_LIMITS,
  PLAN_ORDER,
  RETIRED_TIERS,
  UNENFORCED_PLAN_LIMITS,
  UnassignablePlanTierError,
  assertAssignableTier,
  isCommercialTier,
  USAGE_WARNING_RATIOS,
  checkInboundAllowance,
  checkResourceLimit,
  currencyForCountry,
  formatPlanPrice,
  inboundUpgradeTier,
  planInboundEmailsLimit,
  planDisplayName,
  planEmailsLimit,
  planFor,
  planWarningThresholds,
  isExemptTier,
  resourceLimit,
  upgradeTierFor,
} from "./plan-limits";

/**
 * The catalogue is read by every surface, so its numbers are asserted here
 * rather than in each consumer. If a plan value changes, this suite changes
 * with it — and the diff explains itself.
 */
describe("plan catalogue", () => {
  it("sells exactly four commercial plans, with the sanctioned display names", () => {
    // ADR-062: the tier ids are historical, the names are what customers read.
    // `pro` is sold as Growth, `scale` is on sale again after being retired.
    expect(COMMERCIAL_PLAN_ORDER).toEqual(["free", "starter", "pro", "scale"]);
    expect(COMMERCIAL_PLAN_ORDER.map((t) => PLAN_LIMITS[t].displayName)).toEqual([
      "Free",
      "Starter",
      "Growth",
      "Scale",
    ]);
    // PLAN_ORDER is the commercial order; it must never point at a retired tier.
    expect(PLAN_ORDER).toEqual([...COMMERCIAL_PLAN_ORDER]);
  });

  it("still knows every historical tier, including the retired ones", () => {
    expect(KNOWN_TIERS).toEqual(["free", "starter", "pro", "premium", "scale"]);
    expect(KNOWN_TIERS.map((t) => PLAN_LIMITS[t].displayName)).toEqual([
      "Free",
      "Starter",
      "Growth",
      "Premium",
      "Scale",
    ]);
    expect(RETIRED_TIERS).toEqual(["premium"]);
    for (const tier of KNOWN_TIERS) {
      expect(PLAN_LIMITS[tier].retired, tier).toBe(
        (RETIRED_TIERS as readonly string[]).includes(tier)
      );
    }
  });

  it("classifies tiers for assignment without touching resolution", () => {
    expect(isCommercialTier("free")).toBe(true);
    expect(isCommercialTier("starter")).toBe(true);
    expect(isCommercialTier("pro")).toBe(true);
    expect(isCommercialTier("premium")).toBe(false);
    expect(isCommercialTier("scale")).toBe(true);
    expect(isCommercialTier("gold")).toBe(false);
    expect(isCommercialTier(null)).toBe(false);
  });

  it("resolves a retired tier to its own historical limits, never to Free", () => {
    expect(planFor("premium").displayName).toBe("Premium");
    expect(planFor("premium").emailsPerMonth).toBe(250_000);
    expect(planFor("premium").projects).toBe(50);
    expect(planDisplayName("premium")).toBe("Premium");
    expect(PLAN_LIMITS.premium.retired).toBe(true);
    // Scale was retired and is back on sale, with real numbers.
    expect(planFor("scale").retired).toBe(false);
    expect(planFor("scale").emailsPerMonth).toBe(200_000);
  });

  it("rejects retired and unknown tiers for new assignments", () => {
    expect(assertAssignableTier("pro")).toBe("pro");
    expect(assertAssignableTier("free")).toBe("free");
    expect(assertAssignableTier("scale")).toBe("scale");
    for (const tier of ["premium", "gold", "", null, undefined]) {
      expect(() => assertAssignableTier(tier), String(tier)).toThrow(UnassignablePlanTierError);
    }
    try {
      assertAssignableTier("premium");
    } catch (err) {
      expect(err).toBeInstanceOf(UnassignablePlanTierError);
      expect((err as UnassignablePlanTierError).code).toBe("plan_not_assignable");
      expect((err as UnassignablePlanTierError).retired).toBe(true);
      expect((err as UnassignablePlanTierError).message).toContain("Premium is retired");
    }
  });

  it("matches the approved email allowances", () => {
    expect(planEmailsLimit("free")).toBe(3_000);
    expect(planEmailsLimit("starter")).toBe(10_000);
    expect(planEmailsLimit("pro")).toBe(50_000);
    expect(planEmailsLimit("premium")).toBe(250_000);
    expect(planEmailsLimit("scale")).toBe(200_000);
  });

  it("matches the approved resource limits", () => {
    const table = {
      free: { projects: 1, domains: 1, senders: 5, seats: 1, receivingDomains: 1 },
      starter: { projects: 3, domains: 2, senders: 10, seats: 3, receivingDomains: 2 },
      pro: { projects: 10, domains: 5, senders: 25, seats: 5, receivingDomains: 5 },
      scale: { projects: 25, domains: 15, senders: 60, seats: 10, receivingDomains: 15 },
      premium: { projects: 50, domains: 50, senders: 100, seats: 15, receivingDomains: 50 },
    } as const;
    for (const [tier, expected] of Object.entries(table)) {
      for (const resource of LIMITED_RESOURCES) {
        expect(resourceLimit(tier, resource), `${tier}.${resource}`).toBe(
          expected[resource as keyof typeof expected]
        );
      }
    }
    // No commercial plan is uncapped any more: Scale replaced "contact us"
    // with published numbers, which is the whole point of the price book.
    for (const tier of COMMERCIAL_PLAN_ORDER) {
      for (const resource of LIMITED_RESOURCES) {
        expect(resourceLimit(tier, resource), `${tier}.${resource}`).not.toBeNull();
      }
    }
  });

  it("records retention per tier and enforces it since the sweep landed", () => {
    expect(PLAN_LIMITS.free.retentionDays).toBe(7);
    expect(PLAN_LIMITS.starter.retentionDays).toBe(30);
    expect(PLAN_LIMITS.pro.retentionDays).toBe(90);
    expect(PLAN_LIMITS.scale.retentionDays).toBe(180);
    expect(PLAN_LIMITS.premium.retentionDays).toBe(90);
    for (const tier of KNOWN_TIERS) expect(PLAN_LIMITS[tier].gmailSenders).toBe(2);
    expect(PLAN_LIMITS.free.dailySendCap).toBe(100);
    expect(PLAN_LIMITS.premium.dailySendCap).toBeNull();
    // Retention left this list when `enforceRetention` started applying it.
    expect([...UNENFORCED_PLAN_LIMITS]).toEqual(["gmailSenders", "inboundStorageMb"]);
  });

  it("never approves the contacts allowance", () => {
    for (const tier of KNOWN_TIERS) {
      expect(PLAN_LIMITS[tier].contacts.approved).toBe(false);
    }
  });

  it("prices NGN and USD independently, removed the old Pro figures", () => {
    expect(formatPlanPrice("free", "NGN")).toBe("₦0");
    expect(formatPlanPrice("free", "USD")).toBe("$0");
    expect(formatPlanPrice("starter", "NGN")).toBe("₦9,500");
    expect(formatPlanPrice("starter", "USD")).toBe("$7");
    expect(formatPlanPrice("pro", "NGN")).toBe("₦25,900");
    expect(formatPlanPrice("pro", "USD")).toBe("$19");
    expect(formatPlanPrice("scale", "NGN")).toBe("₦94,900");
    expect(formatPlanPrice("scale", "USD")).toBe("$69");
    expect(formatPlanPrice("premium", "NGN")).toBe("₦75,000");
    expect(formatPlanPrice("premium", "USD")).toBe("$65");
    // Naira is a regional price, not a conversion of the dollar price: ₦9,500
    // is not ₦5 × the FX rate, and it must not be recomputed from USD anywhere.
    expect(formatPlanPrice("starter", "NGN")).not.toBe("₦7");
  });

  it("charges Nigeria the naira list and every other country the dollar list", () => {
    expect(currencyForCountry("NG")).toBe("NGN");
    expect(currencyForCountry("ng")).toBe("NGN");
    expect(currencyForCountry(" NG ")).toBe("NGN");
    expect(currencyForCountry("US")).toBe("USD");
    expect(currencyForCountry("GB")).toBe("USD");
    expect(currencyForCountry("GH")).toBe("USD");
    // An account that has not declared a country is billed in naira: it is the
    // rail the merchant account can always settle, and it is a published price
    // list rather than a conversion. Declaring a country moves it to dollars.
    expect(currencyForCountry(null)).toBe("NGN");
    expect(currencyForCountry(undefined)).toBe("NGN");
    expect(currencyForCountry("")).toBe("NGN");
  });

  it("prices every commercial plan in both currencies, with no nulls", () => {
    for (const tier of COMMERCIAL_PLAN_ORDER) {
      for (const currency of ["NGN", "USD"] as const) {
        const amount = PLAN_LIMITS[tier].price[currency];
        expect(amount, `${tier}.${currency}`).not.toBeNull();
        expect(Number.isInteger(amount), `${tier}.${currency} integers`).toBe(true);
      }
    }
    // Naira is not a conversion of the dollar price: the two lists differ by
    // more than a rounding error at every paid tier.
    for (const tier of ["starter", "pro", "scale"] as const) {
      const usd = PLAN_LIMITS[tier].price.USD!;
      const ngn = PLAN_LIMITS[tier].price.NGN!;
      expect(ngn / 100, `${tier} naira is a price, not a rate`).not.toBe(usd / 100);
    }
  });

  it("falls back to Free for an unknown or missing tier", () => {
    expect(planFor(null).displayName).toBe("Free");
    expect(planFor("").displayName).toBe("Free");
    expect(planFor("gold").displayName).toBe("Free");
    expect(planEmailsLimit("gold")).toBe(3_000);
    expect(planDisplayName(undefined)).toBe("Free");
  });
});

describe("warning thresholds", () => {
  it("are computed from the allowance, not hardcoded per plan", () => {
    expect(planWarningThresholds("free")).toEqual([1_500, 2_400]);
    expect(planWarningThresholds("starter")).toEqual([5_000, 8_000]);
    expect(planWarningThresholds("pro")).toEqual([25_000, 40_000]);
    expect(planWarningThresholds("scale")).toEqual([100_000, 160_000]);
    expect(planWarningThresholds("premium")).toEqual([125_000, 200_000]);
  });

  it("are exactly the ratios of the limit for every metered plan", () => {
    for (const tier of KNOWN_TIERS) {
      const limit = planEmailsLimit(tier);
      if (limit === null) continue;
      expect(planWarningThresholds(tier)).toEqual(USAGE_WARNING_RATIOS.map((r) => limit * r));
    }
  });

  it("are never empty for a plan on sale: every commercial plan is metered", () => {
    for (const tier of COMMERCIAL_PLAN_ORDER) {
      expect(planWarningThresholds(tier).length, tier).toBe(USAGE_WARNING_RATIOS.length);
    }
  });
});

describe("checkResourceLimit", () => {
  it("allows creation below the ceiling", () => {
    const d = checkResourceLimit("free", "projects", 0);
    expect(d.allowed).toBe(true);
    expect(d.limit).toBe(1);
  });

  it("refuses creation at the ceiling with a code, a message and an upgrade pointer", () => {
    const d = checkResourceLimit("free", "projects", 1);
    expect(d.allowed).toBe(false);
    expect(d.code).toBe("plan_limit_reached");
    expect(d.limit).toBe(1);
    expect(d.used).toBe(1);
    expect(d.message).toContain("Free");
    // Free now has one project, so Starter is the first plan that raises it.
    expect(d.upgradeTier).toBe("starter");
    expect(d.upgradeDisplayName).toBe("Starter");
  });

  it("lets an over-limit workspace keep what it has but add nothing", () => {
    // Grandfathering: 9 domains on a 2-domain plan is legal; a 10th is not.
    const d = checkResourceLimit("free", "domains", 9);
    expect(d.allowed).toBe(false);
    expect(d.code).toBe("plan_limit_reached");
  });

  it("never recommends a retired plan when no commercial plan raises the ceiling", () => {
    const d = checkResourceLimit("premium", "seats", 15);
    expect(d.allowed).toBe(false);
    expect(d.upgradeTier).toBeNull();
    expect(d.upgradeDisplayName).toBeNull();
    expect(d.message).toContain("Contact us");
  });

  it("enforces the top plan too", () => {
    // Scale is on sale with published numbers, so it is capped like the rest.
    expect(checkResourceLimit("scale", "domains", 14).allowed).toBe(true);
    expect(checkResourceLimit("scale", "domains", 15).allowed).toBe(false);
  });

  it("fails closed for an unknown tier", () => {
    expect(checkResourceLimit("gold", "projects", 3).allowed).toBe(false);
  });

  it("never blocks the internal or test tiers, like the quota path", () => {
    // `packages/db/src/usage.ts` returns reason "internal-org" / "test-env"
    // before consulting a ceiling. The resource check must agree: an internal
    // workspace on project 40 is not "over Beginner's limit of 3".
    for (const tier of EXEMPT_TIERS) {
      for (const resource of LIMITED_RESOURCES) {
        const d = checkResourceLimit(tier, resource, 10_000);
        expect(d.allowed, `${tier}.${resource}`).toBe(true);
        expect(d.limit, `${tier}.${resource}`).toBeNull();
        expect(d.code).toBeUndefined();
      }
    }
    expect(isExemptTier("internal")).toBe(true);
    expect(isExemptTier("n/a")).toBe(true);
    expect(isExemptTier("free")).toBe(false);
    expect(isExemptTier(undefined)).toBe(false);
    expect(isExemptTier("")).toBe(false);
  });

  it("still resolves a display name for an exempt tier without pretending it is a plan", () => {
    // The lookup falls back to Beginner's *name* for unknown strings, but the
    // decision above never consults a limit, so nothing is gated.
    expect(checkResourceLimit("internal", "seats", 99).allowed).toBe(true);
    expect(planDisplayName("internal")).toBe("Free");
  });

  it("skips tiers that do not raise this particular ceiling", () => {
    expect(upgradeTierFor("free", "domains")).toBe("starter"); // 1 → 2
    expect(upgradeTierFor("starter", "domains")).toBe("pro"); // 2 → 5
    expect(upgradeTierFor("starter", "projects")).toBe("pro"); // 3 → 10
    expect(upgradeTierFor("pro", "projects")).toBe("scale"); // 10 → 25
    // Retired tiers have no commercial successor and are never suggested.
    expect(upgradeTierFor("premium", "projects")).toBeNull();
    expect(upgradeTierFor("scale", "projects")).toBeNull();
    expect(upgradeTierFor("free", "projects")).toBe("starter");
  });

  it("uses the right noun for a single seat", () => {
    const d = checkResourceLimit("free", "seats", 1);
    expect(d.message).toContain("1 team seat and");
  });
});

describe("inbound allowance", () => {
  it("is its own dimension, never derived from the outbound allowance", () => {
    // A 10,000-outbound plan is not a 10,000-inbound plan by accident.
    const table = {
      free: 500,
      starter: 2_000,
      pro: 10_000,
      scale: 50_000,
      premium: 50_000,
    } as const;
    for (const [tier, expected] of Object.entries(table)) {
      expect(planInboundEmailsLimit(tier), tier).toBe(expected);
      expect(planInboundEmailsLimit(tier), tier).not.toBe(planEmailsLimit(tier));
    }
    expect(planInboundEmailsLimit("scale")).toBe(50_000);
    // Unknown tiers fail closed to Beginner, exactly as the outbound side does.
    expect(planInboundEmailsLimit("gold")).toBe(500);
    expect(planInboundEmailsLimit(undefined)).toBe(500);
  });

  it("admits messages below the ceiling and refuses at it, with an upgrade pointer", () => {
    expect(checkInboundAllowance("free", 0).allowed).toBe(true);
    expect(checkInboundAllowance("free", 499).allowed).toBe(true);

    const refused = checkInboundAllowance("free", 500);
    expect(refused.allowed).toBe(false);
    expect(refused.code).toBe("inbound_quota_exhausted");
    expect(refused.limit).toBe(500);
    expect(refused.received).toBe(500);
    expect(refused.message).toContain("Free");
    expect(refused.message).toContain("inbound");
    expect(refused.upgradeTier).toBe("starter");
    expect(refused.upgradeDisplayName).toBe("Starter");
  });

  it("refuses at the top plan's real inbound ceiling", () => {
    const d = checkInboundAllowance("scale", 50_000);
    expect(d.allowed).toBe(false);
    expect(d.limit).toBe(50_000);
    // Nothing above Scale raises the ceiling, so no upgrade is suggested.
    expect(d.upgradeTier).toBeNull();
  });

  it("exempts internal workspaces the same way the send path does", () => {
    for (const tier of EXEMPT_TIERS) {
      expect(checkInboundAllowance(tier, 999_999).allowed).toBe(true);
    }
  });

  it("points at the next plan that actually raises the ceiling", () => {
    expect(inboundUpgradeTier("free")).toBe("starter");
    expect(inboundUpgradeTier("starter")).toBe("pro");
    expect(inboundUpgradeTier("pro")).toBe("scale");
    expect(inboundUpgradeTier("premium")).toBeNull();
  });
});
