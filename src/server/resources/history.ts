import { ORPCError } from "@orpc/server";
import { eq, inArray } from "drizzle-orm";
import { isCustomerResource } from "../../lib/customer-scope";
import { db } from "../db";
import { customers } from "../db/schema/customers";
import { resourceHistory, resources } from "../db/schema/resources";

type Tx = Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];
type Executor = typeof db | Tx;

export interface HistoryEntry {
  resourceId: string;
  field: "owner" | "status" | "name" | "provider";
  oldValue: string | null;
  newValue: string | null;
}

/** Append audit rows. Values are human-readable (customer names, not ids). */
export async function recordResourceHistory(
  entries: HistoryEntry[],
  actor: string,
  executor: Executor = db,
): Promise<void> {
  const rows = entries.filter((e) => e.oldValue !== e.newValue);
  if (rows.length === 0) return;
  await executor.insert(resourceHistory).values(rows.map((e) => ({ ...e, actor })));
}

interface OwnerAssignment {
  resourceIds: string[];
  customerId: string | null;
  actor: string;
  onlyUnowned?: boolean;
}

export async function assignOwnerWithHistory(input: OwnerAssignment): Promise<number> {
  return (await assignOwnerReturningIds(input)).length;
}

// Lock before checking ownership so concurrent manual changes win over suggestions.
// Return the changed IDs so the worker reports only assignments it actually made.
export async function assignOwnerReturningIds(input: OwnerAssignment): Promise<string[]> {
  if (input.resourceIds.length === 0) return [];
  return db.transaction(async (tx) => {
    const ids = [...new Set(input.resourceIds)];
    const before = await tx
      .select({
        id: resources.id,
        type: resources.type,
        status: resources.status,
        ownerCustomerId: resources.ownerCustomerId,
        ownerName: customers.name,
      })
      .from(resources)
      .leftJoin(customers, eq(customers.id, resources.ownerCustomerId))
      .where(inArray(resources.id, ids))
      .orderBy(resources.id)
      .for("update", { of: resources });
    if (before.some((row) => !isCustomerResource(row.type))) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Technische Ressourcen können keinem Kunden zugeordnet werden.",
      });
    }
    const targets = before.filter(
      (r) =>
        (!input.onlyUnowned || (r.status === "active" && !r.ownerCustomerId)) &&
        r.ownerCustomerId !== input.customerId,
    );
    if (targets.length === 0) return [];

    let newName: string | null = null;
    if (input.customerId) {
      const [c] = await tx
        .select({ name: customers.name })
        .from(customers)
        .where(eq(customers.id, input.customerId))
        .limit(1);
      newName = c?.name ?? input.customerId;
    }
    await tx
      .update(resources)
      .set({ ownerCustomerId: input.customerId })
      .where(
        inArray(
          resources.id,
          targets.map((t) => t.id),
        ),
      );
    await recordResourceHistory(
      targets.map((t) => ({
        resourceId: t.id,
        field: "owner" as const,
        oldValue: t.ownerName ?? null,
        newValue: newName,
      })),
      input.actor,
      tx,
    );
    return targets.map((t) => t.id);
  });
}

/** Flip lifecycle status and record it. */
export async function setResourceStatus(
  input: {
    resourceIds: string[];
    status: "active" | "decommissioned";
    actor: string;
  },
  executor?: Executor,
): Promise<number> {
  if (input.resourceIds.length === 0) return 0;
  const run = async (tx: Executor) => {
    const before = await tx
      .select({ id: resources.id, status: resources.status })
      .from(resources)
      .where(inArray(resources.id, input.resourceIds));
    const targets = before.filter((r) => r.status !== input.status);
    if (targets.length === 0) return 0;
    await tx
      .update(resources)
      .set({ status: input.status })
      .where(
        inArray(
          resources.id,
          targets.map((t) => t.id),
        ),
      );
    await recordResourceHistory(
      targets.map((t) => ({
        resourceId: t.id,
        field: "status" as const,
        oldValue: t.status,
        newValue: input.status,
      })),
      input.actor,
      tx,
    );
    return targets.length;
  };
  return executor ? run(executor) : db.transaction(run);
}
