import { and, eq, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import { db } from "../db";
import { costAllocations, providerCosts } from "../db/schema/costs";
import { resources } from "../db/schema/resources";
import { refreshAllocationsInTx } from "./auto-allocate";
import { domainShares } from "./aws-domains";
import type { AwsMetering, AwsReport } from "./aws-model";
import { buildAwsReport } from "./aws-report";
import { toEurCents } from "./fx";
import { AWS_COST_LABEL, AWS_DNS_LABEL_PREFIX, periodOf } from "./margin";

export { AWS_COST_LABEL, AWS_DNS_LABEL_PREFIX };
export const AWS_COST_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function isAwsCostRefreshDue(lastUpdatedAt: Date | null, now: Date): boolean {
  if (!lastUpdatedAt) return true;
  return now.getTime() - lastUpdatedAt.getTime() >= AWS_COST_REFRESH_INTERVAL_MS;
}

export async function shouldRefreshAwsCost(now: Date): Promise<boolean> {
  const [existing] = await db
    .select({ updatedAt: providerCosts.updatedAt, metadata: providerCosts.metadata })
    .from(providerCosts)
    .where(
      and(
        eq(providerCosts.provider, "aws"),
        eq(providerCosts.period, periodOf(now)),
        eq(providerCosts.label, AWS_COST_LABEL),
      ),
    )
    .limit(1);
  // Upgrade a legacy pool immediately, but never retry paid calls at inventory cadence.
  if (!existing?.metadata.awsReport && !existing?.metadata.awsAttemptAt) return true;
  return isAwsCostRefreshDue(existing.updatedAt, now);
}

export interface DnsZoneShape {
  name: string;
  private?: boolean;
}

function domainName(name: string) {
  return name
    .trim()
    .replace(/\.$/, "")
    .toLowerCase()
    .replace(/^www\./, "");
}

// Each public hosted zone has one vote, including zones without an active CI.
// Sorting assigns leftover cents consistently across inventory page orders.
export function splitDnsCost(input: { zones: DnsZoneShape[]; route53Cents: number }) {
  const names = input.zones
    .filter((z) => !z.private)
    .map((z) => domainName(z.name))
    .sort();
  const cents = input.route53Cents;
  if (!names.length || cents <= 0) return [];
  const base = Math.floor(cents / names.length);
  return names
    .map((zone, i) => ({ zone, cents: base + Number(i < cents % names.length) }))
    .filter((part) => part.cents > 0);
}

export async function ingestAwsCost(raw: Record<string, unknown>): Promise<void> {
  const metering = (raw.cost as { metering?: AwsMetering } | undefined)?.metering;
  if (!metering) return;
  const report: AwsReport = buildAwsReport(metering, domainShares(metering));
  const { period } = report;
  const block = raw.zones as { list?: DnsZoneShape[]; count?: number } | undefined;
  const zones = block?.list;
  const completeZones =
    Array.isArray(zones) && (block?.count == null || block.count === zones.length);
  const amounts = new Map<string, number>();
  for (const { zone, cents } of splitDnsCost({
    zones: completeZones ? zones : [],
    route53Cents: report.dnsCents,
  })) {
    amounts.set(zone, (amounts.get(zone) ?? 0) + cents);
  }
  for (const term of report.domains) {
    const name = domainName(term.domain);
    amounts.set(name, (amounts.get(name) ?? 0) + term.shareCents);
  }

  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${period}))`);
    const existing = await tx
      .select()
      .from(providerCosts)
      .where(and(eq(providerCosts.provider, "aws"), eq(providerCosts.period, period)))
      .for("update");
    const account = existing.find((p) => p.label === AWS_COST_LABEL);
    const previous = account?.metadata.awsReport as AwsReport | undefined;
    if (previous && Date.parse(previous.observedAt) > Date.parse(report.observedAt)) return;
    const stale = existing.filter(
      (p) => p.source === "metered" && p.label.startsWith(`${AWS_DNS_LABEL_PREFIX} `),
    );
    // Keep an existing breakdown intact if either inventory feed was unavailable.
    // On first import the unsupported portion remains in account overhead.
    const lostDns = !completeZones && stale.length > 0 && (previous?.dnsCents ?? 1) > 0;
    const lostTerms = metering.domains === null && previous?.domains.some((d) => d.shareCents > 0);
    if (account && (lostDns || lostTerms)) {
      await tx
        .update(providerCosts)
        .set({
          metadata: { ...account.metadata, awsAttemptAt: report.observedAt },
          updatedAt: new Date(),
        })
        .where(eq(providerCosts.id, account.id));
      return;
    }
    const domains = await tx
      .select({ id: resources.id, name: resources.externalId })
      .from(resources)
      .where(and(eq(resources.type, "domain"), eq(resources.status, "active")))
      .orderBy(resources.id);
    const byName = new Map(domains.map((d) => [domainName(d.name), d.id]));
    const retained = new Set<string>();
    let overhead = report.operatingCents;
    async function save(
      label: string,
      amountCents: number,
      resourceId: string | null,
      metadata?: Record<string, unknown>,
    ) {
      const values = {
        amountCents,
        resourceId,
        currency: "EUR",
        source: "metered" as const,
        metadata,
        updatedAt: new Date(),
      };
      const [saved] = await tx
        .insert(providerCosts)
        .values({ provider: "aws", period, label, ...values })
        .onConflictDoUpdate({
          target: [providerCosts.provider, providerCosts.period, providerCosts.label],
          set: values,
          setWhere: eq(providerCosts.source, "metered"),
        })
        .returning({ id: providerCosts.id });
      if (!saved) throw new Error("AWS cost label conflicts with a fixed pool");
    }
    for (const [name, cents] of amounts) {
      const id = byName.get(name);
      if (!id || cents <= 0) continue;
      const label = `${AWS_DNS_LABEL_PREFIX} ${name}`;
      await save(label, cents, id);
      retained.add(label);
      overhead -= cents;
    }
    if (overhead < 0) throw new Error("AWS domain costs exceed operating costs");
    await save(AWS_COST_LABEL, overhead, null, {
      ...account?.metadata,
      awsReport: report,
      awsAttemptAt: report.observedAt,
    });

    // Deleting a pool cascades to its shares. Keep explicitly assigned pools at zero.
    const removed = stale.filter((p) => !retained.has(p.label)).map((p) => p.id);
    if (removed.length) {
      const manual = await tx
        .select({ id: costAllocations.providerCostId })
        .from(costAllocations)
        .where(
          and(inArray(costAllocations.providerCostId, removed), eq(costAllocations.auto, false)),
        );
      const reserved = new Set(manual.map((a) => a.id));
      await tx.delete(providerCosts).where(
        inArray(
          providerCosts.id,
          removed.filter((id) => !reserved.has(id)),
        ),
      );
      await tx
        .update(providerCosts)
        .set({ amountCents: 0 })
        .where(
          inArray(
            providerCosts.id,
            removed.filter((id) => reserved.has(id)),
          ),
        );
    }
    if (period === periodOf(new Date())) await refreshAllocationsInTx(tx, period);
  });
}

// Upsert per-project Railway cost pools from a check's estimated-cost block. Each
// project becomes a resource-scoped pool (resourceId = the railway_project CI), so
// the allocator splits it across that project's services automatically. Stale
// per-project pools (project removed) are pruned. Manual ('fixed') pools untouched.
export async function ingestRailwayCost(raw: Record<string, unknown>): Promise<void> {
  const cost = raw.cost as
    | {
        period?: string;
        currency?: string;
        projects?: { projectId: string; amountCents: number }[];
      }
    | undefined;
  if (!cost?.period || !Array.isArray(cost.projects)) return;
  const srcCurrency = cost.currency ?? "USD";

  // Map Railway project id -> its CI resource id (external_id holds the project id).
  const projRows = await db
    .select({ id: resources.id, externalId: resources.externalId })
    .from(resources)
    .where(and(eq(resources.provider, "railway"), eq(resources.type, "railway_project")));
  const idByExt = new Map(projRows.map((r) => [r.externalId, r.id]));

  const seen = new Set<string>();
  for (const p of cost.projects) {
    const resourceId = idByExt.get(p.projectId);
    if (!resourceId || typeof p.amountCents !== "number") continue;
    seen.add(resourceId);
    // Railway prices in USD; store EUR (the app's single reporting currency).
    const eurCents = toEurCents(p.amountCents, srcCurrency);
    await db
      .insert(providerCosts)
      .values({
        provider: "railway",
        period: cost.period,
        // Stable, readable pool label keyed to the project CI.
        label: `railway:${p.projectId}`,
        resourceId,
        source: "metered",
        amountCents: eurCents,
        currency: "EUR",
      })
      .onConflictDoUpdate({
        target: [providerCosts.provider, providerCosts.period, providerCosts.label],
        set: { amountCents: eurCents, resourceId, currency: "EUR", source: "metered" },
      });
  }

  // Prune this period's metered Railway pools whose project is gone from the
  // account (or all of them if nothing priced this cycle). Manual pools untouched.
  const pruneWhere = [
    eq(providerCosts.provider, "railway"),
    eq(providerCosts.period, cost.period),
    eq(providerCosts.source, "metered"),
    isNotNull(providerCosts.resourceId),
  ];
  if (seen.size > 0) pruneWhere.push(notInArray(providerCosts.resourceId, [...seen]));
  await db.delete(providerCosts).where(and(...pruneWhere));
}
