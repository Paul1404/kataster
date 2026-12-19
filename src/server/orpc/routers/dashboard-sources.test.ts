import { expect, it } from "vitest";
import { projectSourceCoverage } from "./dashboard-sources";

const now = new Date("2026-04-04T12:00Z");
const period = "2026-04";
const feed = (id: string) => ({
  id,
  resourceId: id,
  host: id,
  name: id,
  connector: "managed-host",
  status: "degraded" as const,
  checked: now,
  observed: now,
});
const latest = {
  period,
  plan: {
    clusterId: "cluster",
    nodes: ["one", "two"].map((resourceId) => ({ resourceId, serverCents: 100, networkCents: 20 })),
    imageStorageCents: 12,
  },
};
const rows = {
  latest,
  feeds: [feed("one"), feed("cluster"), feed("other"), feed("two")],
  pools: [],
  backups: [],
};

it("groups only plan members, independent of financial warnings", () => {
  const result = projectSourceCoverage(period, rows, now);
  expect(result.vertex?.nodes.map((n) => n.id)).toEqual(["one", "two"]);
  expect(result.other.map((n) => n.id)).toEqual(["other"]);
  expect(result.incompleteSourceCount).toBe(0);
  expect(result.coverage.contabo).toBe(252);
});
it("counts a missing cluster and stale nodes once, without charging an earlier plan", () => {
  const result = projectSourceCoverage(
    "2026-05",
    { ...rows, feeds: [{ ...feed("one"), observed: new Date(now.getTime() - 46 * 60000) }] },
    now,
  );
  expect(result.incompleteSourceCount).toBe(1);
  expect(result.vertex?.nodes.map((n) => n.fresh)).toEqual([false, false]);
  expect(result.coverage.contabo).toBeNull();
});
it("separates a metered zero from missing or mismatched storage estimates", () => {
  const pool = {
    provider: "backblaze" as const,
    source: "fixed" as const,
    resourceId: "backup",
    label: "Backblaze B2 cluster (Speicherschätzung)",
    estimated: true,
    updated: now,
    cents: 100,
  };
  const backups = [{ id: "backup", hostname: "cluster", externalId: "cluster/mail" }];
  const result = projectSourceCoverage(
    period,
    {
      ...rows,
      backups,
      pools: [
        { ...pool, resourceId: "old" },
        { ...pool, estimated: false },
        { ...pool, source: "metered", provider: "aws", label: "AWS account (auto)", cents: 0 },
      ],
    },
    now,
  );
  expect(result.coverage).toMatchObject({
    aws: 0,
    awsDue: false,
    b2: null,
    estimated: 0,
    backups: 1,
  });
  expect(
    projectSourceCoverage(period, { ...rows, backups, pools: [pool] }, now).coverage,
  ).toMatchObject({ aws: null, b2: 100, estimated: 1 });
});
