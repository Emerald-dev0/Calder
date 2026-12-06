# Runbook: making a metered database last the billing period

A Free-plan database bills **awake time** and suspends itself when the period's
allowance is spent. This file is the budget, the settings that keep it, and the
two checks that catch a drift before a customer does.

Numbers here are the current Free plan: **100 CU-hours per project per billing
period**, minimum compute size **0.25 CU**, idle suspension after **5 minutes**,
and a billing period of **744 hours**. Change the plan, and the arithmetic
changes with it — the shape of it does not.

## The budget

`100 CU-hours ÷ 0.25 CU = 400 awake hours` per period, against 744 hours of
wall clock. So the database may be awake for **13 hours a day on average**, and
because every wake costs a minimum of 5 minutes, **frequency matters far more
than the work done inside it**.

| What wakes the database       | Cadence         | Awake per period | CU-hours |
| ----------------------------- | --------------- | ---------------- | -------- |
| Queue poller, every 1 minute  | 1,440 / day     | ~100%            | **~180** |
| Queue poller, every 15 min    | 96 / day        | ~33%             | ~60      |
| Queue poller, every 30 min    | 48 / day        | ~17%             | ~30      |
| Export job (`db-export.yml`)  | 12 / day        | ~30 h            | ~7.5     |
| Daily watch (`db-watch.yml`)  | 1 / day         | ~2.5 h           | ~0.6     |
| Vercel daily cron (drain)     | 1 / day         | ~2.5 h           | ~0.6     |
| Dashboard and API traffic     | as it arrives   | the remainder    | 10–20    |
| Uptime probe against `/ready` | every 5 minutes | ~100%            | **~180** |

The first row is the outage this repository has already had; the last row is a
slower version of the same mistake. Both are fixed by cadence, not by a
migration.

## The settings, in order of impact

1. **Cap the compute at 0.25 CU** (console → compute → autoscaling maximum). A
   burst that autoscales to 2 CU spends **eight times** the allowance for the
   same wall-clock minutes. This is the single largest lever and it costs
   nothing.
2. **Poll no more often than every 15 minutes** — 30 minutes if traffic is
   heavy. `queue-processor.yml` schedules `*/15`; the external clock must match.
3. **Point monitors at `/health`, never `/ready`.** `/health` is deliberately
   dependency-free; `/ready` runs `select 1` and, every five minutes, would keep
   the compute awake forever.
4. **Disable the export job once the data has moved.** It exists to catch a
   quota window, not to be a permanent scheduler.
5. **No stray branches or projects.** Every branch carries a compute, and each
   compute draws from its project's allowance.
6. **Do not leave `psql` or a dashboard page auto-refreshing.** Each reconnect
   buys five minutes of awake time.

## The two checks

Free plans have no consumption API — `/consumption_history/v2` is paid-plan only
— so a percentage alarm cannot be automated. What can be automated is the
answer to "is it still alive", and the answer to "am I on track":

- **`db-watch.yml`** (daily) asks `/ready`. A healthy database answers 200. A
  quota suspension answers 503 with the provider's message, and the run goes red
  with that message in the annotation — so the first person to find out is not a
  customer. Cost: ~0.6 CU-hours a period.
- **The Usage page, weekly.** Console → Monitoring → Usage shows compute hours
  for the current period. Compare against days elapsed: at the halfway point of
  the period you should be at roughly half the allowance. Anything faster is a
  consumer that was not in this table, and finding it a week early is the whole
  difference between a quiet month and an outage.

## When it runs out anyway

`docs/RUNBOOK-db-export.md` covers the recovery ladder (ask for a window, flip
the plan for an hour, wait for the reset) and the export job that captures a
dump the moment a window opens. This file exists so that ladder is used rarely.
