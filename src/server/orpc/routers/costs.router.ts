import { ORPCError } from "@orpc/server";
import { and, asc, eq, ne, not, sql } from "drizzle-orm";
import * as v from "valibot";
import { isCustomerResource } from "../../../lib/customer-scope";
import { loadMarginReport } from "../../billing/service";
import { refreshAllocationsInTx } from "../../costs/auto-allocate";
import { isBackupEstimate } from "../../costs/backblaze";
import {
  activeHosts,
  CLUSTER_LABEL,
  latestPlan,
  lockPeriod,
  SavePlan,
  writePlan,
} from "../../costs/contabo";
import { AWS_COST_LABEL, AWS_DNS_LABEL_PREFIX } from "../../costs/ingest";
import {
  effectiveAllocations,
  isPlatformPool,
  periodOf,
  resolveAllocationsCents,
} from "../../costs/margin";
import { db } from "../../db";
import { costAllocations, customerPricing, providerCosts } from "../../db/schema/costs";
import { resources } from "../../db/schema/resources";
import { authed } from "../base";

const Period = v.pipe(v.string(), v.regex(/^\d{4}-\d{2}$/, "Period must be YYYY-MM"));
const Provider = v.picklist([
  "aws",
  "hetzner",
  "railway",
  "mailcow",
  "other",
  "contabo",
  "stalwart",
  "backblaze",
]);

// The stored label is the upsert key of a synced pool and stays as it is; only
// the display is German. A resource-scoped pool (a Railway project, a Hetzner
// host, a DNS zone) shows its resource's name, never an opaque label.
export function poolDisplayLabel(label: string, resourceName: string | null): string {
  if (label === CLUSTER_LABEL) return "Contabo Cluster";
  if (label.endsWith("(Speicherschätzung)")) return label;
  if (label === AWS_COST_LABEL) return "AWS-Konto (übrige Dienste)";
  return resourceName ?? label;
}

export const costsRouter = {
  contabo: {
    get: authed.handler(async () => {
      const period = periodOf(new Date());
      return {
        period,
        hosts: await activeHosts(db),
        plan: (await latestPlan(db, period))?.plan ?? null,
      };
    }),
    save: authed.input(SavePlan).handler(async ({ input: { period, ...input } }) =>
      db.transaction(async (tx) => {
        await lockPeriod(tx, period);
        if (period !== periodOf(new Date()))
          throw new ORPCError("BAD_REQUEST", { message: "Bitte den aktuellen Monat neu laden." });
        const plan = await writePlan(tx, period, input);
        await refreshAllocationsInTx(tx, period);
        return { period, plan };
      }),
    ),
  },
  // --- Provider cost pools (the totals you pay each provider per month) ---
  pools: {
    list: authed
      .input(v.optional(v.object({ period: v.optional(Period) })))
      .handler(async ({ input }) => {
        const period = input?.period ?? periodOf(new Date());
        const rows = await db
          .select({
            id: providerCosts.id,
            provider: providerCosts.provider,
            period: providerCosts.period,
            label: providerCosts.label,
            source: providerCosts.source,
            estimated: isBackupEstimate,
            amountCents: providerCosts.amountCents,
            currency: providerCosts.currency,
            resourceId: providerCosts.resourceId,
            resourceName: resources.name,
          })
          .from(providerCosts)
          .leftJoin(resources, eq(resources.id, providerCosts.resourceId))
          .where(eq(providerCosts.period, period))
          .orderBy(asc(providerCosts.provider), asc(providerCosts.label));
        const stored = await db
          .select({ auto: costAllocations.auto, providerCostId: costAllocations.providerCostId })
          .from(costAllocations)
          .where(eq(costAllocations.period, period));
        const counts = new Map<string, number>();
        for (const { providerCostId: id } of effectiveAllocations(period, stored, rows)) {
          if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
        }
        const cluster = rows.some((p) => p.provider === "contabo" && p.label === CLUSTER_LABEL)
          ? (await latestPlan(db, period))?.plan
          : null;
        return rows.map(({ resourceName, ...r }) => ({
          ...r,
          allocationCount: counts.get(r.id) ?? 0,
          breakdown:
            cluster && r.provider === "contabo" && r.label === CLUSTER_LABEL
              ? {
                  vps: cluster.nodes.reduce((sum, n) => sum + n.serverCents, 0),
                  network: cluster.nodes.reduce((sum, n) => sum + n.networkCents, 0),
                  storage: cluster.imageStorageCents,
                }
              : null,
          displayLabel: poolDisplayLabel(r.label, resourceName),
          // Route 53 zone pools are shown as one expandable DNS group per period.
          group: r.label.startsWith(`${AWS_DNS_LABEL_PREFIX} `) ? ("dns" as const) : null,
          // Metered pools are written by a connector sync; deleting one by hand
          // only lasts until the next sync, so the UI offers delete for manual
          // pools only and the server refuses the rest.
          managed:
            r.estimated ||
            r.source === "metered" ||
            (r.provider === "contabo" && r.label === CLUSTER_LABEL),
        }));
      }),
    upsert: authed
      .input(
        v.object({
          provider: Provider,
          period: Period,
          label: v.pipe(v.string(), v.minLength(1)),
          source: v.optional(v.picklist(["metered", "fixed"])),
          amountCents: v.pipe(v.number(), v.integer(), v.minValue(0)),
          currency: v.optional(v.string()),
        }),
      )
      .handler(async ({ input }) => {
        if (input.provider === "contabo" && input.label === CLUSTER_LABEL)
          throw new ORPCError("BAD_REQUEST", {
            message: "Bitte den Clusterpreis über die monatlichen Kosten ändern.",
          });
        const [row] = await db
          .insert(providerCosts)
          .values({
            provider: input.provider,
            period: input.period,
            label: input.label,
            source: input.source ?? "fixed",
            amountCents: input.amountCents,
            currency: input.currency ?? "EUR",
          })
          .onConflictDoUpdate({
            target: [providerCosts.provider, providerCosts.period, providerCosts.label],
            setWhere: and(not(isBackupEstimate), eq(providerCosts.source, "fixed")),
            set: {
              amountCents: input.amountCents,
              source: input.source ?? "fixed",
              currency: input.currency ?? "EUR",
            },
          })
          .returning();
        if (!row)
          throw new ORPCError("BAD_REQUEST", {
            message: "Automatisch erfasste Kosten können nicht manuell überschrieben werden.",
          });
        return row;
      }),
    remove: authed.input(v.object({ id: v.string() })).handler(async ({ input }) => {
      const [pool] = await db
        .select({
          source: providerCosts.source,
          provider: providerCosts.provider,
          label: providerCosts.label,
        })
        .from(providerCosts)
        .where(eq(providerCosts.id, input.id));
      if (!pool) throw new ORPCError("NOT_FOUND", { message: "Kostenpool nicht gefunden" });
      if (pool.provider === "contabo" && pool.label === CLUSTER_LABEL)
        throw new ORPCError("BAD_REQUEST", {
          message: "Bitte den Clusterpreis über die monatlichen Kosten ändern.",
        });
      if (pool.source === "metered") {
        throw new ORPCError("BAD_REQUEST", {
          message: "Dieser Pool kommt aus einem Anbieter-Abgleich und lässt sich nicht löschen.",
        });
      }
      const [deleted] = await db
        .delete(providerCosts)
        .where(and(eq(providerCosts.id, input.id), not(isBackupEstimate)))
        .returning({ id: providerCosts.id });
      if (!deleted)
        throw new ORPCError("BAD_REQUEST", {
          message: "Die B2-Schätzung wird über das Inventar verwaltet.",
        });
      return { ok: true };
    }),
  },

  // --- Per-resource allocations (how each resource draws its cost) ---
  allocations: {
    list: authed.input(v.object({ period: v.optional(Period) })).handler(async ({ input }) => {
      const period = input.period ?? periodOf(new Date());
      const [stored, poolRows] = await Promise.all([
        db.select().from(costAllocations).where(eq(costAllocations.period, period)),
        db
          .select({
            id: providerCosts.id,
            provider: providerCosts.provider,
            label: providerCosts.label,
            amountCents: providerCosts.amountCents,
          })
          .from(providerCosts)
          .where(eq(providerCosts.period, period)),
      ]);
      // The euro amount each row actually draws, resolved exactly as the margin
      // rollup does, so the list adds up to the tiles above it.
      const rows = effectiveAllocations(period, stored, poolRows);
      const cents = resolveAllocationsCents(rows, poolRows);
      return rows.map((r, i) => ({ ...r, cents: cents[i]! }));
    }),
    upsert: authed
      .input(
        v.object({
          resourceId: v.string(),
          period: Period,
          mode: v.picklist(["fixed", "weighted"]),
          amountCents: v.optional(v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0)))),
          weight: v.optional(v.nullable(v.pipe(v.number(), v.minValue(0)))),
          providerCostId: v.optional(v.nullable(v.string())),
        }),
      )
      .handler(async ({ input }) => {
        return db.transaction(async (tx) => {
          await lockPeriod(tx, input.period);
          const [service] = await tx
            .select()
            .from(resources)
            .where(and(eq(resources.id, input.resourceId), eq(resources.status, "active")));
          if (!service || !isCustomerResource(service.type))
            throw new ORPCError("BAD_REQUEST", {
              message: "Bitte einen aktiven Dienst auswählen.",
            });
          const pools = await tx
            .select()
            .from(providerCosts)
            .where(eq(providerCosts.period, input.period));
          if (pools.some((p) => p.provider === "aws" && p.resourceId === service.id))
            throw new ORPCError("BAD_REQUEST", {
              message: "Dieser Dienst hat bereits direkte AWS-Kosten.",
            });
          if (input.mode === "weighted") {
            const pool = pools.find((p) => p.id === input.providerCostId);
            if (
              !pool ||
              !input.weight ||
              input.weight > 1 ||
              (pool.provider === "aws" && pool.resourceId)
            )
              throw new ORPCError("BAD_REQUEST", {
                message: "Bitte einen passenden Kostenpool und einen Anteil bis 100 % angeben.",
              });
            if (isPlatformPool(pool) && !service.ownerCustomerId)
              throw new ORPCError("BAD_REQUEST", {
                message: "Bitte zuerst einen Kunden zuordnen.",
              });
            const [reserved] = await tx
              .select({ used: sql<number>`coalesce(sum(${costAllocations.weight}),0)` })
              .from(costAllocations)
              .where(
                and(
                  eq(costAllocations.providerCostId, pool.id),
                  eq(costAllocations.auto, false),
                  eq(costAllocations.mode, "weighted"),
                  ne(costAllocations.resourceId, service.id),
                ),
              );
            if ((reserved?.used ?? 0) + input.weight > 1 + 1e-12)
              throw new ORPCError("BAD_REQUEST", {
                message: "Die Anteile ergeben zusammen mehr als 100 %.",
              });
          }
          const values = {
            mode: input.mode,
            amountCents: input.mode === "fixed" ? (input.amountCents ?? 0) : null,
            weight: input.mode === "weighted" ? input.weight : null,
            providerCostId: input.mode === "weighted" ? input.providerCostId : null,
            auto: false,
          };
          const [row] = await tx
            .insert(costAllocations)
            .values({ ...values, resourceId: input.resourceId, period: input.period })
            .onConflictDoUpdate({
              target: [costAllocations.resourceId, costAllocations.period],
              set: values,
            })
            .returning();
          await refreshAllocationsInTx(tx, input.period);
          return row!;
        });
      }),
    remove: authed.input(v.object({ id: v.string() })).handler(async ({ input }) =>
      db.transaction(async (tx) => {
        const [row] = await tx
          .select({ period: costAllocations.period })
          .from(costAllocations)
          .where(eq(costAllocations.id, input.id));
        if (row) {
          await lockPeriod(tx, row.period);
          await tx
            .delete(costAllocations)
            .where(and(eq(costAllocations.id, input.id), eq(costAllocations.auto, false)));
          await refreshAllocationsInTx(tx, row.period);
        }
        return { ok: true };
      }),
    ),
  },

  // --- What we charge each customer ---
  pricing: {
    upsert: authed
      .input(
        v.object({
          customerId: v.string(),
          period: Period,
          amountCents: v.pipe(v.number(), v.integer(), v.minValue(0)),
          note: v.optional(v.nullable(v.string())),
        }),
      )
      .handler(async ({ input }) => {
        const [row] = await db
          .insert(customerPricing)
          .values({
            customerId: input.customerId,
            period: input.period,
            amountCents: input.amountCents,
            note: input.note ?? null,
          })
          .onConflictDoUpdate({
            target: [customerPricing.customerId, customerPricing.period],
            set: { amountCents: input.amountCents, note: input.note ?? null },
          })
          .returning();
        return row!;
      }),
  },

  // --- The payoff: per-customer cost vs charge vs margin for a period ---
  // Shared with the MCP server and the billing page so every surface agrees.
  summary: authed
    .input(v.optional(v.object({ period: v.optional(Period) })))
    .handler(({ input }) => loadMarginReport(input?.period ?? periodOf(new Date()))),
};
