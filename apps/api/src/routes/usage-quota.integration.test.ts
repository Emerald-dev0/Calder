import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

// Gate: needs a live Postgres (local docker). CI-safe skip otherwise.
process.env.RUN_INTEGRATION_TESTS ??= "";
const ENABLED = process.env.RUN_INTEGRATION_TESTS === "1";
const gate = ENABLED ? describe : describe.skip;

async function reachable(): Promise<boolean> {
  try {
    const { getDb } = await import("@calder/db");
    const { sql } = await import("drizzle-orm");
    const db = getDb();
    await db.execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Phase 2 acceptance (ADR-036):
 * - Quota blocks at the plan limit on the live path (402 plan_limit_reached),
 *   returns limit/usage/reset, and persists NOTHING for the refused send.
 * - Batch ingest applies the same gate per message.
 * - Test-key sends are never limited, never metered, stamp env='test', and
 *   drain exclusively through the mock provider — even in a deploy with
 *   live AWS credentials (no SES attempt possible for those rows).
 * - The usage ledger is exactly-once: deterministic ids make retries,
 *   replays and double-drains no-ops.
 * - Aggregation is idempotent: re-running the cron converges to the same
 *   summary, quantity stable.
 * - Period rollover: a stamped subscription cycle anchors the window; usage
 *   counting follows the cycle, not the calendar month blindly.
 * - Gmail daily cap accounting is exact: only sends that actually went via
 *   Gmail count (SES volume must never exhaust a Gmail quota).
 */
gate("usage, quota & env isolation (live Postgres)", async () => {
  const { randomBytes, randomUUID } = await import("node:crypto");
  const dbModule = await import("@calder/db");
  const {
    getDb,
    organizations,
    organizationMembers,
    projects,
    users,
    emails,
    usageRecords,
    usageSummaries,
    plans,
    subscriptions,
    projectTransports,
    recordSendUsage,
    aggregateUsageNow,
    orgUsagePeriod,
    cleanupSuiteOrg,
  } = dbModule;
  const { eq, and, count } = await import("drizzle-orm");
  const { sql } = await import("drizzle-orm");
  const { createApp } = await import("../app.js");
  const { registerDevKey } = await import("../middleware/auth.js");
  const { drainPendingEmails } = await import("../lib/drain.js");
  const { PLAN_LIMITS } = await import("@calder/config");

  const suffix = randomBytes(4).toString("hex");
  const rid = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

  // Org A sits AT the free-tier limit (5_000 live emails this period).
  // Org B starts clean. Org C carries a Gmail transport with a small cap.
  const orgA = `org_qa_${suffix}`;
  const orgB = `org_qb_${suffix}`;
  const orgC = `org_qc_${suffix}`;
  const orgD = `org_qd_${suffix}`;
  const orgE = `org_qe_${suffix}`;
  const projA = `proj_qa_${suffix}`;
  const projB = `proj_qb_${suffix}`;
  const projC = `proj_qc_${suffix}`;
  const projD = `proj_qd_${suffix}`;
  const projE = `proj_qe_${suffix}`;
  const userId = `usr_qty_${suffix}`;
  // Resolved in beforeAll: the catalog row for tier "free" either already
  // exists (a seeded, production-like database — `pnpm --filter @calder/db
  // db:seed`) or this suite creates it. Integration suites must not assume an
  // empty catalog, and must never delete a row they did not create.
  let planId = `plan_qty_${suffix}`;
  let planCreatedBySuite = false;
  const liveKeyA = `calder_live_qty_a_${suffix}`;
  const testKeyA = `calder_test_qty_a_${suffix}`;
  const liveKeyB = `calder_live_qty_b_${suffix}`;
  const liveKeyC = `calder_live_qty_c_${suffix}`;
  const liveKeyE = `calder_live_qty_e_${suffix}`;

  const app = createApp();
  const postEmails = (key: string, body: unknown) =>
    app.request("/v1/emails", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });

  // Id of the test-env row created below. The auto-kicked drain (or another
  // file's global drain on a shared database) may settle it before the
  // metering test runs, so that test must use this id instead of assuming
  // the row is still queued.
  let testRowId = "";

  /** Poll until the drain (auto-kicked by the route, or our explicit call) finished with the row. */
  async function waitSettled(emailId: string, timeoutMs = 20_000) {
    const db = getDb();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const [row] = await db.select().from(emails).where(eq(emails.id, emailId)).limit(1);
      if (row && (row.status === "sent" || row.status === "failed")) {
        return row;
      }
      if (Date.now() > deadline) return row;
      await new Promise((r) => setTimeout(r, 400));
      // The drain is global and batch-limited: on a shared database other
      // suites' rows can fill a batch, so keep nudging ours along rather than
      // waiting for a claim that may never come.
      await drainPendingEmails(getDb(), { batch: 20 }).catch(() => {});
    }
  }

  const FREE_LIMIT = PLAN_LIMITS.free.emailsPerMonth!;
  // Free's daily cap is catalogue data (100 since ADR-062), so seed to one
  // below it rather than hardcoding what it used to be.
  const DAILY_CAP = PLAN_LIMITS.free.dailySendCap!;

  beforeAll(async () => {
    if (!(await reachable())) return;
    const db = getDb();
    const { allowRawSenders } = await import("../test-support/senders.js");
    await db.insert(users).values({ id: userId, email: `qty-${suffix}@test.test` });
    const insertedPlan = await db
      .insert(plans)
      .values({ id: planId, tier: "free", name: "Qty Free" })
      .onConflictDoNothing({ target: plans.tier })
      .returning({ id: plans.id });
    if (insertedPlan.length > 0) {
      planCreatedBySuite = true;
    } else {
      const [existing] = await db
        .select({ id: plans.id })
        .from(plans)
        .where(eq(plans.tier, "free"))
        .limit(1);
      planId = existing!.id;
    }
    for (const [orgId, projId, name] of [
      [orgA, projA, "At Limit"],
      [orgB, projB, "Clean"],
      [orgC, projC, "Gmail"],
      [orgD, projD, "Aggregation"],
      [orgE, projE, "Daily"],
    ] as const) {
      await db
        .insert(organizations)
        .values({ id: orgId, name, slug: `${name.toLowerCase().replace(/\s+/g, "-")}-${suffix}` });
      await db
        .insert(organizationMembers)
        // One membership per org: the id must be unique per org. (It used to
        // end in a slice of the PROJECT id, which is identical for all three
        // orgs here — a guaranteed primary-key collision on a live database.)
        .values({ id: `orgm_${orgId}`, organizationId: orgId, userId, role: "owner" });
      await db.insert(projects).values({ id: projId, organizationId: orgId, name: "P", slug: "p" });
      // Stage 3.3: these projects send live from bare `test.test` addresses.
      await allowRawSenders(db, projId);
    }
    registerDevKey(liveKeyA, {
      apiKeyId: rid("key"),
      projectId: projA,
      organizationId: orgA,
      env: "live",
    });
    registerDevKey(testKeyA, {
      apiKeyId: rid("key"),
      projectId: projA,
      organizationId: orgA,
      env: "test",
    });
    registerDevKey(liveKeyB, {
      apiKeyId: rid("key"),
      projectId: projB,
      organizationId: orgB,
      env: "live",
    });
    registerDevKey(liveKeyC, {
      apiKeyId: rid("key"),
      projectId: projC,
      organizationId: orgC,
      env: "live",
    });

    await db
      .update(organizations)
      .set({ createdAt: new Date(Date.now() - 72 * 60 * 60 * 1000) })
      .where(eq(organizations.id, orgE));
    registerDevKey(liveKeyE, {
      apiKeyId: rid("key"),
      projectId: projE,
      organizationId: orgE,
      env: "live",
    });
    await db.execute(sql`INSERT INTO emails (id, project_id, "from", "to", subject, text, status, env)
      SELECT ${rid("em_daily")} || '_' || g, ${projE}, 'seed@test.test', 'r@test.test', 'seed', 'x', 'failed', 'live'
      FROM generate_series(1, ${DAILY_CAP - 1}) AS g`);

    // Seed org A at the cap in ONE statement (not 5k round trips). Rows are
    // status 'sent' so the drain claims never touch them; acceptance-counts
    // count every live row in the period regardless of status.
    await db.execute(sql`
      INSERT INTO emails (id, project_id, "from", "to", subject, text, status)
      SELECT ${rid("em_seed")} || '_' || g, ${projA}, 'seed@test.test', 'r@test.test', 'seed', 'x', 'sent'
      FROM generate_series(1, ${FREE_LIMIT}) AS g
    `);
  });

  afterAll(async () => {
    if (!(await reachable())) return;
    const db = getDb();
    // Quiescent cleanup per org (see drain.integration.test.ts): never pull
    // claimed rows out from under a parallel drain.
    for (const orgId of [orgA, orgB, orgC, orgD, orgE]) {
      await cleanupSuiteOrg(db, orgId);
    }
    await db.delete(subscriptions).where(eq(subscriptions.organizationId, orgB));
    if (planCreatedBySuite) await db.delete(plans).where(eq(plans.id, planId));
    await db.delete(users).where(eq(users.id, userId));
  });

  it("enforces the daily cap on API sends and preserves an idempotent replay", async () => {
    const payload = {
      from: `daily-${suffix}@test.test`,
      to: "r@test.test",
      subject: "daily",
      text: "x",
    };
    const send = (key: string) =>
      app.request("/v1/emails", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${liveKeyE}`,
          "idempotency-key": key,
        },
        body: JSON.stringify(payload),
      });
    const first = await send(`daily-${suffix}`);
    expect(first.status).toBe(202);
    const firstBody = await first.json();
    const replay = await send(`daily-${suffix}`);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(firstBody);
    const blocked = await send(`daily-new-${suffix}`);
    expect(blocked.status).toBe(402);
    const body = (await blocked.json()) as {
      error: { code: string; details: { limit: number; usage: number; window: string } };
    };
    expect(body.error.code).toBe("plan_limit_reached");
    expect(body.error.details).toMatchObject({
      limit: DAILY_CAP,
      usage: DAILY_CAP,
      window: "daily",
    });
    const [row] = await getDb()
      .select({ value: count() })
      .from(emails)
      .where(eq(emails.projectId, projE));
    expect(Number(row?.value)).toBe(DAILY_CAP);
  });

  it("live send at the plan limit is refused with plan_limit_reached and persists nothing", async () => {
    const res = await postEmails(liveKeyA, {
      from: `a-${suffix}@test.test`,
      to: "r@test.test",
      subject: "over quota",
      text: "x",
    });
    expect(res.status).toBe(402);
    const body = (await res.json()) as {
      error: {
        code: string;
        message: string;
        details?: { limit: number; usage: number };
        fix?: string;
      };
    };
    expect(body.error.code).toBe("plan_limit_reached");
    expect(body.error.details?.limit).toBe(FREE_LIMIT);
    expect(body.error.details?.usage).toBe(FREE_LIMIT);
    expect(body.error.fix ?? "").toMatch(/reset/i);

    // Nothing persisted for the refused send.
    const db = getDb();
    const countRows = await db
      .select({ value: count() })
      .from(emails)
      .where(eq(emails.projectId, projA));
    expect(Number(countRows[0]?.value ?? 0)).toBe(FREE_LIMIT);
  });

  it("batch ingest applies the quota gate per message", async () => {
    const res = await app.request("/v1/emails/batch", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${liveKeyA}` },
      body: JSON.stringify({
        from: `a-${suffix}@test.test`,
        messages: [
          { to: "b1@test.test", subject: "s", text: "x" },
          { to: "b2@test.test", subject: "s", text: "x" },
        ],
      }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      data: {
        accepted: number;
        skipped: number;
        results: Array<{ status: string; reason?: string }>;
      };
    };
    expect(body.data.accepted).toBe(0);
    expect(body.data.results).toHaveLength(2);
    for (const r of body.data.results) {
      expect(r.status).toBe("skipped");
      expect(r.reason ?? "").toMatch(/plan allows|exceed the limit/i);
    }
  });

  it("test-key sends are never limited even when the org is at cap", async () => {
    const res = await postEmails(testKeyA, {
      from: `a-${suffix}@test.test`,
      to: "t@test.test",
      subject: "test email",
      text: "x",
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { id: string; status: string };
    const db = getDb();
    const [row] = await db.select().from(emails).where(eq(emails.id, body.id)).limit(1);
    expect(row?.env).toBe("test");
    testRowId = body.id;
  });

  it("under-limit org accepts live sends (env stamped live)", async () => {
    const res = await postEmails(liveKeyB, {
      from: `b-${suffix}@test.test`,
      to: "r@test.test",
      subject: "fine",
      text: "x",
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { id: string; status: string };
    const db = getDb();
    const [row] = await db.select().from(emails).where(eq(emails.id, body.id)).limit(1);
    expect(row?.env).toBe("live");
  });

  it("test rows drain through the mock provider only, and are never metered", async () => {
    const db = getDb();
    // Use the id captured at creation: the row may already be claimed/sent
    // by the route's auto-kick or another file's global drain. Fall back to
    // a queued-row lookup only if the tests ever reorder.
    let rowId = testRowId;
    if (!rowId) {
      const [testRow] = await db
        .select()
        .from(emails)
        .where(
          and(eq(emails.projectId, projA), eq(emails.status, "queued"), eq(emails.env, "test"))
        )
        .limit(1);
      expect(testRow).toBeTruthy();
      rowId = testRow!.id;
    }

    // The route auto-kicks a drain, so this row may already be claimed and
    // mid-flight; our explicit kick can be a no-op. Wait for it to settle
    // instead of assuming one drain call finished the job.
    await drainPendingEmails(getDb(), { batch: 100 }).catch(() => {});
    const after = await waitSettled(rowId);

    expect(after?.status).toBe("sent");
    expect(after?.provider).toBe("mock");
    expect(after?.transport).toBe("mock");

    // No ledger row for the test send.
    const [ledger] = await db
      .select({ value: count() })
      .from(usageRecords)
      .where(eq(usageRecords.id, `ur_${rowId}`));
    expect(Number(ledger?.value ?? 0)).toBe(0);
  }, 60_000);

  it("ledger writes are exactly-once across retries and replays", async () => {
    const db = getDb();
    const emailId = rid("em_meter");
    await db.insert(emails).values({
      id: emailId,
      projectId: projB,
      from: "m@test.test",
      to: "r@test.test",
      subject: "meter",
      text: "x",
      status: "sent",
    });
    const first = await recordSendUsage(db, { emailId, projectId: projB, env: "live" });
    const retry = await recordSendUsage(db, { emailId, projectId: projB, env: "live" });
    const replay = await recordSendUsage(db, { emailId, projectId: projB, env: "live" });
    expect(first).toBe(true);
    expect(retry).toBe(false);
    expect(replay).toBe(false);
    const ledgerRows = await db
      .select({ value: count() })
      .from(usageRecords)
      .where(eq(usageRecords.id, `ur_${emailId}`));
    expect(Number(ledgerRows[0]?.value ?? 0)).toBe(1);

    // Test-env deliveries are never metered.
    expect(await recordSendUsage(db, { emailId: rid("em_t"), projectId: projB, env: "test" })).toBe(
      false
    );
  });

  it("aggregation is idempotent: re-running converges to the same summary", async () => {
    const db = getDb();
    // Use a dedicated org with no queue deliveries: global drains can settle
    // org B's earlier live email between the two aggregation runs.
    const emailId = rid("em_aggregation");
    await db.insert(emails).values({
      id: emailId,
      projectId: projD,
      from: "m@test.test",
      to: "r@test.test",
      subject: "meter",
      text: "x",
      status: "sent",
    });
    await recordSendUsage(db, { emailId, projectId: projD, env: "live" });
    // Read OUR org's rollup across the two runs. The aggregate is global (it
    // folds every org with ledger entries), and turbo runs packages against
    // one database concurrently, so the global {orgs, rows} counters move with
    // whatever else is running — they are not a convergence signal.
    const orgDQuantity = async () => {
      const [s] = await getDb()
        .select({ quantity: usageSummaries.quantity })
        .from(usageSummaries)
        .where(and(eq(usageSummaries.organizationId, orgD)))
        .limit(1);
      return s?.quantity ?? null;
    };

    const n1 = await aggregateUsageNow(db);
    const q1 = await orgDQuantity();
    const n2 = await aggregateUsageNow(getDb());
    const q2 = await orgDQuantity();

    // Contract consumed by POST /cron/aggregate-usage: { orgs, rows }.
    expect(n1.rows).toBeGreaterThanOrEqual(1);
    expect(n1.orgs).toBeGreaterThanOrEqual(1);
    // Convergence: re-running folds the same ledger into the same rollup, and
    // never loses an org that was already folded.
    expect(q2).toBe(q1);
    expect(n2.rows).toBeGreaterThanOrEqual(1);

    const rows1 = await db
      .select()
      .from(usageSummaries)
      .where(and(eq(usageSummaries.organizationId, orgD)));
    const rows2 = await getDb()
      .select()
      .from(usageSummaries)
      .where(and(eq(usageSummaries.organizationId, orgD)));
    expect(rows2).toEqual(rows1);
    // The rollup must equal the dedicated org's stable ledger sum.
    const [ledgerSum] = await db
      .select({ value: sql<number>`coalesce(sum(${usageRecords.quantity}), 0)` })
      .from(usageRecords)
      .where(eq(usageRecords.organizationId, orgD));
    expect(rows1[0]?.quantity).toBe(Number(ledgerSum?.value ?? 0));
    expect(rows1[0]?.quantity).toBeGreaterThanOrEqual(1);
  });

  it("subscription period stamps anchor the usage window (rollover keeps cycle day)", async () => {
    const db = getDb();
    await db.insert(subscriptions).values({
      id: rid("sub"),
      organizationId: orgB,
      planId,
      status: "active",
      currentPeriodStart: new Date("2025-01-15T10:00:00Z"),
      currentPeriodEnd: new Date("2025-02-15T10:00:00Z"),
    });
    const period = await orgUsagePeriod(db, orgB, new Date());
    const now = Date.now();
    expect(period.start.getTime()).toBeLessThanOrEqual(now);
    expect(period.end.getTime()).toBeGreaterThan(now);
    // Cycle-preserving: still anchored to the 15th, not the 1st.
    expect(period.start.getUTCDate()).toBe(15);
    expect(period.end.getUTCDate()).toBe(15);
    await db.delete(subscriptions).where(eq(subscriptions.organizationId, orgB));
  });

  it("drains Gmail through the API, respects the shared cap, and ignores SES history", async () => {
    const db = getDb();
    const { encryptSecret } = await import("@calder/auth");
    const { resetConfig } = await import("@calder/config");
    const { gmailAllowanceForTransport, gmailSendAttempts, senderIdentities } =
      await import("@calder/db");
    const { createHash } = await import("node:crypto");
    const address = `gmail-${suffix}@gmail.com`;
    const transportId = rid("ptr");
    const [iv, ciphertext, tag] = encryptSecret(
      JSON.stringify({ refreshToken: "fixture-refresh" }),
      "gmail"
    ).split(":");
    await db.insert(projectTransports).values({
      id: transportId,
      projectId: projC,
      type: "gmail",
      label: address,
      status: "active",
      isDefault: true,
      encryptedCredentials: { iv: iv!, ciphertext: ciphertext!, tag: tag! },
      dailyCap: 2,
    });
    const senderId = rid("sender");
    await db.insert(senderIdentities).values({
      id: senderId,
      projectId: projC,
      email: address,
      displayName: "Gmail Test",
      type: "gmail",
      status: "connected",
      transportId,
    });
    await db.execute(sql`INSERT INTO emails (id, project_id, "from", "to", subject, text, status, transport)
      SELECT ${rid("em_ses")} || '_' || g, ${projC}, ${address}, 'r@test.test', 'hist', 'x', 'sent', 'ses' FROM generate_series(1, 4) AS g`);
    vi.stubEnv("GOOGLE_CLIENT_ID", "test-client");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-secret");
    resetConfig();
    let providerSends = 0;
    const messages: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === "https://oauth2.googleapis.com/token")
          return Response.json({ access_token: "test-token", expires_in: 3600 });
        if (url === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send") {
          providerSends++;
          const body = JSON.parse(String(init?.body)) as { raw: string };
          messages.push(Buffer.from(body.raw, "base64url").toString());
          return Response.json({ id: `msg-${providerSends}` });
        }
        throw new Error(`Unexpected request: ${url}`);
      })
    );
    try {
      for (let i = 0; i < 3; i++) {
        const res = await postEmails(liveKeyC, {
          from: address,
          to: "r@test.test",
          subject: "gmail probe",
          text: "hello",
        });
        expect(res.status).toBe(202);
        const id = ((await res.json()) as { id: string }).id;
        await drainPendingEmails(db, { batch: 50 });
        const row = await waitSettled(id);
        expect(row?.status).toBe(i < 2 ? "sent" : "failed");
        if (i === 2) expect(row?.lastError).toBe("gmail_cap");
      }
      expect(providerSends).toBe(2);
      expect(messages[0]).toContain(`From: ${address}`);
      expect(messages[0]).toContain("hello");
      expect(messages[0]).toMatch(/calder/i);
      expect(await gmailAllowanceForTransport(db, projC, transportId)).toMatchObject({
        used: 2,
        remaining: 0,
        limit: 2,
      });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      resetConfig();
      const hash = createHash("sha256").update(address).digest("hex");
      await db.delete(gmailSendAttempts).where(eq(gmailSendAttempts.accountHash, hash));
      await db.delete(senderIdentities).where(eq(senderIdentities.id, senderId));
      await db.delete(projectTransports).where(eq(projectTransports.id, transportId));
    }
  }, 60_000);
});
