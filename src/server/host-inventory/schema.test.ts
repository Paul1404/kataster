import { describe, expect, it } from "vitest";
import {
  containerMetadata,
  hostProvider,
  parseHostSnapshot,
  summarizeHost,
  vertexHost,
} from "./schema";

const now = new Date("2026-10-25T12:00:00Z");
const snapshot = {
  hostname: "host.example.test",
  observedAt: now.toISOString(),
  os: "Rocky Linux 10",
  mailboxes: [{ address: "user@example.test", name: "User", usedBytes: 100 }],
  containers: [
    {
      name: "site-db",
      site: "site",
      domain: "example.test",
      state: "running",
      image: "sha256:example",
    },
  ],
  backup: {
    lastSuccessAt: now.toISOString(),
    snapshotId: "12345678",
    accountCount: 1,
    packedBytes: 123,
  },
};
describe("authoritative host inventory", () => {
  it("preserves existing exporters and identifies Hetzner without guessing costs", () => {
    expect(hostProvider(parseHostSnapshot(snapshot, now)).id).toBe("contabo");
    const edge = parseHostSnapshot({ ...snapshot, hostProvider: "hetzner" }, now);
    expect(hostProvider(edge)).toEqual({ id: "hetzner", label: "Hetzner" });
    expect(summarizeHost(edge, now).raw.missingCosts).toBe(true);
    expect(() => parseHostSnapshot({ ...snapshot, hostProvider: "invalid" }, now)).toThrow();
  });
  it("represents a physical node without inventing a backup", () => {
    const physical = parseHostSnapshot(
      { ...snapshot, mailboxes: [], containers: [], backup: null },
      now,
    );
    expect(physical.backup).toBeNull();
    expect(summarizeHost(physical, now).raw.backup).toBeNull();
  });
  it("rejects stale, future, duplicate and secret-bearing snapshots before reconciliation", () => {
    for (const change of [
      { observedAt: "2026-10-24T12:00:00Z" },
      { observedAt: "2026-10-26T12:00:00Z" },
      { mailboxes: [...snapshot.mailboxes, ...snapshot.mailboxes] },
      { token: "never store credentials in inventory" },
    ])
      expect(() => parseHostSnapshot({ ...snapshot, ...change }, now)).toThrow();
  });
  it("does not report unknown costs as a complete healthy source", () => {
    expect(summarizeHost(parseHostSnapshot(snapshot, now), now)).toMatchObject({
      status: "degraded",
      raw: { missingCosts: true },
    });
    expect(
      summarizeHost(
        parseHostSnapshot({ ...snapshot, hostMonthlyCents: 1000, backupMonthlyCents: 100 }, now),
        now,
      ).status,
    ).toBe("up");
  });
  it("marks stale cached data unknown instead of pretending the host was freshly observed", () => {
    expect(
      summarizeHost(parseHostSnapshot(snapshot, now), new Date("2026-10-25T13:00:00Z")).status,
    ).toBe("unknown");
  });
});

it("only classifies valid templates on the planned logical cluster", () => {
  const plan = {
    clusterId: "cluster",
    nodes: [{ resourceId: "node", serverCents: 0, networkCents: 0 }],
    imageStorageCents: 0,
  };
  const cluster = vertexHost(plan, "cluster");
  const container = parseHostSnapshot(snapshot, now).containers[0]!;
  for (const kind of ["deployments", "statefulsets", "daemonsets"]) {
    const c = { ...container, name: `${kind}/example/app` };
    expect(containerMetadata(snapshot.hostname, c, cluster).vertex).toEqual({
      role: "template",
      clusterId: "cluster",
      namespace: "site",
      kind,
      controller: "example",
      name: "app",
    });
    for (const host of [vertexHost(plan, "node"), vertexHost(plan, "other"), vertexHost()]) {
      expect(containerMetadata(snapshot.hostname, c, host)).not.toHaveProperty("vertex");
    }
  }
  expect(containerMetadata(snapshot.hostname, container, cluster)).not.toHaveProperty("vertex");
  expect(() => parseHostSnapshot({ ...snapshot, vertex: cluster }, now)).toThrow();
});
