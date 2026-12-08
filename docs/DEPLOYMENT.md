# Deployment

Status: launch track active, queue (BullMQ), DB client (TLS + pooler-safe), and
cookie hardening are implemented; providers/hosting below are decided unless
marked otherwise.

## Environments

`development → staging → production`. Production data never reachable from local dev; test/live API keys enforce this as a second guard.

## Planned deployment shape

- `apps/web`, `apps/dashboard`, Vercel (or equivalent) for web-facing surfaces, deployed via the `vercel` CLI (see `AGENTS.md` CLI-first tooling).
  Monorepo wiring: **one Vercel project per app**. When importing, set the
  **Root Directory** to `apps/web` for the marketing site and `apps/dashboard`
  for the app; framework preset Next.js. Connect both projects to the same
  GitHub repo (`Calder`); production branches deploy `main`, previews deploy
  PRs. Environment variables are set per project (see inventory below), never
  shared blindly between web and dashboard.

  **Install and build commands (exact).** Workspace packages export compiled
  `dist/`, and Vercel builds one app with nothing built yet, so a bare
  `next build` fails with `Module not found: Can't resolve
'@calder/config/plan-limits'`. Every app's `build` script therefore runs
  `node ../../scripts/ensure-config-built.mjs` as a `prebuild`: it compiles
  `@calder/config` when `dist/` is missing and does nothing when turbo already
  built it. Verified from a clean checkout with `packages/config/dist` deleted.

  **Every project now carries its own `vercel.json`** (`apps/web`, `apps/dashboard`,
  `apps/api`, plus the repo root). Vercel reads the file from the project's Root
  Directory, so the build command, output directory and function shape no longer
  depend on values typed into a dashboard months ago and forgotten. If a project
  deploys from the repo root instead of an app directory, the root `vercel.json`
  is the one that applies — it builds `apps/web`.

  | Vercel setting   | Value                                                                                                                          |
  | ---------------- | ------------------------------------------------------------------------------------------------------------------------------ |
  | Root Directory   | `apps/web` (and `apps/dashboard` for the app)                                                                                  |
  | Install Command  | `pnpm install --frozen-lockfile` (runs at the repo root; Vercel does this automatically when it detects `pnpm-workspace.yaml`) |
  | Build Command    | `pnpm build` (equals `next build`; the `prebuild` hook builds `@calder/config` first)                                          |
  | Output Directory | `.next` (Next.js default)                                                                                                      |
  | Node version     | 20.x or 22.x — `packageManager: pnpm@9.12.0` pins pnpm via Corepack                                                            |

  Alternative for a repo-root project (no Root Directory): Build Command
  `pnpm turbo run build --filter @calder/web`, Output Directory
  `apps/web/.next`. The root `vercel.json` now states exactly this, so the
  repo-root project ("calder", which also owns the CSP headers and the
  `/api/billing/webhook` rewrite) builds without any dashboard settings.

  The repo-root project needs `next` in the root `devDependencies` for Vercel's
  Next.js builder to find a version — the app's own dependency lives in
  `apps/web/package.json`, which the builder never reads from the repo root.
  Without it the deployment fails before the build starts ("No Next.js version
  detected"), which is what made `calder` red for months while `calder-web`
  built the same code fine.

  **Two settings the repo cannot provide.** A Vercel project that fails with a
  generic "Deployment has failed" while the same command passes locally is
  almost always one of these, and both live in the dashboard:

  1. **Root Directory + "Include source files outside of the Root Directory in
     the Build Step" must be enabled.** Every build here reaches outside its
     app directory: `../../scripts/ensure-workspace-built.mjs` as `prebuild`,
     and `workspace:*` dependencies that only resolve through the repo-root
     `pnpm-workspace.yaml`. With the toggle off, install fails on
     `workspace:*` and the build never starts. Turn it on for every project.
  2. **Node version ≥ 20.** The API bundle targets `node20` and the workspace
     declares `engines.node >= 20`.

  In both shapes `build` declares `dependsOn: ["^build"]`, so turbo compiles
  `@calder/config` and `@calder/ui` before the app.

  **API function discovery and bundle validation.** `api/index.js` is a
  tracked, plain-JavaScript entry that re-exports the handler and duration from
  the generated `dist/serverless.js`. It must exist in the checkout: generating
  the only file under `api/` during the build can leave Vercel with no discovered
  function, even when the build produces a valid bundle. The catch-all rewrite
  then has no function to invoke and `/health` returns Vercel `404 NOT_FOUND`.

  The build ends in `node scripts/assert-bundle.mjs`, which rejects a missing
  or suspiciously small `dist/serverless.js`. This validates the bundle, not
  Vercel's final routing or the domain assignment. `public/` deliberately has
  no index page, so a missing function cannot masquerade as a working API.

  **Diagnosing Vercel `404 NOT_FOUND` on `/health`.** This is different from
  Calder's JSON `not_found` response. Inspect the deployment with
  `vercel inspect <deployment-url>` and confirm that the API project uses Root
  Directory `apps/api` (the repo-root configuration builds the marketing site).
  Confirm `api.calder.click` targets this project's current production deployment
  with `vercel alias ls`. After deploying, check both the deployment URL and
  custom domain with `pnpm verify:deploy -- --url <url>`; a working deployment
  URL but broken custom domain points to alias/project configuration rather
  than the Hono health route. A bundle-size check alone is not proof of recovery.

  Both numbers are therefore **project settings**, set by hand in the Vercel
  dashboard for the `api` project, once per environment:

  | Setting                         | Value       | What breaks without it                                                                                                                                                                                                                                                                                                                    |
  | ------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Settings → Functions → Duration | **60 s**    | The cron drain runs 25 rows per invocation (`DRAIN_BATCH`). A batch that meets a slow provider or a cold database is killed at the plan default duration, mid-batch: rows already claimed stay `sending` until the claim lease expires, and the drain cron fires **daily** (`0 0 * * *`), so the rest of that batch waits until tomorrow. |
  | Settings → Functions → Memory   | **1024 MB** | The shipped function inlines every `@calder/*` workspace package (drizzle, the AWS SDK, ioredis, the MIME parser). A smaller instance can exhaust its heap while decoding a batch of attachments, which fails the whole invocation rather than one message.                                                                               |

  Neither value survives in code review: a fresh Vercel project starts at the
  defaults, `/health` answers anyway (it is liveness only), and the first
  symptom is mail that was accepted and never delivered. Check `/ready` on the
  deployment after touching the rewrite, and after recreating the project.

  Per project:

  | Project   | Root Directory   | Output           | Notes                                                                 |
  | --------- | ---------------- | ---------------- | --------------------------------------------------------------------- |
  | web       | `apps/web`       | `.next`          | marketing site                                                        |
  | dashboard | `apps/dashboard` | `.next`          | product app, `app.calder.click`                                       |
  | api       | `apps/api`       | `public`         | functions-only; tracked `api/index.js` imports the build bundle       |
  | calder    | repo root        | `apps/web/.next` | duplicate of `web`; CSP headers + billing webhook rewrite — see below |

**Does the repo-root `calder` project duplicate `calder-web`? Yes.** It builds
the same Next app: `pnpm turbo run build --filter @calder/web` with
`outputDirectory: apps/web/.next`, which is exactly what the `web` project
(Root Directory `apps/web`) produces. Two projects, one artefact, two deploy
pipelines to keep green. The root project is not _pointless_ — it owns the CSP
`headers` rule and the `/api/billing/webhook` rewrite — but both belong in
`apps/web/vercel.json`, which Vercel reads for the `web` project as well.

Two things to know before retiring it:

1. The rewrite points at `/v1/billing/webhook`, a path the marketing app does
   not serve (`apps/web` has no route handlers at all). On the root project the
   rewrite resolves to a 404 unless something else fronts that domain; the
   billing webhook belongs on the API project.
2. Whichever project answers `calder.click` owns the headers rule. Flip the
   domain, verify the CSP header is still emitted (`curl -sI` on `/`), then
   delete the other project. Keeping both is a standing risk: a change to one
   deploys silently out of sync with the other.

- `apps/api`, `apps/worker`, managed infra, provider TBD, must remain portable.
  (Pxxl evaluated and dropped, Vercel purchased domain + hosting keeps one
  vendor while pre-revenue.)
- `apps/api` deploys to Vercel as serverless functions. Vercel's runtime executes
  plain Node and does not compile the TS sources this monorepo's workspace
  packages export, so the shipped function is pre-bundled: `pnpm build` runs
  `scripts/bundle-serverless.mjs` (esbuild), which compiles `src/serverless.ts`
  — inlining every `@calder/*` workspace source while keeping npm packages
  external — into the generated, gitignored `dist/serverless.js`, imported by the tracked
  `api/index.js` entry, with a catch-all
  rewrite funneling every path (including `/v1/cron/drain`) to it;
  `maxDuration: 60` for drain batches is a **project setting**, not a
  `vercel.json` field (see above). The long-running node server
  (`src/index.ts`) remains for local dev and non-serverless deploys.
- DNS lives with the registrar (Vercel) until custom receiving email is needed;
  moving nameservers to Cloudflare free tier unlocks Email Routing for inbound
  (support@, hello@) plus faster TXT management. Cloudflare does not send mail
  , delivery stays SES; sending from dedicated subdomains (e.g. mail.&lt;domain&gt;)
  protects root-domain reputation. Note: Email Routing requires Cloudflare
  nameservers, is forwarding-only (not mailboxes), and pairs with Gmail Send-As
  for a $0 professional setup.
- Database, managed PostgreSQL. Recommended: **Neon** (serverless, branching
  for preview DBs, free tier; Supabase only if auth/storage extras are ever
  wanted, they aren't). Client enforces TLS outside localhost, disables
  prepared statements for pooler compatibility, pool via `DB_POOL_MAX`
  (default 10, lower per-instance on serverless).
- Queue/cache, managed Redis-compatible service. Recommended: **Upstash**
  (TLS `rediss://` URL swap only, no code changes; BullMQ options already
  compatible). Never a second source of truth.

## Launch checklist (confirmation email is the go/no-go)

SES production access is live (ADR-023: 50k/day, 14/s, us-east-1). The remaining
risk is a deploy that lacks the credentials, which is why the sending path now
fails loudly instead of simulating delivery (ADR-026).

```bash
# 1. Pull the production environment (Vercel project: api)
vercel env pull .env.production.local --environment=production

# 2. Verify every part of the confirmation path, in one command
pnpm launch-check          # exits non-zero when the path is not launch-ready
```

`launch-check` verifies, in order of what actually breaks launches:

| Check             | Passes when                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| email provider    | `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` present, provider is SES                                                                                                         |
| SES account       | production access enabled, not sandbox (sandbox only mails verified recipients)                                                                                                |
| sending identity  | `SES_FROM_DOMAIN` is verified for sending with DKIM `SUCCESS` — an unverified identity rejects every live send while everything else looks healthy                             |
| delivery truth    | a configuration set is in play (`SES_CONFIGURATION_SET`, or the identity's own default) AND `SES_SNS_TOPIC_ARNS` is set — without both, bounces and complaints never come back |
| Calder sender     | `AUTH_EMAIL_FROM` set (the address itself must be verified in SES — launch-check cannot see inside the header value)                                                           |
| database          | reachable, migrations applied, internal tenant (`org_avenor` / `proj_website`) seeded                                                                                          |
| waitlist template | dynamic confirmation template present (editable without a deploy)                                                                                                              |
| queue             | `REDIS_URL` set, so retries and delayed sends survive a restart                                                                                                                |
| delivery wake-up  | `CRON_SECRET` set, so a `202` leaves immediately instead of waiting for the scheduled drain                                                                                    |
| admin access      | `ADMIN_API_KEY` set, so broadcasts, template edits, and organization safety actions work                                                                                       |
| secrets           | `AUTH_SECRET` and `WEBHOOK_SIGNING_SECRET` are no longer development defaults                                                                                                  |
| allowed origins   | `ALLOWED_ORIGINS` lists the first-party origins (`https://calder.click`, `https://app.calder.click`)                                                                           |

### Environment variables by project

| Variable                          | web | dashboard | api      | worker   |
| --------------------------------- | --- | --------- | -------- | -------- |
| `AWS_ACCESS_KEY_ID/SECRET`        |     | required  | required | required |
| `AWS_REGION=us-east-1`            |     | required  | required | required |
| `AUTH_EMAIL_FROM`                 |     | required  | optional |          |
| `COMPANY_EMAIL_SENDERS`           |     | optional  |          |          |
| `COMPANY_WELCOME_FROM`            |     | optional  |          |          |
| `COMPANY_BROADCAST_RUN_SIZE`      |     | optional  |          |          |
| `SES_CONFIGURATION_SET_BROADCAST` |     | optional  | optional |          |
| `SES_FROM_DOMAIN`                 |     |           | required |          |
| `DATABASE_URL`                    |     | required  | required | required |
| `REDIS_URL`                       |     | required  | required | required |
| `CALDER_ENV`                      |     |           | optional | optional |
| `SENTRY_DSN`                      |     |           | optional | optional |
| `WORKER_EXPECTED`                 |     |           | optional | required |
| `CRON_SECRET`                     |     | required  | required |          |
| `ADMIN_API_KEY`                   |     |           | required |          |
| `ALLOWED_ORIGINS`                 |     |           | required |          |
| `API_URL`                         |     | required  | required |          |

Both the dashboard and the API send Calder's own mail, through the same
`@calder/notify` package, so both need SES credentials and a sender. What each
one sends is different, which is why the variable table above has `optional` in
places:

| Project              | Sends                                                                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **calder-dashboard** | verification codes, password resets, sign-in and security notices, the welcome email, and anything an operator broadcasts from **Control → Communications → Company email** |
| **calder-api**       | workspace notices triggered by the API — API key created/revoked, domain verified/failed — and the cron sweep (invitation reminders, expiring keys)                         |

A missing `AWS_ACCESS_KEY_ID` on the dashboard does not fail quietly: in
production `resolveEmailProvider` throws rather than falling back to the mock,
so signup returns an error instead of pretending to send. `AUTH_EMAIL_FROM` on
the API is optional only because the package falls back to
`Calder <hello@calder.click>`; set it explicitly if that is not the address you
want workspace notices to come from.

`COMPANY_EMAIL_SENDERS`, `COMPANY_WELCOME_FROM` and `COMPANY_BROADCAST_RUN_SIZE`
are read by the dashboard alone — the composer and the welcome email live there.
Setting them on **calder-api** has no effect, which is worth knowing before
wondering why the composer's From list still shows one address.

### The cron secret (`CRON_SECRET`)

Nothing issues this value — you invent it. It is one shared password for the
`/v1/cron/*` endpoints (`drain`, `alerts`, `aggregate-usage`) and for the
wake-up sent after API acceptance or dashboard enqueue. Any long random string works:

```bash
openssl rand -hex 32        # 64 characters; the output is the secret
```

Set the same value on the **calder-api** and **calder-dashboard** projects (Settings → Environment Variables →
`CRON_SECRET`, Production, and Preview if you want preview crons), then
redeploy. Once the variable exists, Vercel attaches
`Authorization: Bearer $CRON_SECRET` to every scheduled cron invocation
automatically — there is no second place to paste it.

What silently breaks without it, worst first:

1. **The daily drain 401s.** In production `/v1/cron/*` refuses every request
   without the secret: the bare `x-vercel-cron` header is deliberately not
   authentication (it is forgeable from anywhere). The drain cron runs once a
   day (`0 0 * * *`), so accepted mail then waits for the next midnight — at
   best.
2. **The post-send wake-up does nothing.** The wake-up helper logs a safe failure category and
   returns, so a `202` no longer leaves immediately.
3. **Alerting stays quiet.** `GET /v1/cron/alerts` is the endpoint that returns
   503 when something critical is firing, precisely so an uptime monitor can
   page without parsing JSON. Without the secret it only answers 401.

Two variables travel with it:

- `API_URL` must be set on both the API and dashboard projects (`https://api.calder.click`). The
  wake-up POSTs to `$API_URL/v1/cron/drain`; with the secret set and `API_URL`
  unset, the log says so and nothing gets faster.
- `WORKER_EXPECTED=false` when the serverless drain is the delivery path, so
  `/ready` stops reporting a missing worker as an outage.

Test it once from a shell, with the same value:

```bash
curl -s -H "authorization: Bearer $CRON_SECRET" \
  https://api.calder.click/v1/cron/drain
# {"ok":true,"checked":0,"sent":0,"failed":0,"skipped":0}
```

In development a bare `x-vercel-cron: 1` header is accepted while `NODE_ENV` is
not `production` — convenient, and the reason a deployment that forgot
`NODE_ENV=production` looks fine until something relies on the check. Do not
reuse `AUTH_SECRET` or `ADMIN_API_KEY` here: both the cron handler and the
wake-up read this per request, so rotating it requires updating both projects and redeploying both.

### Phase 1 abuse/sending configuration

All settings are validated in `@calder/config` and have safe defaults:

| Variable                       |       Default | Used by         | Meaning                                                                    |
| ------------------------------ | ------------: | --------------- | -------------------------------------------------------------------------- |
| `ORG_NEW_SEND_LIMIT`           |          `50` | API + dashboard | Org-wide accepted live-send ceiling for a new organization                 |
| `ORG_NEW_SEND_WINDOW_HOURS`    |          `24` | API + dashboard | Age from organization creation while the ceiling applies                   |
| `ORG_ABUSE_WINDOW_HOURS`       |         `168` | API             | Recent window for matched live SES feedback                                |
| `ORG_ABUSE_MINIMUM_SENDS`      |          `20` | API             | Minimum provider-accepted live denominator before auto-pause is eligible   |
| `ORG_BOUNCE_RATE_THRESHOLD`    |        `0.10` | API             | Permanent-bounce rate that pauses an active org; `0` disables this signal  |
| `ORG_COMPLAINT_RATE_THRESHOLD` |        `0.02` | API             | Complaint rate that pauses an active org; `0` disables this signal         |
| `DISPOSABLE_EMAIL_DOMAINS`     | built-in list | dashboard       | Optional comma-separated domains appended to the built-in signup blocklist |

Keep `ORG_NEW_SEND_LIMIT` and `ORG_NEW_SEND_WINDOW_HOURS` identical on API and
dashboard deployments: both the REST API and direct dashboard-send paths use
the same transactional gate. `ORG_ABUSE_*` affects SES feedback ingestion on
the API. The worker and API drain read current organization state from Postgres
before delivery; they do not cache it. Apply the forward-only
`0024_organization_sending_safety` migration before deploying the code.

Notes that cost time when missed:

- The dashboard sends its own auth mail (verification codes, magic links) through
  SES directly, so it needs AWS credentials too, not only the API.
- `AUTH_EMAIL_FROM` must be an identity verified in SES (domain or address).
  Without it, production mail goes out as `Calder <hello@calder.click>`, which
  fails unless that address is verified.
- A `202` from `POST /v1/emails` only means "accepted". Delivered means the drain
  ran: check `scripts/verify-delivery.sh` or the dashboard timeline.
- `/ready` returning 503 with `progress: degraded` after a deploy means the
  database, Redis or the email provider is not reachable from that deployment.
- `launch-check` now **fails** (not warns) when `REDIS_URL` is missing in a
  hosted environment: staging and production refuse to boot without it, so a
  "warning" would have been a false comfort. Development/test still only warn.
- `WORKER_EXPECTED=false` on a serverless deployment that delivers through the
  Postgres drain: it stops worker-heartbeat alerts from being a permanent false
  alarm. Leave it unset (or `true`) wherever a long-lived worker runs.
- Alert thresholds and the full operational runbook live in
  `docs/OPERATIONS.md`; the alert rules themselves are in `@calder/observability`.

### Post-deploy verification (§20)

```bash
pnpm verify:deploy -- --url https://api.calder.click
# optional mock send path (test key, never a customer):
pnpm verify:deploy -- --url https://api.calder.click --test-key calder_sk_test_...
```

Checks: liveness, readiness (and each gated dependency), the OpenAPI endpoint,
that an unauthenticated send is rejected, an optional mock test send, and the
alert sweep. It never sends to a customer: the send check refuses any key that
is not `calder_sk_test_`. The exit code is non-zero when anything required
fails; skips are printed, never counted as passes.

## SES/DNS sanity (read before anything SES-related)

Before enabling anything, prove the public DNS is coherent — SES verifies
records from its own resolvers, and "visible in my registrar panel" is NOT the
same as "visible to the internet" (learned 2026-09-21: records edited in the
Vercel DNS UI were invisible because the zone was actually delegated to
Cloudflare, and an MX target missing its FQDN got the zone name appended).

```bash
dig NS  calder.click +short                    # whose zone is SERVED? edit records THERE
dig MX  mail.calder.click +short               # must be exactly: 10 feedback-smtp.us-east-1.amazonses.com.
dig TXT mail.calder.click +short               # v=spf1 include:amazonses.com ~all
dig CNAME <dkim-token>._domainkey.calder.click +short   # one per SES token, 3 total
aws sesv2 get-email-identity --email-identity calder.click --region us-east-1 \
  --query '{dkim: DkimAttributes, mailFrom: MailFromAttributes}'
# dkim.SigningEnabled=true, dkim.Status=SUCCESS, mailFrom.MailFromDomainStatus=SUCCESS
```

Common traps: MX/CNAME targets typed without the full domain (zone name gets
appended → `feedback-smtp...amazonses.com.calder.click`); DKIM record names
must include `._domainkey`; AWS DKIM checks fail silently for days — the
AWS Health "AWS_SES_DKIM_FAILING" notice gives a 5-day re-add window.

## SES feedback wiring (SNS → /v1/ses/events)

Delivery truth (ADR-035) requires SNS to reach the API. This is the ONE piece
of the Phase 1 milestone that cannot be done from code — it is AWS console /
CLI work, done once per environment.

`node scripts/ses-wiring.mjs plan|apply|subscribe|check|test` performs the same
steps idempotently and enforces the ordering below: it refuses to subscribe
until the deployed API reports `SES_SNS_TOPIC_ARNS` as configured, because the
endpoint will not auto-confirm a topic it was not told to trust. `plan` is
read-only; `apply --dry-run` prints the exact AWS calls first.

```bash
# 1. Create the SNS topic (one topic carries all SES event types)
aws sns create-topic --name calder-ses-events
# → arn:aws:sns:us-east-1:<account-id>:calder-ses-events

# 2. Set the topic allowlist on the API FIRST, deploy, THEN subscribe.
vercel env add SES_SNS_TOPIC_ARNS production \
  <<< "arn:aws:sns:us-east-1:<account-id>:calder-ses-events"
# (the endpoint refuses to auto-confirm subscriptions when unset — ADR-035 gate 3)

# 3. Subscribe the API endpoint (HTTPS, raw-message delivery off —
#    Calder expects the SNS envelope, it verifies the signature itself)
aws sns subscribe \
  --topic-arn arn:aws:sns:us-east-1:<account-id>:calder-ses-events \
  --protocol https \
  --notification-endpoint https://api.calder.click/v1/ses/events
# The API receives SubscriptionConfirmation, verifies its signature,
# and confirms automatically (log: "SNS subscription confirmed").

# 4. Create a configuration set that publishes everything to the topic
aws sesv2 create-configuration-set --configuration-set-name calder-default
aws sesv2 create-configuration-set-event-destination \
  --configuration-set-name calder-default \
  --event-destination-name sns-all \
  --event-destination '{
    "Enabled": true,
    "MatchingEventTypes": ["SEND","DELIVERY","BOUNCE","COMPLAINT","OPEN","CLICK","REJECT","RENDERING_FAILURE"],
    "SnsDestination": {"TopicArn": "arn:aws:sns:us-east-1:<account-id>:calder-ses-events"}
  }'

# 5. Attach the configuration set to the sending identity.
#    NOTE: the identity is the DOMAIN (calder.click) — mail.calder.click is the
#    MAIL FROM subdomain, not an identity. If you verified individual addresses
#    (e.g. hello@calder.click), repeat for each address identity too.
aws sesv2 put-email-identity-configuration-set-attributes \
  --email-identity calder.click \
  --configuration-set-name calder-default

# 6. Tell the worker to send WITH the configuration set explicitly. The identity
#    default (step 5) is only a fallback; explicit ConfigurationSetName means
#    events keep flowing even for identities without a default assignment.
vercel env add SES_CONFIGURATION_SET production <<< "calder-default"
```

Verification (SES sandbox-safe): send to the simulator addresses, then check
`provider_events` and the email's status. `node scripts/ses-wiring.mjs test
<from-address> [bounce|success|complaint]` does each of the three, one branch
of `applySesEvent` per run — bounce proves suppression, success proves delivery,
complaint proves the reputation counter:

```bash
# hard bounce → status bounced + suppression row auto-created
aws sesv2 send-email --from-email-address hello@mail.calder.click \
  --destination ToAddresses=bounce@simulator.amazonses.com --content ... \
  --configuration-set-name calder-default
psql "$DATABASE_URL" -c \
  "select event_type, unmatched from provider_events order by created_at desc limit 3;"
```

Operational notes: SNS redelivers for ~1 hour on non-2xx, which is exactly
the desired behavior — Calder dedupes on the SNS MessageId, so replays are
no-ops. Unknown message ids (foreign SES accounts, manual tests) are ledgered
with `unmatched: true` and acknowledged; alerting on a sustained unmatched
rate > 20% suggests misconfiguration.

## Domains (owned: calder.click)

```
calder.click marketing
app.calder.click dashboard
api.calder.click public API
docs.calder.click documentation (when split from marketing)
status.calder.click status page (when split)
mail.calder.click reserved, future sending subdomain
```

Sub-`calder.com` hostnames in older docs/examples are placeholders from before
the purchase, treat any remaining reference as `calder.click` unless the
production domain decision changes again (recorded here if so).

Internal services never exposed publicly. A provider-generated URL (`calder.vercel.app`) is a preview address, never canonical product identity.

## OAuth setup (Google + GitHub, dev and prod)

Redirect URIs derive from `DASHBOARD_URL`, so each environment needs its own
registration. Do this once per provider per environment.

**Google Cloud Console** (one client covers both envs, Google allows many URIs):

1. APIs & Services → Credentials → Create OAuth client ID (Web application).
2. Authorized JavaScript origins: `http://localhost:3001`, `https://app.calder.click`.
3. Authorized redirect URIs (exact, no trailing slash):

- `http://localhost:3001/api/auth/callback/google`
- `https://app.calder.click/api/auth/callback/google`

4. Copy Client ID + Secret → `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.
5. While in Testing mode: add founder emails under Test users (unverified apps
   cap at 100 users and expire refresh tokens in 7 days, go Production/verified
   before launch). Requested scopes at runtime: `openid`, `profile`, `email`
   (login) and additionally `gmail.send` (Connect Gmail flow only).

**GitHub** (one OAuth App per environment, GitHub allows a single callback URL):

1. Settings → Developer settings → OAuth Apps → New OAuth App (dev), repeat for prod.
2. Dev: Homepage `http://localhost:3001`, callback
   `http://localhost:3001/api/auth/callback/github`.
3. Prod: Homepage `https://calder.click`, callback
   `https://app.calder.click/api/auth/callback/github`.
4. Copy Client ID + Secret → `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`.
5. No special scopes needed for login (verified primary email is read by default).

**After either:** set `FOUNDER_EMAILS` to founder addresses, restart the
dashboard, sign in, org ownership grants automatically. Never commit these
values; rotate immediately on any leak.

## Production environment inventory

| App       | Required env                                                                                                                                                                                                   | Notes                                                        |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| dashboard | `DATABASE_URL` (Supabase, transaction pooler on 6543), `AUTH_SECRET` (32+ chars, generated), `AUTH_URL=https://app.calder.click`, `GOOGLE_*`, `GITHUB_*`, `FOUNDER_EMAILS`, `API_URL=https://api.calder.click` | `ALLOW_DEV_LOGIN` must be unset                              |
| api       | `DATABASE_URL`, `REDIS_URL` (`rediss://` Upstash), `AUTH_SECRET`, `AWS_*` (SES), `WEBHOOK_SIGNING_SECRET`, `ADMIN_API_KEY`                                                                                     | Migrations run before deploy (see Migration execution below) |
| worker    | Same as api + `WORKER_CONCURRENCY`                                                                                                                                                                             | Shares Redis + Postgres with api                             |
| web       | None required (static)                                                                                                                                                                                         | Rebuild on copy changes                                      |

Secrets live in the hosting provider's env store (Vercel env / container
secrets), never in the repo. Rotate `AUTH_SECRET` invalidates all sessions by
design, schedule rotations, don't surprise users.

## Performance targets (for design/motion decisions)

UI work (Lenis, scroll effects, imagery) must not regress core web vitals. Target: no meaningful LCP/CLS regression from any single visual feature, this is a hard constraint in `docs/DESIGN.md` §8, enforced here at deploy/CI level once performance budgets are defined.

## CI/CD (target)

Every PR: secret scan → dependency audit (`node scripts/security-audit.mjs`) → typecheck → lint → unit tests → integration tests → build. Main: tests → build → deploy → migration → health check. High/critical dependency findings and any secret finding block release. PR lifecycle managed via `gh` CLI; deploys via `vercel` CLI, see `AGENTS.md`.

## To be filled in once decided

- [ ] Hosting provider for `api`/`worker` (Pxxl staging pilot pending)
- [x] Queue implementation → BullMQ over Redis-compatible store
- [ ] Redis provider → recommended Upstash (URL swap only), final call with hosting
- [x] DB client production posture → TLS outside localhost, pooler-safe, `DB_POOL_MAX`
- [x] Migration execution strategy in CI/CD (decided 2026-09-29, after it bit us)

  Run `pnpm --filter @calder/db db:migrate` (drizzle journal-tracked,
  idempotent, forward-only) against the target database **before** the deploy
  goes live. Two gotchas, both learned the hard way:
  1. The `postgres` JS driver cannot parse `channel_binding=require` in
     `DATABASE_URL` (psql accepts it, the driver times out) — strip that
     parameter for the migrate run; keep it for psql sessions.
  2. Never regenerate applied migrations (see `AGENTS.md`): drizzle re-runs
     by journal-timestamp cutoff, and a bumped `when` replays history.
     `pnpm --filter @calder/api launch-check` gates this: its `migrations`
     check fails on any pending migration or any regenerated timestamp, so a
     schema-behind deploy cannot pass the gate.

  Where the credential lives: CI runs this as the `migrate` job on every push
  to `main`, reading `secrets.MIGRATION_DATABASE_URL`. It is **not** an
  application variable — `calder-api` and `calder-dashboard` keep the pooled
  `DATABASE_URL` (transaction pooler, port 6543) and nothing at
  runtime reads `MIGRATION_DATABASE_URL`. On Neon, the secret was that project's
  direct endpoint with two edits, both required:

  1. drop `-pooler` from the host — DDL and advisory locks need the direct
     endpoint, not the pooler;
  2. drop `channel_binding=require` — gotcha 1 above (the driver times out
     with it, which reads like a network problem).

  The job's first step fails with one sentence if the secret is empty, points
  at `localhost`/`127.0.0.1`, or still carries a `-pooler` host, so a missing
  secret never shows up as a bare `ECONNREFUSED`.

  **Production moved to Supabase (December 2026).** The hostname rule inverts
  there: `db.<ref>.supabase.co` is
  IPv6-only, which GitHub runners cannot reach, and both pooling modes live
  behind one hostname — so the migration secret is the **session** pooler,
  `aws-0-<region>.pooler.supabase.com:5432`, which the guard allows on purpose.
  The transaction pooler on `6543` is what the guard rejects there, because a
  DDL statement or an advisory lock cannot outlive a transaction-pooled
  connection. Full procedure: `docs/RUNBOOK-supabase-cutover.md`.

- [ ] Performance budget thresholds (LCP/CLS/bundle size)

## Rollback (§19)

Detection → containment → code revert → migration handling → queued jobs →
recovery verification. A rollback is a deployment, not an improvisation: run it
in this order.

1. **Detect.** `pnpm verify:deploy -- --url <env>` fails, or `api_5xx_rate` /
   `provider_failure_sustained` fires, or error tracking shows a new class of
   failures immediately after a deploy. Note the exact deploy id.
2. **Contain.** If sending is the problem, use the org kill-switch
   (`POST /v1/admin/organizations/:orgId/sending-status`) or remove the
   provider credentials for the affected process; customers can be told
   delivery is paused rather than losing mail. Do not deploy a fix onto a
   degraded deployment.
3. **Revert the code.** Vercel: promote the previous successful deployment
   (`vercel rollback` / the dashboard's "Promote to Production"). Worker/API on
   other hosts: redeploy the previous image tag. Pin the rollback target before
   you need it: the previous deployment id is the rollback unit.
4. **Handle migrations — forward-only, never destructive.** Calder migrations
   are additive and journal-tracked (`AGENTS.md`). Check the order:
   `pnpm --filter @calder/db db:status` reports `pending` (old code + new schema
   is the safe direction) and `regenerated` (never roll back — fix forward).
   If the new migration is not backward-compatible with the old code, the
   correct move is a **forward fix**, not `down` SQL; there are no down
   migrations and none may be invented during an incident.
5. **Queued jobs.** Redis survives a deploy: jobs enqueued by the new code keep
   their payload shape unless the payload changed. If it did, drain the queue
   with the old code first, or dead-letter and replay after. Postgres-queued
   rows (`emails.status='queued'`) are always safe: the drain re-reads them.
   Never delete queue jobs to make a rollback look clean.
6. **Verify recovery.** Re-run `pnpm verify:deploy`, confirm `/ready` is 200,
   confirm one email moves `queued → sent`, confirm the alert sweep returns 200,
   and confirm `usage_records` grew by exactly the number of live sends.
   Then announce recovery; if the incident ran >15 minutes, publish a short
   timeline in the status page history.

Rehearsal: `OWNER ACTION REQUIRED` — rehearse once against a preview deployment
and record the date in `docs/OPERATIONS.md §12`.

### Serverless startup: OpenAPI document

The health router statically imports `apps/api/openapi.json` with a JSON import
attribute. esbuild inlines that document into `dist/serverless.js`; the deployed
function must not depend on locating the source JSON on disk. An opaque
`createRequire(import.meta.url)` lookup previously escaped bundling/tracing and
crashed module initialization with `openapi.json not found relative to the
health route`, causing `FUNCTION_INVOCATION_FAILED` even on `/health`.

The API deployment regression tests build the actual serverless entry, copy only
its bundle into an isolated directory (with installed external packages), and
check `/health` and the complete `/v1/openapi.json` response without source files.
This checks packaging, not hosted Redis/database readiness; verify the production
`/health` and `/ready` endpoints after deploying.

### Automatic delivery wake-up lifecycle

Dashboard compose/resend, sender tests and control-editor tests schedule the
shared authenticated drain wake-up with Next.js `after()`. API enqueue routes
register it with Hono's host execution context when available, otherwise with
`@vercel/functions` `waitUntil()`. A detached fetch is not reliable after a
serverless response. The helper requires explicit `API_URL` (never `APP_URL`),
refuses redirects, bounds the request, and logs only safe failure categories and
HTTP status codes. No secret or response body is logged.

There is no time-based debounce: an enqueue after the previous drain selected
its rows needs its own wake-up. Existing database leases prevent overlapping
drains from claiming the same rows. This is best-effort notification, not a
replacement for the durable queue, worker or scheduled retry drain. A missing
secret, failed request or backlog can still leave mail queued; no immediate
inbox-delivery guarantee is implied.

Deploy both applications after configuring matching production `CRON_SECRET`
and `API_URL=https://api.calder.click`. Test one new dashboard email and one API
send without manually invoking the drain. Inspect wake-up logs for 401, missing
configuration or request failure; verify sent/delivery events separately.

## Round 4: billing and queue environment

| Variable                 | Required when        | Notes                                                       |
| ------------------------ | -------------------- | ----------------------------------------------------------- |
| `PAYSTACK_SECRET_KEY`    | Selling anything     | Webhook signature uses this key                             |
| `PAYSTACK_PUBLIC_KEY`    | Hosted checkout      | Public, not secret                                          |
| `PAYSTACK_USD_ENABLED`   | Selling anything     | Must be exactly `true`; otherwise `409 usd_not_enabled`     |
| `PAYSTACK_PLAN_STARTER`  | Selling Starter      | Paystack plan code for $5                                   |
| `PAYSTACK_PLAN_PRO`      | Selling Pro          | Paystack plan code for $18                                  |
| `PAYSTACK_CALLBACK_URL`  | Optional             | Return URL after checkout                                   |
| `QUEUE_PROCESSOR_SECRET` | Durable processor    | Dedicated; unset disables `/v1/jobs/process`                |
| `QUEUE_SCHEDULER_MODE`   | Optional             | Label in `/v1/jobs/status` (default `external-best-effort`) |
| `REDIS_URL`              | Until BullMQ removal | Legacy email wake-up only; webhooks use Postgres            |

Scheduler setup (Round 5):

1. **cron-job.org (recommended primary, free):** create a job every minute,
   `POST https://api.calder.click/v1/jobs/process`, header
   `Authorization: Bearer $QUEUE_PROCESSOR_SECRET`, header
   `x-calder-trigger: scheduler`, no body. Enable failure notifications. The
   route uses a 15s budget so its 30s free-tier timeout cannot cut off a run.
   It has no SLA; use the dedicated processor secret because cron-job.org stores
   job headers.
2. **GitHub Actions (secondary):** add `QUEUE_PROCESSOR_SECRET` as a repository
   secret and optionally `CALDER_API_URL` as a variable (defaults to
   `https://api.calder.click`). The five-minute workflow fails visibly on a
   non-2xx response.
3. **Vercel:** the existing daily `/v1/cron/drain` also runs a 20s processor
   pass. Vercel Hobby allows only two cron jobs, so no third schedule exists.

All three are best-effort; none is a guarantee. See `docs/QUEUE.md` §8 and the
step-by-step [`docs/SCHEDULER-SETUP.md`](./SCHEDULER-SETUP.md).

Run migrations before deploying the code. Round 5 adds
`0038_silly_iron_man.sql` (`queue_processor_runs`, `webhook_delivery_attempts`,
`webhook_delivery_status.sending`, delivery lease columns) and
`0039_white_lady_mastermind.sql` (`emails.next_attempt_at`). Both are additive:
no table, column, or row is dropped. `0036_cute_bastion.sql` creates the
queue/payment/credit tables and `0037_luxuriant_meteorite.sql` adjusts the credit
ledger index.

Scheduling: Vercel Hobby cron runs at most daily, so it cannot provide
minute-level delivery. The request-triggered drain handles active traffic; the
processor must be pinged by an external scheduler for idle accounts. This is an
honest limitation, not an SLA. See [QUEUE.md](QUEUE.md) §8.
