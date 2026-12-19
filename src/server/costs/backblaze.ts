import { and, desc, eq, lte, sql } from "drizzle-orm";
import type { db } from "../db";
import { providerCosts } from "../db/schema/costs";
import { resources } from "../db/schema/resources";
import { periodOf } from "./margin";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Also guard the conflict path when an inventory report races a manual edit.
export const isBackupEstimate = sql<boolean>`(${providerCosts.provider} = 'backblaze' and ${providerCosts.metadata} @> '{"estimated":true}'::jsonb)`;

export function backupLabel(hostname: string) {
  return `Backblaze B2 ${hostname} (Speicherschätzung)`;
}

// Only the matching backup may cover a report. A newer exporter price supersedes
// a recurring estimate, even when that price is zero.
export async function backupEstimate(client: Tx | typeof db, hostname: string, period: string) {
  const [row] = await client
    .select({ pool: providerCosts })
    .from(providerCosts)
    .innerJoin(resources, eq(resources.id, providerCosts.resourceId))
    .where(
      and(
        eq(providerCosts.provider, "backblaze"),
        eq(providerCosts.label, backupLabel(hostname)),
        lte(providerCosts.period, period),
        eq(resources.type, "backup"),
        eq(resources.provider, "backblaze"),
        eq(resources.status, "active"),
        eq(resources.externalId, `${hostname}/mail`),
      ),
    )
    .orderBy(desc(providerCosts.period))
    .limit(1);
  const pool = row?.pool;
  if (pool?.currency !== "EUR" || pool.metadata.estimated !== true) return null;
  return pool.period === period || pool.metadata.recurring === true ? pool : null;
}

export async function carryBackupEstimate(tx: Tx, hostname: string, period: string) {
  const pool = await backupEstimate(tx, hostname, period);
  if (!pool || pool.period === period) return pool;
  if (period !== periodOf(new Date())) return null;
  const { provider, label, amountCents, resourceId, metadata } = pool;
  const [saved] = await tx
    .insert(providerCosts)
    .values({ provider, label, period, amountCents, resourceId, metadata })
    .onConflictDoNothing()
    .returning();
  return saved ?? null;
}
