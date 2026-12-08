import Link from "next/link";
import { fmtAgo, fmtInt, fmtMoney } from "@/lib/control/format";
import { requireSection } from "@/lib/control/guard";
import { formatByCurrency, organizationRows } from "@/lib/control/queries";
import { planDisplayLabel } from "@calder/config";
import { Badge, Empty, PageHeader, Panel, Stat } from "@/control/_components/ui";

export const dynamic = "force-dynamic";

export default async function OrganizationsPage({
  searchParams,
}: {
  searchParams: Promise<{ plan?: string; q?: string }>;
}) {
  const query = await searchParams;
  await requireSection("customers");
  const all = await organizationRows();
  const q = query.q?.toLowerCase();
  const filtered = all.filter((o) => {
    if (query.plan && o.plan !== query.plan) return false;
    if (q && !`${o.name} ${o.slug}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const paying = filtered.filter((o) => o.plan && o.plan !== "free");

  return (
    <>
      <PageHeader
        eyebrow="Customers"
        title="Organizations"
        subtitle="Billing and ownership boundary for every customer. Open one for the full 360°: members, projects, plan, usage, audit trail."
      />

      <div className="cp-stats">
        <Stat label="Organizations" value={fmtInt(all.length)} />
        <Stat label="On a paid plan" value={fmtInt(paying.length)} />
        <Stat
          label="Free tier"
          value={fmtInt(filtered.filter((o) => !o.plan || o.plan === "free").length)}
        />
        <Stat
          label="MRR (filtered)"
          value={formatByCurrency(
            paying.reduce<Array<{ currency: string; cents: number }>>((acc, o) => {
              if (!o.monthlyCents) return acc;
              const hit = acc.find((a) => a.currency === o.currency);
              if (hit) hit.cents += o.monthlyCents;
              else acc.push({ currency: o.currency, cents: o.monthlyCents });
              return acc;
            }, [])
          )}
          hint="USD, active subscriptions"
        />
      </div>

      <Panel
        title="Directory"
        caption={`${fmtInt(filtered.length)} organizations · newest first`}
        flush
      >
        <form className="cp-filters" method="get" style={{ padding: "12px 16px 0" }}>
          <input
            className="cp-input"
            type="search"
            name="q"
            placeholder="Search name or slug…"
            defaultValue={query.q ?? ""}
            style={{ minWidth: 220 }}
          />
          <select
            className="cp-select"
            name="plan"
            defaultValue={query.plan ?? ""}
            aria-label="Plan"
          >
            <option value="">All plans</option>
            <option value="free">Free</option>
            <option value="starter">Starter</option>
            <option value="pro">Growth</option>
            <option value="scale">Scale</option>
            <option value="premium">Premium (retired)</option>
          </select>
          <button className="cp-btn primary" type="submit">
            Apply
          </button>
          {(query.q || query.plan) && (
            <Link className="cp-btn" href="/control/customers/organizations">
              Clear
            </Link>
          )}
        </form>

        {filtered.length === 0 ? (
          <Empty title="No organizations match" />
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="cp-table">
              <thead>
                <tr>
                  <th>Organization</th>
                  <th>Members</th>
                  <th>Projects</th>
                  <th>Plan</th>
                  <th>Period ends</th>
                  <th>MRR</th>
                  <th>Joined</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((o) => (
                  <tr key={o.id}>
                    <td>
                      <Link href={`/control/customers/organizations/${o.id}`}>{o.name}</Link>{" "}
                      <span className="mono" style={{ fontSize: 11, color: "var(--cp-faint)" }}>
                        {o.slug}
                      </span>
                    </td>
                    <td className="cp-num">{fmtInt(o.members)}</td>
                    <td className="cp-num">{fmtInt(o.projects)}</td>
                    <td>
                      {o.plan ? (
                        <Badge tone={o.plan === "free" ? undefined : "accent"}>
                          {planDisplayLabel(o.plan)}
                        </Badge>
                      ) : (
                        <span style={{ color: "var(--cp-faint)" }}>none</span>
                      )}
                    </td>
                    <td className="mono" style={{ fontSize: 12.5, color: "var(--cp-muted)" }}>
                      {o.periodEnd ? new Date(o.periodEnd).toISOString().slice(0, 10) : "—"}
                    </td>
                    <td className="cp-num">
                      {o.monthlyCents ? fmtMoney(o.monthlyCents, o.currency) : "—"}
                    </td>
                    <td className="mono" style={{ fontSize: 12.5, color: "var(--cp-muted)" }}>
                      {fmtAgo(new Date(o.createdAt))}
                    </td>
                    <td>
                      <Link href={`/control/customers/organizations/${o.id}`}>inspect →</Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}
