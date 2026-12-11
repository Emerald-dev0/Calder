# The automation engine is a database design

Every guarantee in a lifecycle product is a constraint, not a code path: it
sends once, it stops when someone unsubscribes, it never exceeds what the plan
allows. Code can be retried, raced and deployed at the wrong moment; a unique
index cannot. So the engine is designed from the tables upward, and the
scheduler is the least interesting part of it.

This also means the work can ship in a safe order: additive migrations first
(invisible, gated), engine second, UI third, AI last.

## 1. What already constrains the design

- **The ledger is authoritative** (ADR-058). One recipient is one unit across
  single, batch, scheduled, retry and failure paths. `credit_purchases` plus
  append-only `credit_transactions` decide capacity; a frontend never grants it.
- **The queue is Postgres** (ADR-059). Jobs are wake-ups with idempotency on
  `(job_type, idempotency_key)`; email rows are the durable record.
- **Streams are recorded per email** (`email_stream`: transactional |
  marketing), so an automation send is a marketing email on the same pipeline,
  not a second pipeline.
- **Consent and unsubscribe already exist but only as events**
  (`unsubscribe_events`, `resubscribe_events`); there is no standing
  per-contact marketing state yet.

## 2. Tables

Additive, organisation-scoped, cascade with the org exactly like every other
table.

```text
automation_workflows     id, organization_id, project_id, name, status,
                         trigger_type, trigger_config jsonb, version,
                         created_by, created_at, activated_at
                         unique (project_id, name)

automation_steps         id, workflow_id, version, position, kind,
                         config jsonb, template_id, delay_seconds
                         unique (workflow_id, version, position)

automation_enrolments    id, workflow_id, workflow_version, contact_id,
                         state, current_position, next_run_at,
                         enrolled_at, exited_at, exit_reason
                         partial unique (workflow_id, contact_id)
                           where state = 'active'

automation_step_sends    id, enrolment_id, position, email_id, created_at
                         unique (enrolment_id, position)      ← the double-send guard

contact_events           id, organization_id, project_id, contact_id,
                         name, properties jsonb, occurred_at, received_at,
                         idempotency_key
                         unique (project_id, idempotency_key)
```

Enums: `automation_status(draft|active|paused|archived)`,
`automation_step_kind(send|wait|condition|exit)`,
`automation_enrolment_state(active|waiting|blocked|completed|exited)`.

Notes that matter later:

- **`version` on steps, not a snapshot blob.** Enrolments carry
  `workflow_version`, so editing a live sequence creates version `n+1` while
  everyone mid-flight keeps reading `n`. This is the difference between
  "tweak the copy" and "silently change what 400 people receive".
- **The partial unique index is the product.** A second enrolment is a
  deliberate re-entry, not an accident; a retried scheduler cannot create one.
- **`automation_step_sends` is separate from `emails`** so "did step 3 go out to
  this person" is one indexed lookup rather than a text search through
  idempotency keys. `email_id` links to the real row for delivery truth.
- **`contact_events.idempotency_key`** lets an app send `project_created` five
  times without enrolling someone five times.

## 3. The one transaction that has to be right

Sending one automation email, in this order, inside one transaction:

1. `SELECT … FOR UPDATE` the enrolment row — the lock that makes retries safe.
2. If `state != active` or `next_run_at > now()`, stop. Nothing happens.
3. Insert into `automation_step_sends`. A unique violation here means someone
   already sent it: stop, log, do not send.
4. Reserve credits and check the monthly allowance and the daily cap — the same
   admission path as a transactional send, `email_stream = 'marketing'`.
5. Insert the email row, enqueue the job, advance `current_position` and set
   `next_run_at` from the next step's delay.

If step 4 returns `plan_limit_reached`, the enrolment moves to `blocked` with
`next_run_at` at the next daily window. It is not dropped and it is not sent —
"we ran out of allowance" must never look like "the sequence forgot someone".

## 4. The pricing collision nobody has flagged yet

ADR-058's ceilings and the flagship use case are in direct conflict:

| Plan        | Monthly | Daily | A 2,000-contact, 6-email drip                                 |
| ----------- | ------- | ----- | ------------------------------------------------------------- |
| Beginner $0 | 5,000   | 500   | 12,000 sends — 2.4× the allowance; 4 days per step at the cap |
| Starter $5  | 10,000  | 2,000 | 12,000 sends — still over, one day per step                   |
| Pro $18     | 50,000  | 5,000 | fits comfortably, 3 days total                                |

So "2,000 people on a waitlist" is **a Pro use case, not a Beginner one**. Three
honest ways to handle it, in order of preference:

1. **Position the flagship at ~500 contacts** for the free plan: 500 × 6 = 3,000
   of the 5,000 monthly, one day per step at the 500/day cap. Same product,
   stated at a size that actually works.
2. **Sell Pro as the waitlist plan**, and say so on the pricing page with this
   arithmetic rather than adjectives.
3. _(Rejected)_ Give lifecycle sends their own allowance. It breaks "one
   recipient, one unit", forks the ledger, and makes the quota story
   unexplainable at the support desk.

Whatever is chosen, the sequence must **refuse to enrol more contacts than the
plan can deliver this month**, at enrolment time, with the number in the error —
not accept 2,000 enrolments and then quietly send to 800.

## 5. Shipping order

1. **Migration only** (tables, enums, indexes). Additive, no route, no UI.
   `db:generate` → read the SQL → apply in a scratch database → `db:migrate` →
   `db:status` clean → `db:drift` clean. Never hand-edit a journal timestamp;
   regenerating an applied migration replays history (AGENTS.md).
2. **Enrolment + scheduler**, reachable only from tests and an admin key.
3. **The drip UI** and the feature flip: `marketing_automations` stays
   `coming_soon` until the journey works end to end.
4. **AI drafting** last, writing `draft` workflows only.

Because migrations are additive, step 1 can ship today and sit dormant. That is
also the cheapest way to discover the model is wrong: constraints argue back
long before a scheduler does.

## 6. Acceptance, as queries rather than opinions

- Retry the scheduler twice with the same enrolment → `automation_step_sends`
  has one row and `emails` has one row.
- Enrol the same contact twice while active → second insert violates the
  partial unique index, not a code check.
- Unsubscribe mid-sequence → enrolment `exited`, no further `emails` rows.
- Beginner org enrols 2,000 contacts → refused at enrolment with the monthly
  arithmetic in the message.
- Delete a contact (erasure) → enrolments and step-sends cascade; the email
  rows keep their delivery history under the existing retention rules.
