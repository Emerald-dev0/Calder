import { eq } from "drizzle-orm";
import { COMMERCIAL_PLAN_ORDER, PLAN_LIMITS, type CommercialPlanTier } from "@calder/config";
import { getDb, organizations, projects, plans, planPrices } from "./index.js";

/**
 * Idempotent bootstrap: the founder-owned internal tenant that Calder's own
 * mail (waitlist confirmations, onboarding, billing) is sent under.
 * Safe to re-run, conflicts are ignored, nothing is overwritten.
 */
export async function seedInternalTenant(): Promise<{ orgId: string; projectId: string }> {
  const db = getDb();
  const orgId = "org_avenor";
  const projectId = "proj_website";
  await db
    .insert(organizations)
    .values({ id: orgId, name: "Calder", slug: "calder" })
    .onConflictDoNothing();
  await db
    .insert(projects)
    .values({ id: projectId, organizationId: orgId, name: "Website", slug: "website" })
    .onConflictDoNothing();
  return { orgId, projectId };
}

const invokedDirectly =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1]?.endsWith("seed.ts") === true;

/**
 * Idempotent plan catalogue. Every value comes from `@calder/config`, so the
 * database cannot drift from the plans the application enforces.
 *
 * Only the **commercial** plans are seeded. Premium and Scale are retired:
 * their enum values and any historical plan rows are preserved (never deleted
 * here), because subscriptions may still reference them. Seeding is additive
 * and never removes a row.
 */
type SeedableTier = CommercialPlanTier;

const SEEDABLE_TIERS: SeedableTier[] = [...COMMERCIAL_PLAN_ORDER];

interface PlanSeed {
  tier: SeedableTier;
  name: string;
  prices: Array<{ currency: "NGN" | "USD"; amountCents: number }>;
}

const PLAN_SEED: PlanSeed[] = SEEDABLE_TIERS.map((tier) => {
  const plan = PLAN_LIMITS[tier];
  return {
    tier,
    name: plan.displayName,
    prices: (["NGN", "USD"] as const).flatMap((currency) => {
      const amountCents = plan.price[currency];
      // Scale is quoted per contract: a zero row would read as "free".
      return amountCents === null ? [] : [{ currency, amountCents }];
    }),
  };
});

export async function seedPlans(): Promise<void> {
  const db = getDb();
  for (const plan of PLAN_SEED) {
    const planId = `plan_${plan.tier}`;
    await db
      .insert(plans)
      .values({ id: planId, tier: plan.tier, name: plan.name })
      // The display name is configuration too. `Pro` became `Growth` and
      // `Beginner` became `Free` (ADR-062); a do-nothing insert would leave the
      // old name in every existing row while the site printed the new one.
      .onConflictDoUpdate({ target: plans.tier, set: { name: plan.name } });
    /**
     * `tier` is the unique key, not `id`. A row for this tier may already
     * exist under a different id (an early test or a hand seed created one),
     * in which case the insert above is a no-op and `plan_free` is absent.
     * Prices must reference the row that actually exists or the FK fails and
     * the whole catalogue stops seeding.
     */
    const [existing] = await db
      .select({ id: plans.id })
      .from(plans)
      .where(eq(plans.tier, plan.tier))
      .limit(1);
    if (!existing) continue;
    for (const price of plan.prices) {
      await db
        .insert(planPrices)
        .values({
          id: `price_${plan.tier}_${price.currency.toLowerCase()}`,
          planId: existing.id,
          currency: price.currency,
          amountCents: price.amountCents,
          interval: "month",
        })
        .onConflictDoUpdate({
          target: planPrices.id,
          // A price is configuration, and configuration has to be correctable.
          // `onConflictDoNothing` made the first seed authoritative forever:
          // changing `plan-limits.ts` and re-running the seed left the old
          // amount in the catalogue, so the database and the source of truth
          // silently disagreed. Updating is the whole point of re-seeding.
          set: {
            planId: existing.id,
            currency: price.currency,
            amountCents: price.amountCents,
            interval: "month",
          },
        });
    }
  }
}

if (invokedDirectly) {
  Promise.all([seedInternalTenant(), seedPlans()])
    .then(([{ orgId, projectId }]) => {
      console.log(`Seeded internal tenant: ${orgId} / ${projectId} + plan catalog`);
      process.exit(0);
    })
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exit(1);
    });
}
