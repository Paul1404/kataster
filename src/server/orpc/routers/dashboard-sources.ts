import { and, eq, inArray, sql } from "drizzle-orm";
import { enabledSource } from "../../connectors/source-filter";
import { backupLabel } from "../../costs/backblaze";
import { clusterTotal, latestPlan } from "../../costs/contabo";
import { AWS_COST_LABEL, isAwsCostRefreshDue } from "../../costs/ingest";
import { db } from "../../db";
import { assets } from "../../db/schema/assets";
import { providerCosts } from "../../db/schema/costs";
import { hostInventory } from "../../db/schema/host-inventory";
import { resources } from "../../db/schema/resources";

async function sourceRows(period: string) {
  const [latest, feeds, pools, backups] = await Promise.all([
    latestPlan(db, period),
    db
      .select({
        id: assets.id,
        resourceId: assets.resourceId,
        name: assets.name,
        connector: assets.connectorId,
        status: assets.lastStatus,
        checked: assets.lastCheckedAt,
        observed: hostInventory.observedAt,
        host: resources.externalId,
      })
      .from(assets)
      .leftJoin(
        resources,
        and(
          eq(resources.id, assets.resourceId),
          eq(resources.status, "active"),
          eq(resources.type, "host"),
        ),
      )
      .leftJoin(hostInventory, eq(hostInventory.hostname, resources.externalId))
      .where(enabledSource)
      .orderBy(assets.name),
    db
      .select({
        provider: providerCosts.provider,
        label: providerCosts.label,
        source: providerCosts.source,
        resourceId: providerCosts.resourceId,
        cents: providerCosts.amountCents,
        updated: providerCosts.updatedAt,
        estimated: sql<boolean>`(${providerCosts.metadata}->'estimated') = 'true'::jsonb`,
      })
      .from(providerCosts)
      .where(
        and(
          eq(providerCosts.period, period),
          eq(providerCosts.currency, "EUR"),
          inArray(providerCosts.provider, ["aws", "backblaze"]),
        ),
      ),
    db
      .select({
        id: resources.id,
        hostname: sql<string>`${resources.metadata}->>'hostname'`,
        externalId: resources.externalId,
      })
      .from(resources)
      .where(
        and(
          eq(resources.type, "backup"),
          eq(resources.provider, "backblaze"),
          eq(resources.status, "active"),
        ),
      ),
  ]);
  return { latest, feeds, pools, backups };
}

export async function loadSourceCoverage(period: string) {
  return projectSourceCoverage(period, await sourceRows(period), new Date());
}

export function projectSourceCoverage(
  period: string,
  { latest, feeds, pools, backups }: Awaited<ReturnType<typeof sourceRows>>,
  now: Date,
) {
  const fresh = (observed: Date | null) =>
    !!observed && now.getTime() - observed.getTime() <= 45 * 60_000;
  const hosts = feeds.filter((f) => f.connector === "managed-host");
  const aws = feeds
    .filter((f) => f.connector === "aws")
    .map((f) => ({
      id: f.id,
      name: f.name,
      checked: f.checked,
      status: f.status,
      complete:
        f.status === "up" && !!f.checked && now.getTime() - f.checked.getTime() <= 3_600_000,
    }));
  function report(id: string) {
    const row = hosts.find((f) => f.resourceId === id);
    const observed = row?.observed ?? null;
    return {
      id,
      name: row?.host ?? null,
      observed,
      fresh: fresh(observed),
    };
  }
  const vertex = latest
    ? {
        ...report(latest.plan.clusterId),
        nodes: latest.plan.nodes.map((n) => ({
          ...report(n.resourceId),
          cents: n.serverCents + n.networkCents,
        })),
        period: latest.period,
        cents: clusterTotal(latest.plan),
        storage: latest.plan.imageStorageCents,
      }
    : null;
  const planned = new Set([vertex?.id, ...(vertex?.nodes.map((n) => n.id) ?? [])]);
  const other = hosts
    .filter((f) => !f.resourceId || !planned.has(f.resourceId))
    .map((f) => ({
      id: f.id,
      name: f.name,
      observed: f.observed,
      fresh: fresh(f.observed),
    }));
  const awsPools = pools.filter((p) => p.provider === "aws");
  const account = awsPools.find((p) => p.source === "metered" && p.label === AWS_COST_LABEL);
  const estimates = backups.flatMap((b) =>
    pools.filter(
      (p) =>
        p.provider === "backblaze" &&
        p.estimated &&
        p.resourceId === b.id &&
        b.externalId === `${b.hostname}/mail` &&
        p.label === backupLabel(b.hostname),
    ),
  );
  return {
    period,
    vertex,
    other,
    aws,
    incompleteSourceCount:
      aws.filter((a) => !a.complete).length +
      other.filter((h) => !h.fresh).length +
      Number(!!vertex && (!vertex.fresh || vertex.nodes.some((n) => !n.fresh))),
    coverage: {
      contabo: vertex?.period === period ? vertex.cents : null,
      aws: awsPools.length ? awsPools.reduce((sum, p) => sum + p.cents, 0) : null,
      awsUpdated: account?.updated ?? null,
      awsDue: !account || isAwsCostRefreshDue(account.updated, now),
      b2: estimates.length ? estimates.reduce((sum, p) => sum + p.cents, 0) : null,
      estimated: estimates.length,
      backups: backups.length,
    },
  };
}
