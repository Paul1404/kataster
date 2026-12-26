import * as v from "valibot";
import type { ClusterPlan } from "../costs/contabo";
import { parseController } from "../vertex/controller";

const text = v.pipe(v.string(), v.minLength(1), v.maxLength(500));
const bytes = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER));
export const Hostname = v.pipe(
  v.string(),
  v.regex(/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?\.[a-z]{2,}$/),
);
export const HostSnapshotSchema = v.strictObject({
  hostname: Hostname,
  hostProvider: v.optional(v.picklist(["contabo", "hetzner"])),
  observedAt: v.pipe(v.string(), v.isoTimestamp()),
  os: text,
  mailboxes: v.pipe(
    v.array(
      v.strictObject({
        address: v.pipe(v.string(), v.email(), v.maxLength(254)),
        name: text,
        usedBytes: bytes,
      }),
    ),
    v.maxLength(500),
  ),
  containers: v.pipe(
    v.array(
      v.strictObject({
        name: text,
        site: text,
        domain: v.optional(Hostname),
        state: v.picklist(["running", "stopped", "paused", "unknown"]),
        image: text,
      }),
    ),
    v.maxLength(500),
  ),
  backup: v.nullable(
    v.strictObject({
      lastSuccessAt: v.nullable(v.pipe(v.string(), v.isoTimestamp())),
      snapshotId: v.nullable(v.pipe(v.string(), v.regex(/^[a-f0-9]{8,64}$/))),
      accountCount: bytes,
      packedBytes: bytes,
    }),
  ),
  hostMonthlyCents: v.optional(bytes),
  backupMonthlyCents: v.optional(bytes),
});
export type HostSnapshot = v.InferOutput<typeof HostSnapshotSchema>;

export function parseHostSnapshot(input: unknown, now = new Date()): HostSnapshot {
  const snapshot = v.parse(HostSnapshotSchema, input);
  const age = now.getTime() - Date.parse(snapshot.observedAt);
  if (age < -300_000 || age > 1_800_000)
    throw new Error("Hostinventar ist veraltet oder hat eine ungültige Uhrzeit");
  if (
    new Set(snapshot.mailboxes.map((m) => m.address)).size !== snapshot.mailboxes.length ||
    new Set(snapshot.containers.map((c) => `${c.site}/${c.name}`)).size !==
      snapshot.containers.length
  )
    throw new Error("Hostinventar enthält doppelte Objekte");
  return snapshot;
}

export function hostProvider(snapshot: HostSnapshot) {
  return snapshot.hostProvider === "hetzner"
    ? ({ id: "hetzner", label: "Hetzner" } as const)
    : ({ id: "contabo", label: "Contabo" } as const);
}

export function vertexHost(plan?: ClusterPlan, hostId?: string) {
  if (!plan || !hostId) return undefined;
  const { clusterId } = plan;
  if (hostId === clusterId) return { role: "cluster", clusterId } as const;
  if (plan.nodes.some((node) => node.resourceId === hostId))
    return { role: "node", clusterId } as const;
}

export function containerMetadata(
  hostname: string,
  container: HostSnapshot["containers"][number],
  host: ReturnType<typeof vertexHost>,
) {
  const identity = host?.role === "cluster" && parseController(container.site, container.name);
  return {
    ...container,
    source: "managed-host",
    hostname,
    ...(identity && { vertex: { role: "template", clusterId: host.clusterId, ...identity } }),
  };
}

export function summarizeHost(
  snapshot: HostSnapshot,
  now = new Date(),
  vertex?: ReturnType<typeof vertexHost>,
  backupCovered = false,
) {
  const stale = now.getTime() - Date.parse(snapshot.observedAt) > 2_700_000;
  const missingCosts =
    (!vertex && snapshot.hostMonthlyCents == null) ||
    (snapshot.backup != null && !backupCovered && snapshot.backupMonthlyCents == null);
  return {
    status: stale ? ("unknown" as const) : missingCosts ? ("degraded" as const) : ("up" as const),
    latencyMs: null,
    message: stale
      ? "Hostinventar seit über 45 Minuten nicht aktualisiert"
      : `${snapshot.mailboxes.length} Stalwart-Postfächer, ${snapshot.containers.length} Container${missingCosts ? ". Hosting- oder Backupkosten noch unvollständig" : ""}`,
    raw: {
      vertex,
      hostname: snapshot.hostname,
      os: snapshot.os,
      observedAt: snapshot.observedAt,
      mailboxes: {
        count: snapshot.mailboxes.length,
        quotaUsedBytes: snapshot.mailboxes.reduce((sum, m) => sum + m.usedBytes, 0),
      },
      domains: { count: new Set(snapshot.mailboxes.map((m) => m.address.split("@")[1])).size },
      containers: {
        count: snapshot.containers.length,
        running: snapshot.containers.filter((c) => c.state === "running").length,
      },
      backup: snapshot.backup,
      missingCosts,
    },
  };
}
