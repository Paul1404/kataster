import { type ClusterPlan, clusterTotal } from "../costs/contabo";
import { parseController } from "./controller";

type Host = {
  resourceId: string;
  name: string | null;
  os: string | null;
  observedAt: string | null;
  freshness: "fresh" | "stale" | "missing";
};
type Workload = {
  id: string;
  namespace: string;
  kind: string;
  controller: string;
  context: "platform" | "application";
  containers: { resourceId: string; name: string; image: string | null }[];
};
export type VertexOverview = {
  period: string;
  planPeriod: string | null;
  cluster: Host | null;
  nodes: (Host & ClusterPlan["nodes"][number])[];
  imageStorageCents: number | null;
  totalCents: number | null;
  poolId: string | null;
  workloads: Workload[];
  unclassifiedCount: number;
  stalwart: { mailboxCount: number; usedBytes: number } | null;
  backups: {
    resourceId: string;
    lastSuccessAt: string | null;
    packedBytes: number | null;
    accountCount: number | null;
    estimateCents: number | null;
    poolId: string | null;
  }[];
};

type Inventory = {
  hosts: { id: string; name: string; os: unknown; seen: Date }[];
  children: {
    id: string;
    type: string;
    provider: string;
    name: string;
    metadata: Record<string, unknown>;
  }[];
  estimate: { resourceId: string | null; amountCents: number; id: string } | null;
  poolId: string | null;
};
function nonempty(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Namespace classification is for display only. Ownership never follows from it.
const platformNamespaces = new Set([
  "longhorn-system",
  "garage",
  "cert-manager",
  "ingress-nginx",
  "velero",
  "metallb-system",
  "monitoring",
  "system-upgrade",
  "external-dns",
  "storage",
  "shared-storage",
  "longhorn",
  "local-path-storage",
]);
function isPlatform(namespace: string) {
  return (
    platformNamespaces.has(namespace) ||
    /^(kube|cattle|fleet|rancher)-/.test(namespace) ||
    /(^|-)(ingress|promotion|helpers|shared-storage|external-dns)$/.test(namespace)
  );
}

export function projectVertex(
  now: Date,
  period: string,
  latest: { period: string; plan: ClusterPlan } | null,
  inventory: Inventory | null,
): VertexOverview {
  const plan = latest?.plan;
  function host(resourceId: string): Host {
    const row = inventory?.hosts.find((h) => h.id === resourceId);
    return {
      resourceId,
      name: row?.name ?? null,
      os: nonempty(row?.os),
      observedAt: row?.seen.toISOString() ?? null,
      freshness: !row
        ? "missing"
        : now.getTime() - row.seen.getTime() > 45 * 60000
          ? "stale"
          : "fresh",
    };
  }
  const cluster = plan ? host(plan.clusterId) : null;
  const result: VertexOverview = {
    period,
    planPeriod: latest?.period ?? null,
    cluster,
    nodes: plan?.nodes.map((n) => ({ ...host(n.resourceId), ...n })) ?? [],
    imageStorageCents: plan?.imageStorageCents ?? null,
    totalCents: plan ? clusterTotal(plan) : null,
    poolId: inventory?.poolId ?? null,
    workloads: [],
    unclassifiedCount: 0,
    stalwart: null,
    backups: [],
  };
  if (!inventory || !cluster || cluster.freshness === "missing") return result;
  const groups = new Map<string, Workload>();
  const mail = { mailboxCount: 0, usedBytes: 0 };
  for (const row of inventory.children) {
    const { metadata } = row;
    if (row.type === "mailbox" && row.provider === "stalwart") {
      mail.mailboxCount++;
      mail.usedBytes += count(metadata.usedBytes) ?? 0;
      result.stalwart = mail;
    } else if (row.type === "backup" && row.provider === "backblaze") {
      const estimate = inventory.estimate?.resourceId === row.id ? inventory.estimate : null;
      result.backups.push({
        resourceId: row.id,
        lastSuccessAt: nonempty(metadata.lastSuccessAt),
        // The exporter uses zero when it has no storage measurement.
        packedBytes: count(metadata.packedBytes) || null,
        accountCount: count(metadata.accountCount),
        estimateCents: estimate?.amountCents ?? null,
        poolId: estimate?.id ?? null,
      });
    } else if (row.type === "container" && row.provider === "contabo") {
      const parsed = parseController(metadata.site, row.name);
      if (!parsed) {
        result.unclassifiedCount++;
        continue;
      }
      const { namespace, kind, controller, name } = parsed;
      const id = [cluster.resourceId, namespace, kind, controller].join("/");
      let group = groups.get(id);
      if (!group) {
        group = {
          id,
          namespace,
          kind,
          controller,
          context: isPlatform(namespace) ? "platform" : "application",
          containers: [],
        };
        groups.set(id, group);
      }
      group.containers.push({ resourceId: row.id, name, image: nonempty(metadata.image) });
    }
  }
  result.workloads = [...groups.values()].sort((a, b) => a.id.localeCompare(b.id));
  return result;
}
