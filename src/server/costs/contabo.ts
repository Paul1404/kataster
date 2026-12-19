import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, inArray, lte, sql } from "drizzle-orm";
import * as v from "valibot";
import type { db } from "../db";
import { costAllocations, providerCosts } from "../db/schema/costs";
import { resourceSources } from "../db/schema/resource-sources";
import { resources } from "../db/schema/resources";
import { periodOf } from "./margin";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const CLUSTER_LABEL = "Contabo Cluster (monatlich)";
const cents = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(2147483647));
const id = v.pipe(v.string(), v.minLength(1));
const fields = {
  clusterId: id,
  nodes: v.pipe(
    v.array(v.strictObject({ resourceId: id, serverCents: cents, networkCents: cents })),
    v.minLength(1),
    v.maxLength(500),
  ),
  imageStorageCents: cents,
};
const RawPlan = v.strictObject(fields);
export type ClusterPlan = v.InferOutput<typeof RawPlan>;
export function members(plan: ClusterPlan) {
  return [plan.clusterId, ...plan.nodes.map((n) => n.resourceId)];
}
export function clusterTotal(plan: ClusterPlan) {
  return plan.nodes.reduce(
    (sum, n) => sum + n.serverCents + n.networkCents,
    plan.imageStorageCents,
  );
}
const Plan = v.pipe(
  RawPlan,
  v.check(
    (p) => new Set(members(p)).size === p.nodes.length + 1,
    "Jeder Host darf nur einmal vorkommen.",
  ),
  v.check((p) => clusterTotal(p) <= 2147483647, "Der Gesamtbetrag ist zu hoch."),
);
export const SavePlan = v.strictObject({ period: v.string(), ...fields });

export async function activeHosts(client: Tx | typeof db) {
  return client
    .select({ id: resources.id, name: resources.name })
    .from(resources)
    .innerJoin(resourceSources, eq(resourceSources.resourceId, resources.id))
    .where(
      and(
        eq(resources.type, "host"),
        eq(resources.status, "active"),
        eq(resourceSources.source, "managed-host"),
      ),
    )
    .orderBy(asc(resources.name));
}

// Each month freezes its own breakdown. The latest snapshot also supplies the
// next month's defaults even if no exporter carries a price.
export async function latestPlan(client: Tx | typeof db, period: string) {
  const [row] = await client
    .select({ period: providerCosts.period, metadata: providerCosts.metadata })
    .from(providerCosts)
    .where(
      and(
        eq(providerCosts.provider, "contabo"),
        eq(providerCosts.label, CLUSTER_LABEL),
        lte(providerCosts.period, period),
      ),
    )
    .orderBy(desc(providerCosts.period))
    .limit(1);
  if (!row) return null;
  if (row.metadata.source !== "cluster-plan")
    throw new ORPCError("CONFLICT", { message: "Der Name des Clusterpools ist bereits vergeben." });
  return { period: row.period, plan: v.parse(Plan, row.metadata.plan) };
}

export async function lockPeriod(tx: Tx, period: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${period}))`);
}

export async function writePlan(tx: Tx, period: string, input: ClusterPlan, rollover = false) {
  const parsed = v.safeParse(Plan, input);
  if (!parsed.success) throw new ORPCError("BAD_REQUEST", { message: parsed.issues[0].message });
  const plan = parsed.output;
  const ids = members(plan);
  if (!rollover) {
    const hosts = new Set((await activeHosts(tx)).map((h) => h.id));
    if (ids.some((id) => !hosts.has(id)))
      throw new ORPCError("BAD_REQUEST", {
        message: "Bitte nur aktive, verwaltete Hosts auswählen.",
      });
    await latestPlan(tx, period);
  }
  const legacy = await tx
    .select()
    .from(providerCosts)
    .where(
      and(
        eq(providerCosts.provider, "contabo"),
        eq(providerCosts.period, period),
        inArray(providerCosts.resourceId, ids),
      ),
    )
    .for("update");
  const replaced = legacy.filter((p) => p.label !== CLUSTER_LABEL);
  if (replaced.length) {
    const oldIds = replaced.map((p) => p.id);
    // Deleting a linked pool cascades to its allocations. Require an explicit
    // decision for manual shares instead of changing their monetary basis.
    const manual = await tx
      .select({ id: costAllocations.id })
      .from(costAllocations)
      .where(and(inArray(costAllocations.providerCostId, oldIds), eq(costAllocations.auto, false)))
      .limit(1);
    if (manual.length || replaced.some((p) => p.metadata.source !== "host-configuration"))
      throw new ORPCError("CONFLICT", {
        message: "Bitte zuerst die manuellen Kosten und Zuweisungen der Hosts prüfen.",
      });
    await tx.delete(providerCosts).where(inArray(providerCosts.id, oldIds));
  }
  const values = {
    amountCents: clusterTotal(plan),
    resourceId: plan.clusterId,
    metadata: { source: "cluster-plan", plan },
  };
  await tx
    .insert(providerCosts)
    .values({ provider: "contabo", period, label: CLUSTER_LABEL, ...values })
    .onConflictDoUpdate({
      target: [providerCosts.provider, providerCosts.period, providerCosts.label],
      set: values,
    });
  return plan;
}

export async function carryPlan(tx: Tx, period: string) {
  const latest = await latestPlan(tx, period);
  if (latest && latest.period !== period && period === periodOf(new Date()))
    await writePlan(tx, period, latest.plan, true);
  return latest?.plan;
}
