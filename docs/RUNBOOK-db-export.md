# Runbook: getting the data out of a suspended database

Status: **owner action required** — the production database is on a Free plan whose
compute allowance for the period is spent. Every connection, `pg_dump` included,
is refused with:

```
ERROR: Your account or project has exceeded the quota. Upgrade your plan to increase limits.
SQLSTATE 53000 (insufficient_resources)
```

## The invariant to understand first

**Nothing in this repository can read around that.** The suspension is at the
compute layer: the storage is intact and nothing is deleted, but no query runs.
That means:

- A new project/account does **not** recover the data — it is an empty database.
  Pointing production at it looks like total data loss to customers.
- There is no "export" button that bypasses compute, in Neon or anywhere.
- Every destination (Supabase, Azure, another Neon project, Cloudflare D1) needs
  a dump **first**, and a dump needs a live compute. So the destination is not
  the problem; the window is.

The only question that matters is: **how do we get a window?**

## The three ways to get a window, cheapest first

### 1. Ask the provider for an export window (free, no card, no guarantee)

Send this to Neon support (console → Support, or their Discord):

> My Free-plan project is suspended on CU-hours (SQLSTATE 53000) and I cannot
> run `pg_dump`. I am migrating off Neon and need to export my own data. Could
> you temporarily lift the quota — even a one-hour read-only window — or provide
> a one-time logical dump? The project is `<project-id>`; nothing needs to be
> restored, I only need to read it once.

A temporary lift is at their discretion. It costs nothing and it is a legitimate
ask; people do it.

### 2. Flip the plan for an hour (self-serve, ~$0.01)

Neon's own guidance for a suspended Free project is to upgrade to **Launch** and
downgrade straight back: the plan change resets the allowance, and the project
keeps its data.

Costs, so there is no surprise: Launch bills `$0.106` per CU-hour and `$0.35`
per GB-month of storage with **no monthly minimum** (the $5 minimum was removed
in December 2025). A twenty-minute dump at 0.25 CU is **about one cent**;
storage for a day on a 300 MB database is a fraction of a cent. An idle compute
costs nothing, so this cannot turn into a surprise invoice.

Requirements and warnings:

- A payment method that can authorise a **USD** charge. Verve Classic cards are
  domestic-only and will be declined; Verve Global (Discover co-brand), a naira
  Visa/Mastercard with international payments enabled, or a USD virtual card can
  work. If the card is declined nothing is charged and nothing breaks.
- Check the invoice preview before confirming. If it ever shows a lump sum due
  now, stop.
- **Dump first, downgrade second.** Downgrading while suspended locks you out
  again.

### 3. Wait for the billing-period reset (free, guaranteed)

The reset date is on the provider's **Billing** page — compute hours and network
transfer reset at the start of each monthly billing period. Free and certain,
but it is however many days away it is.

## The automation that catches the window

`.github/workflows/db-export.yml` runs every two hours and tries a dump.

- Suspended → it reports "still suspended" and exits quietly. No noise.
- Window open (support lift, plan change, or reset at 03:00) → it captures a
  dump, verifies the table-of-contents parses and contains data, encrypts it,
  and uploads the encrypted artifact (30 days).

Secrets it needs:

| Secret                   | Value                                                                                           |
| ------------------------ | ----------------------------------------------------------------------------------------------- |
| `EXPORT_DATABASE_URL`    | The **direct** endpoint (not `-pooler`). `channel_binding=require` is fine — libpq supports it. |
| `EXPORT_DUMP_PASSPHRASE` | Any long random string. Used for GPG AES-256 symmetric encryption.                              |

Why encrypted: this repository is public and artifacts on public repositories
are downloadable by anyone. A raw dump would publish customer addresses,
password hashes and live session ids. The job **fails** rather than upload a
dump without the passphrase.

## Taking a dump by hand

```bash
# 1. Dump (direct endpoint, plaintext stays on your machine)
pg_dump "$EXPORT_DATABASE_URL" \
  --no-owner --no-acl --no-tablespaces \
  --format=custom --file calder-$(date -u +%Y%m%dT%H%M).dump

# 2. Prove it is real before trusting it
pg_restore --list calder-*.dump | grep -c 'TABLE DATA'    # must be > 0

# 3. Know the size, so you can choose a destination honestly
psql "$EXPORT_DATABASE_URL" -c \
  'select pg_size_pretty(pg_database_size(current_database()));'
```

`pg_dump` on the client must be the same major version as the server (16).

## Choosing a destination — and what _not_ to choose

The database stays Postgres. That is not a preference, it is what this codebase
is built on: `jsonb` columns, GIN indexes and `to_tsvector` search, `SELECT …
FOR UPDATE` row locks in the send-admission and credit paths, advisory locks in
migrations, and interactive transactions. Anything that is not Postgres means
rewriting those before the product can send an email.

| Destination                         | Notes                                                                                                                                                                                                                                                                                 |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Same host, paid plan**            | No migration, no data move, PITR intact. The smallest possible change.                                                                                                                                                                                                                |
| **Supabase Free**                   | No metered compute (so a queue poller cannot exhaust it), pooler accepts any IP, 500 MB storage, paused after 7 days of _inactivity_, **no backups on Free**. Needs `--no-owner` restore via session mode (port 5432).                                                                |
| **Azure Flexible Server**           | Always-on fixed price, 12 months free on a new account. IP firewalled; Vercel functions have no stable egress IP, so this means opening it to `0.0.0.0/0` behind TLS.                                                                                                                 |
| **Cloudflare D1**                   | **No.** SQLite: no `jsonb`, no GIN/`tsvector`, no `SELECT … FOR UPDATE`, no advisory locks, no interactive transactions. That is an application rewrite, not a migration.                                                                                                             |
| **Cloudflare Workers (as compute)** | Also not a destination — it is a runtime, and it needs a Postgres behind it (Hyperdrive is a proxy, not a database). Free Workers allow 10 ms CPU per request, which cannot run `scrypt` password hashing or the queue drain; it is Workers Paid plus a port of the Node-only pieces. |

## Cutover checklist (once a dump exists)

> Supabase specifically? `docs/RUNBOOK-supabase-cutover.md` is this checklist
> with the four things that are easy to get wrong on that host spelled out:
> the IPv6-only direct endpoint, 6543 versus 5432, matching the Postgres major
> version, and the public schema Supabase exposes by default.

1. Restore into the target: `pg_restore --no-owner --no-acl --no-tablespaces -d "$TARGET_SESSION_URL" calder-*.dump`.
2. Row counts: compare per-table `count(*)` on source and target. Any mismatch is a failed restore, not a rounding error.
3. Migration journal: `pnpm --filter @calder/db db:status` — the drizzle journal comes over in the dump.
4. `pnpm --filter @calder/db db:drift` against the new database.
5. Point `DATABASE_URL` at the **pooled** endpoint and `MIGRATION_DATABASE_URL` at the **direct/session** endpoint, on **dashboard, api and worker**, then redeploy all three (env changes do not reach a running deployment).
6. `/ready` reports `database: ok`; one test send goes out; `/v1/jobs/status` shows a fresh `lastSuccess`.
7. Keep the old project as a frozen archive for two weeks. Do not delete it until the new host has served real traffic.

## The change that stops this recurring

Whichever host you land on, **poll the queue no more often than every 15
minutes** unless the database is on a plan with no compute ceiling. A
per-minute poller keeps a scale-to-zero database permanently awake: 24/7 is
~180 CU-hours a month against a 100 CU-hour allowance, which is exactly how this
happened. At every 15 minutes it is ~60.

Live sending is unaffected — the drain still runs on the request path. What
changes is retry/backstop latency, which is honest to state and cheaper than an
outage.

External checklists that live outside this repository:

- Disable the **cron-job.org** every-minute job (it is also the thing that got
  auto-disabled after 26 failed runs).
- Re-enable it at a 15-minute interval only after the database is healthy.
- Add a free uptime monitor on `/ready` — on hosts that pause idle projects, it
  is what keeps the project awake.
