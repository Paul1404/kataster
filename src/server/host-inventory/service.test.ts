import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { managedHostConnector } from "../connectors/managed-host/managed-host.connector";
import { writePlan } from "../costs/contabo";
import { periodOf } from "../costs/margin";
import { db, pool } from "../db";
import { providerCosts } from "../db/schema/costs";
import { customers } from "../db/schema/customers";
import { resourceHistory, resources } from "../db/schema/resources";
import { pruneStaleCIs } from "../resources/ci";
import { assignOwnerWithHistory, setResourceStatus } from "../resources/history";
import { ingestHostSnapshot, retireInfrastructure } from "./service";

vi.mock("../checks/persist", () => ({ persistCheckResult: vi.fn() }));
vi.mock("../queue/schedule", () => ({ scheduleAsset: vi.fn() }));

it.skipIf(!process.env.KATASTER_VERTEX_SOCKET)(
  "classifies reports and retires only managed backups of retired hosts",
  async () => {
    const socket = process.env.KATASTER_VERTEX_SOCKET;
    expect(socket).toMatch(/^\/tmp\/katastervertex\.[a-zA-Z0-9]+$/);
    expect(process.env.DATABASE_URL).toBe(`postgresql:///kataster_vertex_test?host=${socket}`);
    expect(await db.select().from(resources)).toHaveLength(0);
    let time = Date.now();
    const report = (host: string, full = false) =>
      ingestHostSnapshot(
        {
          hostname: `${host}.example.test`,
          observedAt: new Date(++time).toISOString(),
          os: "Linux",
          mailboxes: [],
          containers: full
            ? [
                {
                  name: "deployments/web/app",
                  site: "shop",
                  state: "running",
                  image: "test",
                  domain: "example.test",
                },
              ]
            : [],
          backup: full
            ? { lastSuccessAt: null, snapshotId: null, accountCount: 0, packedBytes: 0 }
            : null,
        },
        "worker",
      );
    try {
      await db.insert(customers).values({ id: "owner", name: "Example" });
      // These rows predate the rule that prevents assigning infrastructure.
      const hostname = "cluster.example.test";
      await db.insert(resources).values({
        type: "host",
        provider: "other",
        name: hostname,
        externalId: hostname,
        ownerCustomerId: "owner",
      });
      const { hostId: clusterId } = await report("cluster");
      const { hostId: node } = await report("node");
      await db.insert(resources).values([
        {
          type: "backup",
          provider: "backblaze",
          name: "Backup",
          externalId: `${hostname}/mail`,
          parentResourceId: clusterId,
          ownerCustomerId: "owner",
        },
        {
          type: "container",
          provider: "contabo",
          name: "app",
          externalId: `${hostname}/shop/deployments/web/app`,
          parentResourceId: clusterId,
          ownerCustomerId: "owner",
        },
      ]);
      await db.transaction((tx) =>
        writePlan(tx, periodOf(new Date()), {
          clusterId,
          nodes: [{ resourceId: node, serverCents: 100, networkCents: 0 }],
          imageStorageCents: 0,
        }),
      );
      await report("node");
      expect((await report("cluster", true)).costsComplete).toBe(false);
      expect(
        await managedHostConnector.check(
          "node.example.test",
          {},
          {},
          {
            now: new Date(),
            signal: new AbortController().signal,
          },
        ),
      ).toMatchObject({
        raw: { vertex: { role: "node", clusterId }, backup: null, missingCosts: false },
      });
      const rows = await db.select().from(resources);
      expect(rows.find((r) => r.id === clusterId)?.metadata.vertex).toEqual({
        role: "cluster",
        clusterId,
      });
      expect(rows.find((r) => r.id === node)?.metadata.vertex).toEqual({ role: "node", clusterId });
      const template = rows.find((r) => r.type === "container")!;
      expect(template.ownerCustomerId).toBe("owner");
      expect(template.metadata).toMatchObject({
        site: "shop",
        name: "deployments/web/app",
        hostname: "cluster.example.test",
        vertex: {
          role: "template",
          clusterId,
          namespace: "shop",
          kind: "deployments",
          controller: "web",
          name: "app",
        },
      });
      const backup = rows.find((r) => r.type === "backup")!;
      expect(backup.ownerCustomerId).toBe("owner");
      await expect(
        assignOwnerWithHistory({
          resourceIds: [backup.id, template.id],
          customerId: null,
          actor: "worker",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await report("cluster", true);
      const legacy = await report("legacy", true);
      const fresh = await db
        .select()
        .from(resources)
        .where(eq(resources.parentResourceId, legacy.hostId));
      expect(fresh).toHaveLength(2);
      expect(fresh.every((r) => r.ownerCustomerId === null)).toBe(true);
      await setResourceStatus({
        resourceIds: [legacy.hostId],
        status: "decommissioned",
        actor: "worker",
      });
      const sweep = () => pruneStaleCIs(new Date(0));
      await sweep();
      await sweep();
      const backups = () => db.select().from(resources).where(eq(resources.type, "backup"));
      const after = await backups();
      expect(after.find((b) => b.parentResourceId === legacy.hostId)?.status).toBe(
        "decommissioned",
      );
      expect(after.find((b) => b.id === backup.id)).toMatchObject({
        ownerCustomerId: "owner",
        status: "active",
      });
      await retireInfrastructure([clusterId], [], "mcp", "test");
      expect((await backups()).find((b) => b.id === backup.id)?.status).toBe("decommissioned");
      await report("cluster", true);
      expect((await backups()).find((b) => b.id === backup.id)).toMatchObject({
        status: "active",
        ownerCustomerId: "owner",
      });
      expect(
        (await db.select().from(resources).where(eq(resources.id, template.id)))[0]
          ?.ownerCustomerId,
      ).toBe("owner");
      expect(
        (await db.select().from(resourceHistory).where(eq(resourceHistory.field, "status"))).filter(
          (h) => h.resourceId === backup.id,
        ),
      ).toHaveLength(2);
      expect(await db.select().from(providerCosts)).toHaveLength(1);
    } finally {
      await pool.end();
    }
  },
);
