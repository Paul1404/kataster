import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { loadMarginReport } from "../billing/service";
import { db, pool } from "../db";
import { costAllocations, providerCosts } from "../db/schema/costs";
import { customers } from "../db/schema/customers";
import { resourceHistory, resources } from "../db/schema/resources";
import { ingestHostSnapshot } from "../host-inventory/service";
import { costsRouter } from "../orpc/routers/costs.router";
import { customersRouter } from "../orpc/routers/customers.router";
import { resourcesRouter } from "../orpc/routers/resources.router";
import { pruneStaleCIs } from "../resources/ci";
import { assignOwnerWithHistory } from "../resources/history";
import { refreshAutoAllocations } from "./auto-allocate";
import { backupLabel } from "./backblaze";
import { clusterTotal, writePlan } from "./contabo";

vi.mock("../auth", () => ({
  auth: { api: { getSession: async () => ({ user: {}, session: {} }) } },
}));
vi.mock("../checks/persist", () => ({ persistCheckResult: vi.fn() }));
vi.mock("../queue/schedule", () => ({ scheduleAsset: vi.fn() }));

const plan = {
  clusterId: "c",
  nodes: [
    { resourceId: "a", serverCents: 501, networkCents: 50 },
    { resourceId: "b", serverCents: 400, networkCents: 50 },
  ],
  imageStorageCents: 102,
};
it("counts shared storage once and rejects duplicate or invalid line items before writing", async () => {
  expect(clusterTotal(plan)).toBe(1103);
  for (const change of [
    { clusterId: "a" },
    { nodes: [...plan.nodes, ...plan.nodes] },
    { imageStorageCents: -1 },
    { imageStorageCents: 2147483647 },
  ]) {
    await expect(writePlan({} as never, "2030-01", { ...plan, ...change })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  }
});

// Only run against a freshly migrated disposable database on a local socket.
it.skipIf(!process.env.KATASTER_TEST_SOCKET)(
  "reconciles host reports, manual shares and rollover",
  async () => {
    const socket = process.env.KATASTER_TEST_SOCKET;
    expect(socket).toMatch(/^\/tmp\/katastercost\.[a-zA-Z0-9]+$/);
    expect(process.env.DATABASE_URL).toBe(`postgresql:///kataster_cost_test?host=${socket}`);
    expect(await db.select().from(resources)).toHaveLength(0);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2030-01-15T12:00:00Z"));
      const report = (host: string, price?: number) =>
        ingestHostSnapshot(
          {
            hostname: `${host}.example.test`,
            observedAt: new Date().toISOString(),
            os: "Linux",
            mailboxes:
              host === "cluster"
                ? [{ address: "service@example.test", name: "Service", usedBytes: 100 }]
                : [],
            backup: null,
            hostMonthlyCents: price,
            containers:
              host === "cluster"
                ? ["x", "y", "z"].map((name) => ({
                    name,
                    site: "example",
                    image: "test",
                    state: "running",
                  }))
                : [],
          },
          "worker",
        );
      const cluster = await report("cluster", 500);
      const a = await report("one", 800);
      const b = await report("two");
      const context = { headers: new Headers() };
      const { get, save } = costsRouter.contabo;
      const { period, hosts } = await call(get, undefined, { context });
      expect(hosts).toHaveLength(3);
      const input = {
        period,
        clusterId: cluster.hostId,
        nodes: plan.nodes.map((n, i) => ({ ...n, resourceId: i ? a.hostId : b.hostId })),
        imageStorageCents: plan.imageStorageCents,
      };
      await call(save, input, { context });
      const [first] = await db.select().from(providerCosts);
      const [workload] = await db.select().from(resources).where(eq(resources.type, "mailbox"));
      expect(await db.select().from(costAllocations)).toHaveLength(0);
      expect(await loadMarginReport(period)).toMatchObject({
        totalCostCents: 1103,
        unallocatedCostCents: 1103,
      });
      await db.insert(customers).values({ id: "owner", name: "Example" });
      await assignOwnerWithHistory({
        resourceIds: [workload!.id],
        customerId: "owner",
        actor: "worker",
      });
      const share = {
        period,
        resourceId: workload!.id,
        mode: "weighted" as const,
        weight: 0.25,
        providerCostId: first!.id,
      };
      await db.insert(costAllocations).values({ ...share, auto: true, weight: 1 });
      expect(await loadMarginReport(period)).toMatchObject({
        unallocatedCostCents: 1103,
        rows: [],
      });
      expect(await call(costsRouter.allocations.list, { period }, { context })).toEqual([]);
      expect(await call(costsRouter.pools.list, { period }, { context })).toMatchObject([
        { allocationCount: 0, breakdown: { vps: 901, network: 100, storage: 102 } },
      ]);
      const customerCost = async () =>
        (await call(customersRouter.get, { id: "owner" }, { context })).costCents;
      const inventoryCost = async () =>
        (await call(resourcesRouter.explore, undefined, { context })).rows.find(
          (r) => r.id === workload!.id,
        )?.costCents;
      expect(await customerCost()).toBe(0);
      expect(await inventoryCost()).toBe(0);
      await call(costsRouter.allocations.upsert, share, { context });
      expect(await customerCost()).toBe(276);
      expect(await inventoryCost()).toBe(276);
      await db.insert(resources).values({
        id: "second",
        provider: "stalwart",
        type: "mailbox",
        name: "Second",
        externalId: "two@example.test",
      });
      await assignOwnerWithHistory({
        resourceIds: ["second"],
        customerId: "owner",
        actor: "worker",
      });
      await expect(
        call(
          costsRouter.allocations.upsert,
          { ...share, resourceId: "second", weight: 0.76 },
          { context },
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        call(costsRouter.allocations.upsert, { ...share, resourceId: cluster.hostId }, { context }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        call(costsRouter.allocations.upsert, { ...share, period: "2030-02" }, { context }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      vi.setSystemTime(new Date("2030-01-15T12:01:00Z"));
      await call(save, input, { context });
      expect((await report("one", 999)).costsComplete).toBe(true);
      expect((await report("cluster")).costsComplete).toBe(true);
      expect(await db.select().from(providerCosts)).toMatchObject([
        { id: first!.id, amountCents: 1103 },
      ]);
      expect(await loadMarginReport(period)).toMatchObject({
        totalCostCents: 1103,
        unallocatedCostCents: 827,
        totalChargeCents: 0,
        rows: [{ costCents: 276 }],
      });
      expect(await db.select().from(resourceHistory)).toHaveLength(2);
      vi.setSystemTime(new Date("2030-02-01T00:01:00Z"));
      await Promise.all([refreshAutoAllocations("2030-02"), report("two", 999)]);
      expect(await loadMarginReport("2030-02")).toMatchObject({ totalCostCents: 1103 });
      await call(save, { ...input, period: "2030-02", imageStorageCents: 99 }, { context });
      expect(await loadMarginReport("2030-02")).toMatchObject({ totalCostCents: 1100 });
      expect(await loadMarginReport(period)).toMatchObject({ totalCostCents: 1103 });
      await expect(call(save, input, { context })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      // Losing inventory does not cancel a contract or rewrite earlier months.
      vi.setSystemTime(new Date("2030-03-01T00:01:00Z"));
      await db.insert(providerCosts).values({
        provider: "other",
        period: "2029-12",
        label: "Prior host",
        source: "metered",
        amountCents: 20,
        resourceId: a.hostId,
      });
      await pruneStaleCIs(new Date("2030-02-20T00:00:00Z"));
      await refreshAutoAllocations("2030-03");
      expect(await loadMarginReport("2030-03")).toMatchObject({
        totalCostCents: 1100,
        unallocatedCostCents: 1100,
        rows: [],
      });
      expect(await db.select().from(providerCosts)).toHaveLength(4);
      expect(
        await db.select().from(costAllocations).where(eq(costAllocations.period, period)),
      ).toHaveLength(1);

      const hostname = "backup.example.test";
      const backupReport = (backupMonthlyCents?: number) =>
        ingestHostSnapshot(
          {
            hostname,
            observedAt: new Date().toISOString(),
            os: "Linux",
            mailboxes: [],
            containers: [],
            hostMonthlyCents: 0,
            backupMonthlyCents,
            backup: { lastSuccessAt: null, snapshotId: null, accountCount: 0, packedBytes: 0 },
          },
          "worker",
        );
      expect((await backupReport()).costsComplete).toBe(false);
      const [backup] = await db.select().from(resources).where(eq(resources.type, "backup"));
      await db.insert(providerCosts).values({
        provider: "backblaze",
        label: backupLabel(hostname),
        period: "2030-03",
        amountCents: 203,
        resourceId: backup!.id,
        metadata: { estimated: true, recurring: true },
      });
      vi.setSystemTime(new Date("2030-04-01T00:01:00Z"));
      expect((await backupReport()).costsComplete).toBe(true);
      vi.setSystemTime(new Date("2030-04-01T00:02:00Z"));
      expect((await backupReport()).costsComplete).toBe(true);
      expect(await loadMarginReport("2030-04")).toMatchObject({
        totalCostCents: 1303,
        unallocatedCostCents: 1303,
        totalChargeCents: 0,
      });
      const estimate = (
        await call(costsRouter.pools.list, { period: "2030-04" }, { context })
      ).find((p) => p.provider === "backblaze")!;
      expect(estimate).toMatchObject({ managed: true, estimated: true, amountCents: 203 });
      await expect(
        call(costsRouter.pools.remove, { id: estimate.id }, { context }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        call(
          costsRouter.pools.upsert,
          { provider: "backblaze", period: "2030-04", label: estimate.label, amountCents: 0 },
          { context },
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const backupPools = () =>
        db
          .select()
          .from(providerCosts)
          .where(eq(providerCosts.provider, "backblaze"))
          .orderBy(providerCosts.period);
      expect(await backupPools()).toMatchObject([
        { amountCents: 203 },
        { period: "2030-04", amountCents: 203 },
      ]);
      vi.setSystemTime(new Date("2030-04-01T00:03:00Z"));
      expect((await backupReport(0)).costsComplete).toBe(true);
      vi.setSystemTime(new Date("2030-05-01T00:01:00Z"));
      expect((await backupReport()).costsComplete).toBe(false);
      expect(await backupPools()).toMatchObject([{ amountCents: 203 }, { amountCents: 0 }]);
    } finally {
      vi.useRealTimers();
      await pool.end();
    }
  },
);
