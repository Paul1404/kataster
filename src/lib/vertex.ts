export function vertexSearch(raw: Record<string, unknown>): { namespace?: string } {
  const { namespace } = raw;
  return typeof namespace === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(namespace)
    ? { namespace }
    : {};
}

export function groupNamespaces<T extends { namespace: string }>(workloads: T[]) {
  const groups = new Map<string, T[]>();
  for (const workload of workloads) {
    const group = groups.get(workload.namespace);
    if (group) group.push(workload);
    else groups.set(workload.namespace, [workload]);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b, "de"));
}
