import { parseEuroToCents } from "./format";

export interface ClusterDraft {
  clusterId: string;
  nodes: { resourceId: string; server: string; network: string }[];
  storage: string;
}

function amount(value: string) {
  return /^\d+(?:[,.]\d{1,2})?$/.test(value.trim()) ? parseEuroToCents(value) : null;
}

export function readPlan(draft: ClusterDraft, hosts: { id: string }[]) {
  const available = new Set(hosts.map((h) => h.id));
  const imageStorageCents = amount(draft.storage);
  if (!available.delete(draft.clusterId) || !draft.nodes.length || imageStorageCents === null)
    return null;
  let total = imageStorageCents;
  const nodes = [];
  for (const node of draft.nodes) {
    const serverCents = amount(node.server);
    const networkCents = amount(node.network);
    if (!available.delete(node.resourceId) || serverCents === null || networkCents === null)
      return null;
    total += serverCents + networkCents;
    nodes.push({ resourceId: node.resourceId, serverCents, networkCents });
  }
  if (total > 2147483647) return null;
  return { total, plan: { clusterId: draft.clusterId, nodes, imageStorageCents } };
}
