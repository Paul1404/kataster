import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { backupEstimate } from "../../costs/backblaze";
import { CLUSTER_LABEL, latestPlan, members } from "../../costs/contabo";
import { periodOf } from "../../costs/margin";
import { db } from "../../db";
import { providerCosts } from "../../db/schema/costs";
import { resourceSources } from "../../db/schema/resource-sources";
import { resources } from "../../db/schema/resources";
import { projectVertex } from "../../vertex/overview";
import { authed } from "../base";

export const vertexRouter = {
  overview: authed.handler(async () => {
    const now = new Date();
    const period = periodOf(now);
    return db.transaction(
      async (tx) => {
        const latest = await latestPlan(tx, period);
        if (!latest) return projectVertex(now, period, null, null);
        const { clusterId } = latest.plan;
        const hosts = await tx
          .select({
            id: resources.id,
            name: resources.name,
            hostname: resources.externalId,
            os: sql<string | null>`${resourceSources.data}->>'os'`,
            seen: resourceSources.lastSeenAt,
          })
          .from(resources)
          .innerJoin(resourceSources, eq(resources.id, resourceSources.resourceId))
          .where(
            and(
              inArray(resources.id, members(latest.plan)),
              eq(resources.type, "host"),
              eq(resources.status, "active"),
              eq(resourceSources.source, "managed-host"),
            ),
          );
        const cluster = hosts.find((h) => h.id === clusterId);
        const children = cluster
          ? await tx
              .select({
                id: resources.id,
                name: resources.name,
                type: resources.type,
                provider: resources.provider,
                metadata: resources.metadata,
              })
              .from(resources)
              .where(
                and(
                  eq(resources.parentResourceId, clusterId),
                  eq(resources.status, "active"),
                  inArray(resources.type, ["container", "mailbox", "backup"]),
                  sql`${resources.metadata}->>'source' = 'managed-host'`,
                ),
              )
              .orderBy(asc(resources.name), asc(resources.id))
          : [];
        const estimate = cluster ? await backupEstimate(tx, cluster.hostname, period) : null;
        const [pool] = await tx
          .select({ id: providerCosts.id })
          .from(providerCosts)
          .where(
            and(
              eq(providerCosts.period, latest.period),
              eq(providerCosts.provider, "contabo"),
              eq(providerCosts.label, CLUSTER_LABEL),
              eq(providerCosts.resourceId, clusterId),
            ),
          );
        return projectVertex(now, period, latest, {
          hosts,
          children,
          estimate,
          poolId: pool?.id ?? null,
        });
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }),
};
