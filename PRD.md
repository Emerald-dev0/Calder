# Calder, Product Requirements Document (v0.2)

Status: Initial public-launch preparation (2026-10-29). Requirements below are
product scope, not proof of deployment. Paid billing is not configured; Usage
must not present purchasable paid tiers or functioning upgrades. Existing quotas
remain enforced. Official SDK distribution, public SMTP and Gmail production
setup are not launch-certified. See `docs/LAUNCH-STATUS.md` for current evidence.
Category: Developer infrastructure / application communication
Primitives: Transactional email (live) + marketing email (in development)

> **Implementation reconciliation (2026-11-08).** The launch MVP is transactional
> email only and is enumerated in [docs/MVP-FEATURE-MATRIX.md](docs/MVP-FEATURE-MATRIX.md).
> SMTP (§10b), Gmail, inbound email and the marketing suite (§18) are specified
> and in some cases partly coded, but they are **not in this release**: their
> APIs and dashboard surfaces are disabled and labelled Coming Soon.
>
> **ADR-061 (2026-12-08).** Calder is **email only**: no SMS, WhatsApp or push,
> now or as a promised expansion. The next product area is lifecycle automation,
> and AI drafts into it — it never activates a sequence on its own.
>
> Pricing in §11 is reconciled with `packages/config/src/plan-limits.ts` and
> ADR-062 (2026-11-08): exactly **four commercial plans** — Free, Starter, Growth
> and Scale — with a naira list for Nigeria and a dollar list elsewhere. Premium
> is **retired**; its historical row and limits remain readable but it is not sold
> or assignable. Log-retention periods and per-plan environments are no longer
> claimed because no code enforces them.

## 1. Summary

Calder is email infrastructure for applications: transactional mail first, then lifecycle engagement. It is **email only** — no SMS, no WhatsApp, no push, neither now nor as a promised expansion (ADR-061). Growth comes from depth in email — sending, receiving, engagement, automation — not from adding channels.

Positioning: **Calder, email infrastructure for applications.** Transactional mail (OTPs, resets, receipts, alerts) and marketing mail (campaigns, lifecycle) on two streams over one pipeline, one API, one event log. Differentiation comes from developer experience + domain intelligence + debuggability + separate-stream reputation + two locally-priced currencies + distinctive design, combined, not any single feature.

## 2. Problem

Developers need application-generated transactional communication but implementing it well means handling providers, DNS/SPF/DKIM/DMARC, templates, queues, retries, webhooks, suppression, and billing, usually fragmented. Calder turns this into one coherent developer experience.

## 3. Users

**Targeting:** indie developers, startups, SaaS companies, engineering teams, plus junior developers and teams with existing SMTP-based stacks (WordPress, Laravel, Django, legacy systems) who need infrastructure without replatforming.

**First market, not ceiling:** Nigeria-first, NGN pricing, local payment rails, onboarding that assumes no domain and no budget. The product must never look geographically limited: same API, same reliability bar, global ambition. Nigeria is the wedge (accessible pricing, Gmail-first beginners, underserved builders), not the boundary.

**Not targeting:** CRM, sales engagement, or a drag-and-drop page builder. Marketing email _is_ in scope from 2026-09-14 (ADR-025), as a second stream over the same pipeline, not a separate product sold separately.

## 4. Core model

```
Organization (billing/ownership boundary)
 └── Projects (app/environment separation)
 ├── API Keys (test/live)
 ├── Transports (gmail → ses → managed; default per project)
 ├── Domains
 ├── Templates
 └── Emails → Events
```

## 5. Core modules (MVP scope)

Email API, **SMTP gateway (same pipeline, project-scoped credentials)**, **transport abstraction + Gmail Quickstart (OAuth, capped, graduates to domains)**, domain verification (DNS-based), async queue + worker, provider abstraction (SES first), retries with backoff, idempotency, full email event lifecycle, signed/retried webhooks, usage metering from authoritative records, basic dashboard, NGN-first billing integration.

## 6. Post-MVP

Templates (+ playground: pick welcome/OTP/receipt → preview → test → publish → copy code), OTP infrastructure, advanced analytics, scheduling, batch sending, suppression management UI, domain health dashboard, Vercel hosted-domain verification, additional SDKs, campaign architecture (audiences, consent, scheduling, designed, not built; see §18), automations (event → condition → delay → email; priced separately), inbound email (user → Calder → app webhook), CLI (`calder doctor` diagnostics first), MCP server for coding agents, migration assistant (Resend/Postmark mapping guides + codemod, guides, never API cloning), Email Debugger (per-email trace view), "why didn't it arrive" explainer.

## 7. Later

Multi-provider failover, advanced deliverability tooling, dedicated IPs, roles/SSO, regional infrastructure, enterprise controls.

## 8. Distinctive feature: hosted-project domain verification

Verifying a developer controls a `*.vercel.app` project doesn't by itself satisfy SPF/DKIM/DMARC on a zone they don't control. **Open problem**, see `docs/DECISIONS.md` ADR-005. Candidate resolution: send via an Calder-managed subdomain mapped to the verified project rather than literally sending "from" the platform-hosted address.

## 9. OTP infrastructure, status undecided (MVP vs. immediately post-MVP)

Email-based OTP: create/verify challenge, expiration, attempt limits, replay prevention, rate limiting, audit events.

## 10. API conventions

Versioned from first release (`/v1/...`). Predictable error shape: `{ error: { code, message, request_id } }`. API keys: `test`/`live`, hashed at rest, prefixed, revocable, rotatable.

## 10b. Two interfaces, one pipeline

Calder exposes **REST API** (modern applications, SDKs) and **SMTP** (`smtp.calder.com:587`, STARTTLS; project-scoped username + generated secret) for existing stacks and SMTP-native libraries (Nodemailer, smtplib, Laravel/Django mailers, etc.). Both converge into the same ingestion → queue → worker → provider pipeline: one email model, one event lifecycle, one usage meter, one billable event. SMTP is a standard-protocol interface, not a second delivery system. No anonymous relay, ever, authentication and TLS are mandatory. Full spec: `docs/SMTP.md`.

## 11. Pricing (reconciled 2026-11-08 with ADR-062; originally locked 2026-09-14)

Free plan and no-domain project emails carry a “Sent with Calder” footer and abuse reporting link. Paid projects with a verified domain may remove it in settings; eligibility is checked at delivery.

| Plan    | USD/mo | NGN/mo    | Emails / month | Daily | Projects | Domains | Team | Support   |
| ------- | ------ | --------- | -------------- | ----- | -------- | ------- | ---- | --------- |
| Free    | $0     | ₦0        | 3,000          | 100   | 1        | 1       | 1    | Community |
| Starter | $7     | ₦9,500    | 10,000         | 1,000 | 3        | 2       | 3    | Email     |
| Growth  | $19    | ₦25,900   | 50,000         | 5,000 | 10       | 5       | 5    | Email     |
| Scale   | $69    | ₦94,900   | 200,000        |20,000 | 25       | 15      | 10   | Priority  |

Naira and dollar prices are separate regional price points, not conversions:
Nigerian billing addresses pay the naira list, everyone else pays the dollar
list (ADR-062, which supersedes ADR-058's USD-only position). The database tier
ids are older than the names — `pro` is sold as Growth, and `scale` came back
from retirement — so the catalogue, not marketing copy, decides what a plan is.

Premium is **retired from the commercial offering**. Existing subscriptions keep
their limits and are not downgraded, but the tier is not sold, not shown on
`/pricing` and cannot be assigned. AI usage is metered separately from email and
priced per plan; overage is sold as top-ups ($0.45 / 1,000). Neither has an
enforcement path yet. Payments are not live: these are catalogue prices, not a
working checkout.

Not claimed on any plan because nothing enforces it: log-retention periods,
per-plan environments, tier-restricted key scopes or webhook replay. Scoped API
keys, webhook replay and audit logs are available on every plan today.

Marketing allowances, counted in **contacts**, are **not part of this release**.
The marketing suite (campaigns, audiences, segments, automations, preference
centre) is Coming Soon on every plan, including Free; its API returns
`403 feature_not_available` and its dashboard surfaces are disabled. When it
ships, transactional and marketing streams keep separate suppression, consent,
rate limits and allowances.

Rules (unchanged, and now enforced by ADR-024):

- Naira and dollar figures are separate local price points, never an FX
  conversion. Hard limits over overages.
- `apps/web/lib/plans.ts` is the single public source of truth; the pricing page,
  comparison tables, FAQ and structured data read from it.
- The unit-economics gate in `docs/PRICING.md` §4 applies to any change to this
  table, including marketing allowances.
- No value may be hardcoded anywhere outside plan-configuration tables and that
  file.

## 12. Payments

Local-first, not local-only: NGN via Nigerian rails first, USD/international next. Provider abstraction stays clean enough for either; no Stripe-only assumptions, no speculative provider builds. Calder's billing system owns subscription state, updated via webhook, never the payment provider directly.

## 18. Transports & graduation (new)

Sending flows through per-project **transports** (`project_transports`): Gmail (OAuth-connected, capped, for development and small apps), SES, and future managed infrastructure. The API, keys, logs, templates, and events never change when the transport does, switching is configuration, not reintegration.

**Gmail Quickstart:** no domain required. OAuth (`gmail.send` plus Google identity scopes, never passwords), encrypted tokens, 20 sends during the first 24 hours from the first Gmail acceptance, then 100 per UTC day per account; reservations and remaining allowance surfaced transparently. Unknown outcomes count conservatively. When the app grows, Calder prompts domain verification and graduates the project to production infrastructure.

**Campaigns vs transactional (two streams, one pipeline):** transactional (OTP, receipts, resets, notifications) is live. Marketing (audiences, consent, unsubscribe, scheduling, batching, analytics) is in development on the same pipeline with its own suppression, consent, rate limits and contact allowance, never "one send × 10,000", and never sharing reputation with application mail. No bulk mail through Gmail, ever. See ADR-025.

## 19. Abuse posture (new)

Per-account/project/transport limits, rate limiting, suppression, bounce/complaint tracking, throttling, suspension + revocation + audit trails. Gmail-connected accounts get the most conservative limits in the system. Calder must never become a spam relay, see `SECURITY.md` §14 and `ARCHITECTURE.md` §5b.

## 20. One-time purchases & credits (new)

Subscriptions aren't the only way to pay, critical where cards are scarce:

- **Email packs** (e.g. 10k sends, no expiry for 12 months): consumed after plan quota. Prepaid via bank transfer or card. The core NGN-friendly mechanic.
- **Domain slots** beyond plan limits, **extended log retention** (only once a purge/retention mechanism exists), **priority support incidents**, small, legible, one-click.
- **Credits ledger** (specified, built with billing): purchase → ledger credit → consumed by metered sends → auditable. Never negative, never estimated; reconciliation identical to subscriptions.
- Never: ads in emails, selling data, throttling free into uselessness to force upgrades.

## 13. Design & brand direction

Calder's visual identity is a defined product requirement, not an afterthought, see `docs/DESIGN.md` for the full system ("Editorial Infrastructure": technical precision with restrained, cinematic art direction). Every page must have an articulable visual idea; "it's just a dashboard" is not an acceptable answer. Marketing surfaces are expressive/editorial; the dashboard is precise/dense/functional, same universe, different register.

## 14. Tooling philosophy

Prefer CLI tooling (GitHub CLI, Vercel CLI, database migration CLIs, etc.) over manual dashboard operations wherever one exists, see `AGENTS.md` § "CLI-first tooling" for the full rule set. This keeps operations scriptable, auditable, and reproducible, and matters especially for AI-agent-driven work.

## 15. North star metric

**Successful transactional communications delivered through Calder.** Key supporting metric: time to first successful delivery.

## 16. What we will NOT do

Immediately: build microservices everywhere, support every email provider, add SMS/WhatsApp/push channels, build every automation shape before one works end to end, build a complex AI layer before the engine it writes into exists, add trendy dependencies without reason, expose internal services publicly, create documentation nobody reads, let AI agents invent architecture or visual style outside `docs/DESIGN.md`, optimize for imaginary scale.

## 17. Decision log

**Decided:** name (Calder; Avenor renamed, legacy `org_avenor`/`proj_website` seed IDs and `avenor_sk_` key verification retained for compat, see report), Nigeria-first wedge with global bar, developer-first positioning, transactional-first, email as first primitive, transport abstraction (Gmail → SES → managed), Gmail Quickstart via OAuth (never passwords), PostgreSQL, TypeScript, Next.js, Hono, Drizzle, Redis-compatible infra, Lenis for smooth scroll, queue-based delivery, provider abstraction, AWS SES as initial provider, NGN-first pricing hypothesis, local-first billing abstraction, monorepo, compact doc strategy, AGENTS.md doc-evolution rule, "Editorial Infrastructure" design direction, CLI-first tooling philosophy, production-first engineering philosophy.

**Not yet locked:** primary domain, final hosting providers, queue/Redis provider, final Bachs integration, final pricing (see `docs/PRICING.md` gate), exact Vercel verification mechanism, first SDK release date, OTP in-MVP-or-not, exact failover strategy, SMTP gateway deploy topology (see ADR-014), managed TCP-LB provider, attachment caps, `X-Calder-*` header set, port 465 on day one.

**Explicitly not the product:** automating personal Gmail SMTP accounts outside our OAuth flow; bulk campaigns through Gmail; "Resend, but cheaper" as an identity (useful internally, never the headline).
