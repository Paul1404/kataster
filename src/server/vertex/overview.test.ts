import { call } from "@orpc/server";
import { expect, it, vi } from "vitest";
import { writePlan } from "../costs/contabo";
import { periodOf } from "../costs/margin";
import { db, pool } from "../db";
import { resources } from "../db/schema/resources";
import { ingestHostSnapshot } from "../host-inventory/service";
import { vertexRouter } from "../orpc/routers/vertex.router";
import { projectVertex } from "./overview";

vi.mock("../auth", () => ({
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) =>
        headers.has("test-session") ? { user: {}, session: {} } : null,
    },
  },
}));
vi.mock("../checks/persist", () => ({ persistCheckResult: vi.fn() }));
vi.mock("../queue/schedule", () => ({ scheduleAsset: vi.fn() }));

const now = new Date("2030-03-10T12:00:00Z");
const plan = {
  clusterId: "cluster",
  nodes: [{ resourceId: "n", serverCents: 100, networkCents: 20 }],
  imageStorageCents: 7,
};
const latest = { plan, period: "2030-02" };
const inventory = {
  hosts: [
    {
      id: "cluster",
      name: "cluster.example.test",
      os: "Linux",
      seen: new Date(now.getTime() - 46 * 60000),
    },
  ],
  children: [],
  estimate: null,
  poolId: "pool",
};
function template(id: string, site: string, name: string) {
  return {
    id,
    type: "container",
    provider: "contabo",
    name,
    metadata: { site, image: "example", state: "running" },
  };
}

it("requires a session before querying inventory", async () => {
  await expect(
    call(vertexRouter.overview, undefined, { context: { headers: new Headers() } }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});
it("distinguishes no plan, missing inventory and stale empty reports", () => {
  expect(projectVertex(now, "2030-03", null, null)).toMatchObject({
    cluster: null,
    totalCents: null,
    nodes: [],
    workloads: [],
  });
  expect(projectVertex(now, "2030-03", latest, null).cluster?.freshness).toBe("missing");
  const overview = projectVertex(now, "2030-03", latest, inventory);
  expect(overview).toMatchObject({
    planPeriod: "2030-02",
    totalCents: 127,
    cluster: { freshness: "stale" },
    nodes: [{ freshness: "missing", name: null, serverCents: 100 }],
    workloads: [],
    stalwart: null,
    backups: [],
  });
  expect(overview.nodes[0]).not.toHaveProperty("containers");
});
it("keeps repeated sidecars distinct across namespaces, kinds and controllers", () => {
  const children = [
    template("a", "alpha", "Deployment/api/web"),
    template("b", "alpha", "Deployment/api/sidecar"),
    template("c", "beta", "Deployment/api/sidecar"),
    template("d", "alpha", "StatefulSet/api/sidecar"),
    template("e", "alpha", "Deployment/jobs/sidecar"),
    template("f", "kube-system", "DaemonSet/network/agent"),
    template("legacy", "alpha", "standalone"),
    template("bad", "", "Deployment/api/web"),
  ];
  const { workloads, unclassifiedCount } = projectVertex(now, "2030-03", latest, {
    ...inventory,
    children,
  });
  expect(workloads).toHaveLength(5);
  expect(new Set(workloads.map((w) => w.id)).size).toBe(5);
  expect(workloads.find((w) => w.namespace === "kube-system")?.context).toBe("platform");
  expect(workloads.find((w) => w.id === "cluster/alpha/Deployment/api")).toMatchObject({
    context: "application",
    containers: [
      { resourceId: "a", name: "web" },
      { resourceId: "b", name: "sidecar" },
    ],
  });
  expect(workloads.flatMap((w) => w.containers).filter((c) => c.name === "sidecar")).toHaveLength(
    4,
  );
  expect(unclassifiedCount).toBe(2);
});

it.skipIf(!process.env.KATASTER_VERTEX_TEST_SOCKET)(
  "scopes the overview to the planned cluster and links actual cost pools",
  async () => {
    const socket = process.env.KATASTER_VERTEX_TEST_SOCKET;
    expect(socket).toMatch(/^\/tmp\/katastervertex\.[a-zA-Z0-9]+$/);
    expect(process.env.DATABASE_URL).toBe(`postgresql:///kataster_vertex_test?host=${socket}`);
    try {
      expect(await db.select().from(resources)).toHaveLength(0);
      const overview = () =>
        call(vertexRouter.overview, undefined, {
          context: { headers: new Headers({ "test-session": "yes" }) },
        });
      const report = (host: string) =>
        ingestHostSnapshot(
          {
            hostname: `${host}.example.test`,
            observedAt: new Date().toISOString(),
            os: "Linux",
            containers: [
              { site: "alpha", name: "Deployment/api/web", image: "example", state: "unknown" },
            ],
            mailboxes: [{ address: `user@${host}.example.test`, name: "Example", usedBytes: 3 }],
            backup: { lastSuccessAt: null, snapshotId: null, accountCount: 1, packedBytes: 27 },
            backupMonthlyCents: 0,
          },
          "worker",
        );
      const cluster = await report("cluster");
      const node = await report("node");
      await report("unrelated");
      expect((await overview()).cluster).toBeNull();
      await db.transaction((tx) =>
        writePlan(tx, periodOf(new Date()), {
          ...plan,
          clusterId: cluster.hostId,
          nodes: [{ ...plan.nodes[0]!, resourceId: node.hostId }],
        }),
      );
      const result = await overview();
      expect(result).toMatchObject({
        cluster: { resourceId: cluster.hostId, freshness: "fresh", os: "Linux" },
        nodes: [{ resourceId: node.hostId }],
        poolId: expect.any(String),
        stalwart: { mailboxCount: 1, usedBytes: 3 },
        backups: [{ estimateCents: 0, poolId: expect.any(String), packedBytes: 27 }],
        workloads: [{ containers: [{ name: "web" }] }],
      });
    } finally {
      await pool.end();
    }
  },
);

it("recognizes platform templates and excludes unsupported or malformed kinds", () => {
  const children = [
    "external-dns",
    "example-ingress",
    "example-promotion",
    "garage",
    "longhorn-system",
    "mail-helpers",
  ].map((site, i) =>
    template(
      String(i),
      site,
      `${["deployments", "statefulsets", "daemonsets"][i % 3]}/example/main`,
    ),
  );
  children.push(
    template("job", "alpha", "jobs/example/main"),
    template("invalid", "alpha", "deployments/bad name/web"),
    template("extra", "alpha", "deployments/example/web/unexpected"),
  );
  const result = projectVertex(now, "2030-03", latest, { ...inventory, children });
  expect(result.workloads.map((w) => w.context)).toEqual(Array(6).fill("platform"));
  expect(result.unclassifiedCount).toBe(3);
});

it("keeps an unknown packed size and a different backup's estimate out of the report", () => {
  const result = projectVertex(now, "2030-03", latest, {
    ...inventory,
    children: [
      {
        id: "backup",
        type: "backup",
        name: "B2",
        provider: "backblaze",
        metadata: { packedBytes: 0, accountCount: 0 },
      },
    ],
    estimate: { resourceId: "other", amountCents: 30, id: "other-pool" },
  });
  expect(result.backups).toMatchObject([
    { packedBytes: null, accountCount: 0, estimateCents: null, poolId: null },
  ]);
});
