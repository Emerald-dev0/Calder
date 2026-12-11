# Runbook: moving the database to Supabase

The database is awake and the data is intact, so this is now an ordinary
migration rather than a rescue. It is still the riskiest thing in the project:
a restore that half-succeeds, or a connection string pasted into two projects
out of three, produces an outage that looks like data loss.

Nothing in the application has to change. `packages/db/src/client.ts` already
uses `postgres.js` with `ssl: require` and `prepare: false` — the two things a
transaction pooler requires — so this migration is **a dump, a restore and four
environment values**. If you find yourself editing TypeScript, stop and check
which step you are on.

## The one number that decides whether this is possible

Supabase Free holds **500 MB**. Run this against Neon before anything else:

```sh
psql "$DIRECT_DATABASE_URL" -c 'select pg_size_pretty(pg_database_size(current_database())) as size'
```

| Result     | What to do                                                                                            |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| < 400 MB   | Continue. Leave room for a month of growth.                                                           |
| 400–500 MB | Attachments must leave Postgres first — see "Attachments" at the end.                                 |
| > 500 MB   | Supabase Free cannot hold this database. Do not start; it will fail at the ceiling, not at the start. |

## 1. Take the dump

The export workflow exists for a suspended database. The database is not
suspended, so the fastest dump is on your own machine:

```sh
# Direct endpoint (no -pooler), from Neon → Connect.
pg_dump "$NEON_DIRECT_URL" \
  --no-owner --no-acl --no-tablespaces \
  --format=custom --file calder-$(date -u +%Y%m%dT%H%MZ).dump
```

`pg_dump` must be **the server's major version or newer** — an older client
refuses to run at all (`aborting because of server version mismatch`), which is
the behaviour you want but reads like a broken tool. Neon currently runs
**PostgreSQL 18**, and Ubuntu 24.04 ships client 16, so this is the first thing
that goes wrong on a fresh machine. Install the matching client from the PGDG
repository:

```sh
sudo install -d /usr/share/postgresql-common/pgdg
sudo curl -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc --fail \
  https://www.postgresql.org/media/keys/ACCC4CF8.asc
. /etc/os-release
sudo sh -c "echo 'deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] \
  https://apt.postgresql.org/pub/repos/apt $VERSION_CODENAME-pgdg main' \
  > /etc/apt/sources.list.d/pgdg.list"
sudo apt update && sudo apt install -y postgresql-client-18
```

`pg_dump` on `PATH` is a wrapper that picks a version for you, and it can pick
the wrong one. Call the binary you installed by its full path —
`/usr/lib/postgresql/18/bin/pg_dump` — and confirm with `--version` before
trusting a silent success.

Verify before you touch Supabase — a dump you have not listed is a file you are
hoping about:

```sh
pg_restore --list calder-*.dump | grep -c "TABLE DATA"   # must be well above zero
```

## 2. Create the Supabase project

- **Region:** the one nearest the Vercel functions that talk to it, not the one
  nearest you. Check `calder-api` → Settings → Functions → Region, then pick
  the matching Supabase region. A database in the wrong hemisphere adds ~100 ms
  to every query and will feel like the whole product got slower.
- **Postgres major version:** match Neon's. Supabase offers 15 and 17; a
  mismatch fails the restore with a version error rather than a data error.
- **Password:** store it in your password manager. It goes into three Vercel
  projects and one GitHub secret, and Supabase shows it once.

## 3. Three connection strings, and the one that will bite you

Supabase gives you connections that are not interchangeable:

| Use                                   | Host                                 | Port   | Why                                                |
| ------------------------------------- | ------------------------------------ | ------ | -------------------------------------------------- |
| Application (`DATABASE_URL`)          | `aws-0-<region>.pooler.supabase.com` | `6543` | Transaction pooling. `prepare: false` already set. |
| Migrations (`MIGRATION_DATABASE_URL`) | `aws-0-<region>.pooler.supabase.com` | `5432` | Session pooling. DDL and advisory locks need it.   |
| `psql`, `pg_restore`                  | same as migrations                   | `5432` | —                                                  |

**The trap:** Supabase's direct host, `db.<ref>.supabase.co`, is **IPv6-only**
unless you pay for the IPv4 add-on. GitHub runners and most home connections
are IPv4, so the "drop the pooler" instinct — which is correct on Neon — gives
you a host that never resolves. On Supabase the session pooler on port 5432 is
the direct connection's stand-in, and it is the one to use for `pg_restore`.

Username is `postgres.<project-ref>`, database is `postgres`. Not `postgres`
alone, and not your project name.

**Connection budget, which is where a working migration dies two days later.**
The client opens up to `DB_POOL_MAX` connections per process, and on Vercel
every concurrent function instance is its own process. At the default of 10, a
modest traffic spike reaches the project's connection ceiling and produces
`too many clients already` — which reads like a Supabase outage and is really
an arithmetic problem. Set `DB_POOL_MAX=1` (or 2) on the serverless apps: the
transaction pooler is the real pool, and a function holding one connection at a
time is exactly what it is built for. Long-lived processes — the worker, if it
runs as a server — can keep a higher value.

## 4. Restore

```sh
PGURL="postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres"

pg_restore "$PGURL" \
  --no-owner --no-acl --no-tablespaces \
  --single-transaction --exit-on-error \
  calder-*.dump
```

`--single-transaction` means a failure leaves an empty database rather than a
half-populated one you have to reason about. `--no-owner --no-acl` avoids
errors about roles that exist on Neon and not here.

## 5. Verify before switching anything

```sh
psql "$PGURL" -c 'select count(*) from drizzle.__drizzle_migrations'   # must be 49
psql "$PGURL" -c "select count(*) from information_schema.tables where table_schema='public'"
psql "$PGURL" -c 'select count(*) from emails'
```

Compare the last two against Neon. Then let the migration runner confirm the
schema is complete rather than merely present:

```sh
DATABASE_URL="$PGURL" pnpm --filter @calder/db db:status   # no drift, nothing pending
```

If that reports pending migrations, the dump did not include the journal table —
do not proceed; re-dump.

## 6. Close the door Supabase opens by default

This step is not optional and has nothing to do with the application working.

Supabase exposes the `public` schema over PostgREST at
`https://<ref>.supabase.co/rest/v1/<table>`, and by default grants `anon` and
`authenticated` access to every table created there. This database holds
**password hashes, session ids and API keys**. Your app never uses PostgREST —
it connects with `postgres.js` over the pooler — so removing those grants
breaks nothing and closes a door that is otherwise open to anyone holding the
public anon key.

```sql
revoke usage on schema public from anon, authenticated;
revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from anon, authenticated;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;
```

Run it in the Supabase SQL editor, then confirm the door is shut:

```sh
curl -s "https://<ref>.supabase.co/rest/v1/emails?select=id&limit=1" \
  -H "apikey: <anon-key>" | head -c 200     # expect a permission error, not rows
```

## 7. Switch the application

Order matters: **api first**, because it is what sends and drains.

```sh
# For calder-api, calder-dashboard (calder-web is static and has none):
vercel env rm DATABASE_URL production --yes
vercel env add DATABASE_URL production        # the 6543 transaction pooler string

# The migration job reads a different secret, in the session-mode form:
gh secret set MIGRATION_DATABASE_URL          # pooler host, port 5432
```

Then redeploy each project — environment changes do not reach a running
deployment:

```sh
vercel --prod --cwd apps/api
vercel --prod --cwd apps/dashboard
```

Keep the Neon values in your password manager until step 9 completes. They are
the rollback.

## 8. Smoke test, in this order

1. `curl https://api.calder.click/health` → 200 (proves nothing about the database).
2. `curl https://api.calder.click/ready` → 200 (proves `select 1` over the pooler).
3. Sign in to the dashboard — proves sessions and password hashes survived.
4. Send one real email to yourself — proves the queue, credits and `FOR UPDATE`
   paths, which are the parts transaction pooling can break.
5. Watch the first queue drain in the logs for `prepared statement` errors. If
   they appear, `prepare: false` was lost somewhere.

## 9. Freeze Neon, do not delete it

Downgrade nothing, cancel nothing. Leave the Neon project exactly as it is for
**two weeks**. It is a complete copy of production that costs nothing while it
sits idle, and if Supabase surprises you on day three, the fix is putting the
old string back and redeploying — five minutes, not a restore.

After two quiet weeks, delete it. Then point the export job at the new database
(`gh secret set EXPORT_DATABASE_URL`, session pooler, port 5432) so the dump
cadence continues, and confirm `db-watch.yml` still goes green.

## Attachments

`emails` and the inbound path store attachments as base64 in Postgres, up to
25 MB per message. That is the entire reason a 500 MB ceiling is a real
constraint rather than a formality. If the size check in step 0 says the
database is too large, the fix is to move those bytes to object storage first —
`packages/providers/src/inbound-storage.ts` is already an S3 client with
deterministic keys, so it needs an endpoint, not a rewrite — and a restore
cannot wait for that refactor to finish.

## Rollback

| Symptom                               | Action                                                                     |
| ------------------------------------- | -------------------------------------------------------------------------- |
| `ready` fails after the switch        | Put the Neon `DATABASE_URL` back, redeploy. 5 minutes.                     |
| Prepared-statement errors under load  | `prepare: false` missing in the client config.                             |
| Migrations fail on the session pooler | Wrong port — 6543 is transaction mode and cannot hold a lock.              |
| Restore died partway                  | `--single-transaction` means the database is empty; fix and restore again. |
