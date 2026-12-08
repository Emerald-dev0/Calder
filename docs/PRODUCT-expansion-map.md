# Where Calder stands against the lifecycle-automation direction

A map of the proposed expansion onto the code that exists today. Three
questions, answered separately, because they get conflated and then the plan
lies to us:

1. **Is it built?**
2. **Is it switched on?**
3. **Do we have the primitive it needs?**

Evidence is file paths, not opinion.

## 1. The direction in one paragraph

Calder is email only. The next product area is lifecycle automation: a founder
describes the relationship they want — "2,000 people are on my waitlist, keep
them warm until launch" — and Calder turns it into a sequence of sends with
waits and conditions, enrols people into it from an event or a form, sends it
through the same pipeline as transactional mail, and reports on whether it
worked. AI is a _way to author_ these sequences, not a separate feature. See
ADR-061.

## 2. What already exists

| Area                           | Built? | On?     | Evidence                                                             |
| ------------------------------ | ------ | ------- | -------------------------------------------------------------------- |
| Transactional send             | Yes    | Yes     | `POST /v1/emails`, queue → worker → provider                         |
| Templates (versioned)          | Yes    | Yes     | `/v1/templates`, `{{variable}}` substitution, send-by-alias          |
| Domains, DKIM/SPF/DMARC        | Yes    | Yes     | `/v1/domains`, ownership vs provider identity kept distinct          |
| Suppression, bounce, complaint | Yes    | Yes     | `ses-suppressions`, provider feedback, complaint-rate thresholds     |
| Unsubscribe / resubscribe      | Yes    | Yes     | `/v1/unsubscribe`, `unsubscribe_events`, `resubscribe_events`        |
| Inbound email + inboxes        | Partly | Mounted | `/v1/inbound`, `/v1/inboxes`, raw MIME already in object storage     |
| Contacts, audiences            | Partly | No      | schema + `/v1/audiences`, gated off by the feature registry          |
| Broadcasts + link clicks       | Partly | No      | `broadcasts`, `link_clicks` tables; API returns 403                  |
| Website funnel analytics       | Yes    | Yes     | `analytics_events` — anonymous pageviews and CTA clicks              |
| **Sequence engine**            | **No** | No      | no workflows, steps, enrolments, triggers or waits anywhere          |
| **Per-contact engagement**     | **No** | No      | no open/click per contact; only per-broadcast link clicks            |
| **AI authoring**               | **No** | No      | —                                                                    |
| SMS / WhatsApp / push          | No     | No      | nothing in code; a single PRD sentence used to promise it (now gone) |

Two discrepancies worth knowing about, because dashboards and reality disagree:

- **Inbound is mounted but registered as `coming_soon`** with a blocker that
  says no pipeline exists. One of the two is wrong. Either the registry is
  stale or the route is partial — that needs a decision, not a guess.
- **`analytics_events` is not engagement.** It counts anonymous visits to
  Calder's own marketing site. Nothing in the schema says how a _customer's_
  recipient behaves.

## 3. The one primitive that does not exist

The tables, indexes and the single transaction that makes sending safe are
specified in [AUTOMATION-SCHEMA.md](AUTOMATION-SCHEMA.md) — including the
collision between ADR-058's daily caps and a 2,000-contact drip, which decides
who the flagship use case is actually for.

Everything in the proposal is either an input to this, an output from it, or a
screen drawn on top of it:

```text
automation_workflows   id, org_id, name, status(draft|active|paused), trigger, version
automation_steps       workflow_id, position, kind(send|wait|condition|exit), config
automation_enrolments  workflow_id, contact_id, step, next_run_at, exit_reason
contact_events         contact_id, name, properties, occurred_at
```

Three rules decide whether it works or becomes an incident generator:

1. **Enrolment is unique per contact per workflow.** Re-entering a waitlist
   must be a deliberate decision, not a second parallel drip.
2. **Sends are idempotent.** The scheduler runs from cron and will be retried —
   GitHub schedules are best-effort and sometimes fire twice. The idempotency
   key is `(workflow_id, contact_id, step)`, enforced by a unique constraint,
   exactly as email sends already are. Without it, a retry is a duplicate
   email to a real person.
3. **Pinning to a version.** Editing a live sequence must not rewrite what
   someone halfway through it receives. Enrolments point at a version.

The scheduler is the existing durable job queue, not a new worker. One
delivery pipeline, or two sets of bugs.

## 4. What the proposal did not mention, and will bite

- **Consent.** A waitlist has to prove the person agreed: source, timestamp,
  which form, and double opt-in for anything marketing-shaped. Storing it is
  cheap now and impossible to reconstruct later.
- **Scope of unsubscribe.** One click must stop lifecycle mail and must not
  stop receipts. That is a per-contact marketing flag, which does not exist
  yet — `unsubscribe_events` records the act, not the standing state.
- **Deliverability ramp.** 2,000 contacts × 6 emails is 12,000 sends from a
  young domain. Without a per-day ceiling and an automatic pause when the
  complaint rate crosses the threshold that already exists in config, the
  sequence is a spam-folder generator.
- **Engagement must be click- and event-based.** Opens are dishonest (image
  proxies, Apple Mail pre-fetch). "Which subscribers are engaged" is
  answerable from `contact_events` and link clicks; it is not answerable from
  opens.
- **Send cost.** The same 12,000 sends is the first thing that breaks a free
  provider allowance. There is a real ceiling here and it is financial, not
  technical.

## 5. Sequencing

**Release A — the waitlist drip, deliberately narrow.**
Five fixed steps, day offsets, one template per step, enrol from the waitlist
form, exit on unsubscribe or manual removal. No canvas, no segments, no
conditions, no AI.
_Done when_ one real waitlist receives it, every send is traceable to an email
row, a retry cannot duplicate a send, unsubscribe stops it, and a per-day cap
holds.
_Not yet:_ conditions, events, AI, visual builder.

**Release B — behavioural triggers.**
`POST /v1/events` for app-side events, condition steps, simple segments,
enrolment from events rather than only forms. This is the feature that makes
Calder different from a scheduler.

**Release C — AI authoring.**
Plain English → draft workflow rows → human review → activate. The model never
writes to an active workflow and never schedules a send directly.

## 6. What this costs

Release A is the largest single feature since sending: four tables, one
scheduler path through the existing queue, one list screen, one builder-less
editor, plus consent and unsubscribe state. It is not a weekend, and it should
not pretend to be one by cutting the idempotency and consent corners — those
are the parts that produce support tickets from real customers.

## 7. What changed in this repository to record the decision

- `PRD.md` §1 and §16 — SMS/WhatsApp/push removed as a promise; automation and
  AI restated as depth in email rather than breadth.
- `docs/DECISIONS.md` — ADR-061.
- `packages/config/src/features.ts` — `marketing_automations`,
  `marketing_templates`, `segments` move from `not_supported` to
  `coming_soon`: in scope, still refusing every request, still `mvp: false`.
  Nothing becomes reachable by this change; it only stops the registry
  claiming these are things Calder will never do.
