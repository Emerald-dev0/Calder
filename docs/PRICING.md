# Calder Pricing, Architecture & Unit Economics Gate

> Status (2026-11-08, ADR-062): **four plans, two regional currencies.** Free,
> Starter, Growth and Scale are sold; Premium is retired. Nigerian billing
> addresses pay naira, everyone else pays US dollars, and the two lists are
> separate price points rather than FX conversions. Checkout runs through
> Paystack; paid checkout stays disabled until the merchant account and plan
> codes are configured. The catalogue in `packages/config/src/plan-limits.ts`
> and `credits.ts` is the single source of every limit and price. See
> [BILLING.md](BILLING.md), [CREDITS.md](CREDITS.md),
> [PAYSTACK.md](PAYSTACK.md) and [API-LIMITS.md](API-LIMITS.md).

Status: **revised 2026-11-08** (ADR-062 — four commercial plans: Free, Starter,
Growth, Scale; Premium retired; naira and dollar price lists both live). This
supersedes the "USD only" position of ADR-058 and the three-plan catalogue of
ADR-057 **on currency and on tier count only**. The catalogue itself lives in
`packages/config/src/plan-limits.ts` — limits, prices and display names — and
every surface reads from there: the dashboard, the API's quota errors, the
marketing site (`apps/web/lib/plans.ts` is a projection of it) and the database
seed. See ADR-024 (original decision), ADR-045 (five tiers), ADR-057 (Premium
and Scale retired), ADR-058 (USD only) and **ADR-062** (this price book).

### Tier ids versus plan names

The database enum still stores `free`, `starter`, `pro`, `premium`, `scale`.
Customers read **Free, Starter, Growth, Scale**: `pro` is sold as Growth, and
`scale` is on sale again after being retired. Renaming an enum value would be a
migration against live subscription rows for no customer-visible gain, so only
the display names moved.

### How a price change reaches the database

Prices are configuration in three places, in this order: `plan-limits.ts` and
`credits.ts` are the source, the marketing site projects from them, and the
`plans`/`plan_prices` rows are the copy the dashboard reads.

`pnpm --filter @calder/db seed` **upserts** those rows by fixed id, so editing
the catalogue and re-running it corrects the database instead of leaving the
first seeded amount authoritative forever. Before this, `onConflictDoNothing`
meant a price change silently applied to the website and not to the catalogue —
the two then disagreed, and only one of them was visible to a customer.

Both naira and dollar rows are seeded into `plan_prices` and both are printed on
the site (ADR-062). The re-seed also updates `plans.name`, so a renamed tier does
not keep its old label in the database while the website shows the new one.

## 1. The model

|                   |      Free |    Starter |      Growth |       Scale |
| ----------------- | --------: | ---------: | ----------: | ----------: |
| Price (NGN / mo)  |    **₦0** | **₦9,500** | **₦25,900** | **₦94,900** |
| Price (USD / mo)  |    **$0** |     **$7** |     **$19** |     **$69** |
| Emails / month    |     3,000 |     10,000 |      50,000 |     200,000 |
| Submissions / day |       100 |      1,000 |       5,000 |      20,000 |
| Projects          |         1 |          3 |          10 |          25 |
| Domains           |         1 |          2 |           5 |          15 |
| Sender identities |         5 |         10 |          25 |          60 |
| Team seats        |         1 |          3 |           5 |          10 |
| Delivery history  |    7 days |    30 days |     90 days |    180 days |
| Inbound / month   |       500 |      2,000 |      10,000 |      50,000 |
| Support           | Community |      Email |       Email |    Priority |

Premium (250,000 emails, 50 projects, 15 seats) is **retired from the commercial
offering**. Its catalogue entry and database enum value are retained so existing
subscriptions keep resolving to its real limits; it is not sold, not shown on
`/pricing`, and cannot be assigned through any workflow. See §6.

The paid daily caps (1,000 / 5,000 / 20,000) are **confirmed 2026-11-08**. The
price book did not state them; they are ten days of full-blast use at each
monthly volume, so a customer who spreads sends across the month never meets the
cap, and one who front-loads a launch day has 10× headroom over a normal day.
Free's 100/day is from the price book itself.

Free also keeps a **500 inbound email** allowance that the price book does not
grant. Confirmed 2026-11-08 as a deliberate exception: Calder's own internal
tenant runs on the free tier, so a zero there would take the product's own
mailbox down. Starter and above follow the price book.

The API-key allowances quoted in the price book (1 / 5 / 15 / 30) are **not in
the catalogue**: there is no per-plan API-key limit in the schema, so there is
nothing to enforce or print. Adding one is a new gate, not a price change.

Not claimed on any plan, because nothing enforces it: log retention periods,
per-plan environments, tier-restricted key scopes, or webhook replay as a paid
feature. Scoped keys, webhook replay and audit logs work on every plan today.

Marketing allowances (contacts, not sends): 1,000 / 10,000 / 50,000 / Custom.
**Unapproved draft** — carried in config as `contacts` with `approved: false`,
never rendered in the Usage UI, not enforced.

Marketing itself is **not part of this release**. The suite is no longer
described as "in development and included"; every public column, the dashboard
and the API state Coming Soon. Broadcast and audience endpoints return
`403 feature_not_available`, and their dashboard destinations are disabled.

### What is enforced, and when

**Projects, domains, sender identities and team seats** are enforced
when a resource is created. Existing resources are grandfathered: nothing
is deleted or disabled because a plan changed. A refusal carries
`plan_limit_reached`, the limit, the current count and an upgrade pointer that
skips any tier which would not actually raise that ceiling.

Free also has an enforced limit of 100 accepted live emails per organization per
UTC day, alongside the 3,000-per-billing-period ceiling. Queued and failed emails
count once accepted; test-key traffic does not. All projects and sending routes
share this limit; connected Gmail has additional account-level limits. Recorded
but not enforced: Gmail sender count and inbound storage.

Usage warnings are computed from the allowance at 50% and 80% — 1,500 / 2,400
on Free, 5,000 / 8,000 on Starter, 25,000 / 40,000 on Growth and
100,000 / 160,000 on Scale. A grandfathered Premium subscription keeps its
125,000 / 200,000 thresholds. No per-plan threshold is ever typed by hand.

**Positioning rule.** The tiers are not a volume ladder. They are a capability
ladder, and every public surface must read that way:

```
Free    → I can build.
Starter → I can grow.
Growth  → I can ship.
Scale   → I send at volume.
```

Concretely: Free is a real plan (API, templates, logs, webhooks, analytics at a
small scale) because the developer who evaluates Calder must not need a card to
find out whether it works. Starter raises the ceiling for a project that has
outgrown it. Growth is the plan the waitlist flow lands on: 2,000 contacts × a
five-email journey is 10,000 sends — exactly one Starter month — and the sixth
step or any transactional mail pushes the same workspace onto Growth. Scale is
the top plan with published numbers, not "contact us": the upgrade pointer
reaches it and then stops.

## 2. Currency rules

- **Two regional price lists (ADR-062).** Naira for Nigerian billing addresses,
  US dollars everywhere else. The naira figures are separate price points, not
  FX conversions: ₦9,500 is not $7 × the exchange rate, and nothing computes one
  from the other. Both are printed on the pricing page and neither is presented
  as a discount on the other.
- The naira price exists for the local market's advantage (local rails, lower
  card friction, price stability); the dollar price exists for everyone else.
- Reprice triggers are calendar-reviewed quarterly: sustained NGN/USD drift
  (>15%), SES price change, or a material shift in the unit-economics model
  below.

Checkout has not caught up with the currency decision: it is **USD only**
(`assertUsd` in `apps/api/src/services/billing.ts`). A Nigerian card must be
charged naira by Paystack, so the checkout path needs a currency decision per
billing country before paid checkout is switched on. Paystack plan codes are
`PAYSTACK_PLAN_<TIER>` — Starter, Pro (sold as Growth) and Scale.

## 2a. Payment processor fees (Bachs, verified 2026-10-22)

Billing is not built yet. These are the verified standard fees, recorded so the
margin model in §4 uses real numbers when the Bachs phase starts:

| Rail                      | Fee                       |
| ------------------------- | ------------------------- |
| NGN direct bank transfer  | 1.5%, capped at ₦2,000    |
| NGN virtual accounts      | 1.0%, capped at ₦300–₦500 |
| NGN local cards           | 2.0%                      |
| USD / international cards | 5.0% + $0.40              |

**ADR-062 changes the fee basis to Paystack**: 1.5% + ₦100 on local naira
payments. On a ₦9,500 Starter payment that is ₦242.50 (2.6%); on ₦25,900 it is
₦488.50 (1.9%); on ₦94,900 it is ₦1,523.50 (1.6%). The Bachs numbers below are
retained because they are verified and may still be the actual rail, but the
margin tables in ADR-062 assume Paystack.

Two consequences worth remembering: a ₦5,000 Starter payment nets at most
₦4,925 before provider and infra costs, and the $5 Starter payment loses 5% plus
40¢ — 13% — before anything else. Starter is therefore a volume-and-conversion
tier, not a margin tier, and the ₦2,000 cap makes annual/larger NGN payments
cheaper per naira than many small ones.

## 2b. AI allowance and overage top-ups — decided, not built

The price book prices AI separately from email and gives every plan a monthly
_upstream cost_ allowance, not a credit count:

| Plan    | AI allowance / month |
| ------- | -------------------: |
| Free    |                $0.05 |
| Starter |                $0.25 |
| Growth  |                $1.00 |
| Scale   |                $3.00 |

Rules attached to it: AI is metered separately from sends (an AI campaign that
never sends must not consume an email quota); 1 credit is defined as $0.001 of
upstream cost, sold at 1,000 credits for $2; there is **no unlimited AI plan**;
and the control plane holds a hard spending cap per organization.

**Nothing enforces any of this yet.** There is no `ai_usage`, `ai_credits` or
allowance column anywhere in the schema, and no code path meters a token. Until
those tables exist, the allowances above are a product promise with no meter
behind them, and they must not be printed as an included feature.

Two existing products collide with the price book and must not both ship
unlabelled:

| Existing (`credits.ts`)                                     | Price book counterpart                                                                    |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `CREDIT_PACKS` Small: 1,000 sends for $2                    | AI credits: 1,000 for $2 — a different product at the same price                          |
| `CREDIT_PACKS` Medium: 3,000 for $5 / Large: 10,000 for $15 | Overage top-ups: $0.45 / 1,000, $4.50 / 10,000, $22.50 / 50,000 (₦650 / ₦6,500 / ₦32,500) |
| `DAILY_BURST_PASS`: +1,000/day for $1                       | No price-book equivalent; it is an email-capacity product                                 |

Decision needed before billing ships: are prepaid _sends_ a product at all any
more, or does the overage table replace `CREDIT_PACKS` entirely? The two $2
products are the sharp edge — one buys 1,000 emails, the other buys 1,000 AI
credits, and a customer shown both without a label will assume they are the same
thing.

## 3. Marketing allowances, and why they are separate

Transactional (OTPs, resets, receipts, invoices, security alerts, order updates)
and marketing (newsletters, launches, promotions, lifecycle) travel the same
pipeline but never the same reputation: separate suppression, separate consent,
separate rate limits, separate allowance.

- Marketing allowances are counted in **contacts**, so a large list never eats
  the transactional quota that keeps logins working.
- Conversely, campaign volume never inflates the transactional bill.
- The marketing suite (campaigns, audiences, segments, automations, preference
  center) is **planned for every plan, including Free**, and is excluded
  from this release. Public surfaces, the dashboard and the API all say Coming
  Soon; the marketing API is disabled server-side. That status changes only with
  a product launch decision and campaign acceptance evidence
  (`apps/web/lib/site.ts` → `MARKETING_SUITE`, `packages/config/src/features.ts`).

## 4. Unit-economics model (still the gate for any change)

Per-email fully-loaded cost = sum of:

| Cost line         | Driver                                                                  | Notes                                             |
| ----------------- | ----------------------------------------------------------------------- | ------------------------------------------------- |
| Provider delivery | SES $/1k by region + data transfer                                      | Gmail transports cost ~$0 infra but cap volume    |
| Database          | rows/email (email + events + idempotency) × retention × managed-PG $/GB | events dominate; retention policy is a cost lever |
| Queue/Redis       | jobs + retries × managed-Redis $                                        | retries multiply cost, backoff design matters     |
| Logs              | bytes/log-line × volume × retention                                     | structured but sampled at scale                   |
| Event storage     | webhook attempts × payload × retention                                  | attempt history is a feature with a bill          |
| Bandwidth         | message + attachment bytes × egress $                                   | attachment caps are pricing policy                |
| Webhook delivery  | attempts × egress                                                       | customer endpoints being slow costs us            |
| Abuse/fraud       | review ops + provider penalties + suspended capacity                    | Gmail path carries highest risk weight            |
| Support           | tickets/1k users by tier                                                | free tier must be near-zero-touch                 |
| Payments          | NGN rails % + fixed, USD rail % + fixed, failed-payment retries         | local-first means local fee structures            |
| FX & volatility   | NGN/USD drift between price-set and settlement                          | reprice trigger: >15% sustained drift             |
| VAT/taxes         | Nigerian VAT where applicable                                           | price display must state tax treatment            |
| Margin            | target contribution per tier                                            | free tier is CAC, must convert or stay cheap      |

**Gate rule:** a plan (or a pricing change) does not ship until modelled
contribution margin ≥ target under p95 usage of that tier's quota, including a
10% abuse overhead assumption on free Gmail-heavy cohorts. Marketing allowances
are modelled separately: contacts cost storage and support, not delivery.

## 5. Guardrails (enforced in code, not policy docs)

- Hard limits, no silent overages. Quota exhaustion → `PLAN_LIMIT_REACHED` with
  limit, usage and reset time. Nothing is charged without an explicit choice.
- Test-key traffic is never metered. Retries and idempotent replays never
  double-count. Webhook deliveries and API reads are never billed.
- Free is capped and abuse-monitored; the free tier stays generous but
  cannot become a spam path (see `SECURITY.md` §14).
- One meter for the platform: subscriptions and prepaid credit packs both feed
  the same aggregation (ADR-020).

### §5a. What "enforced in code" concretely means (Phase 2, ADR-036)

- The limit response is HTTP 402, error code `plan_limit_reached`, on every
  ingest path (`/v1/emails`, `/v1/emails/batch`, scheduled sends, and the
  dashboard composer gate). Details carry `limit`, `usage`, `tier`,
  `periodStart` and `periodEnd`; `fix` names the upgrade route.
- The counted quantity is _accepted live sends in the current period_
  (queued mail counts — you cannot burst past the cap while it lands); the
  billed quantity is _provider-accepted sends_ written to the usage ledger
  exactly once per email (`ur_<emailId>`). Throttle and invoice deliberately
  come from different tables.
- The period is the subscription's stamped cycle when one exists
  (anniversary-preserving rollover), else the current UTC calendar month.
- Test-key sends stamp `env='test'` at ingest, deliver only through the mock
  provider (`transport:'mock'` on the record is the auditable proof), and
  are excluded from every count in this file.
- Plan ceilings: 5,000 / 10,000 / 50,000 for the three commercial plans; the
  retired Premium (250,000) and Scale (custom) values remain resolvable. The single
  machine-readable copy is `PLAN_LIMITS` in `@calder/config`; anything else
  quoting a number is a bug.

## 6. Open items

- Payment provider integration (Bachs) validation before paid plans are
  chargeable; until then Starter and Pro are listed with their planned prices
  and the checkout path is the billing work in progress.
- Annual billing, and VAT display treatment on the pricing page.
- Marketing allowance enforcement once campaigns ship (contact counting and
  consent state are the same meter question, tracked in the roadmap).

## Follow-ups this revision deliberately leaves open

1. **Retirement, not deletion — resolved 2026-11-08, revised by ADR-062.**
   Premium stays in `plan_tier` and in `PLAN_LIMITS` with `retired: true`; Scale
   was retired and is on sale again, so only Premium is now retired. The seed
   inserts exactly `COMMERCIAL_PLAN_ORDER` (Free, Starter, Growth, Scale) and
   upserts both names and prices, so historical rows survive and
   `resolveOrgTier` still returns the real tier.
   `assertAssignableTier` rejects `premium` and unknown strings before any
   write, in both the admin API (`400 plan_not_assignable`) and the
   control-plane grant action. `upgradeTierFor` never points at a retired tier.
2. **Existing subscriptions — decided 2026-11-08.** Starter (10,000) and Pro
   (50,000) keep their volumes. Pro is _named_ Growth from this revision and its
   price moves from $18 to $19: **existing Pro subscribers move to $19 at their
   next renewal**, with notice before it happens and no retroactive charge.
   Mechanically that is a new Paystack plan at $19 plus a switched
   `PAYSTACK_PLAN_PRO` — the `subscriptions` table stores `planId` and the
   provider ids, never an amount, so no row has a stale price baked into it.
   Billing is disabled today, so nobody is charged anything until checkout is
   turned on. Existing Premium (250,000) organizations are not downgraded and
   keep their limits.
3. **Marketing page — resolved 2026-11-08.** `/pricing` renders the four
   commercial cards from the catalogue, and a test fails if a retired tier
   reappears in the marketing data.
4. **Starter's environments.** Dropped from the catalogue and the comparison
   table: it was never enforced, so it is not claimed.
5. **Price discrepancy with `PRD.md` §11 — resolved 2026-11-08, re-opened by
   ADR-062.** The PRD matched ADR-057's Beginner ₦0/$0, Starter ₦5,000/$5, Pro
   ₦20,000/$18. ADR-062 replaces those figures with Free ₦0/$0, Starter
   ₦9,500/$7, Growth ₦25,900/$19 and Scale ₦94,900/$69, so PRD §11 and the
   marketing prose that quotes prices need the same pass. The catalogue, the
   site, the seed and the tests moved in this revision; PRD §11 has not.
6. **Advertised but unenforced distinctions.** Scoped keys, webhook replay,
   audit logs and per-plan environments were available to every organization
   regardless of tier. They are now either described as available on every plan
   (scoped keys, webhook replay, audit logs) or removed (environments, log
   retention). `UNENFORCED_PLAN_DIFFERENCES` in
   `packages/config/src/features.ts` records the remaining decisions.
