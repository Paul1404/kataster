import { and, eq } from "drizzle-orm";
import * as v from "valibot";
import { backupEstimate } from "../../costs/backblaze";
import { latestPlan } from "../../costs/contabo";
import { periodOf } from "../../costs/margin";
import { db } from "../../db";
import { hostInventory } from "../../db/schema/host-inventory";
import { resources } from "../../db/schema/resources";
import { summarizeHost, vertexHost } from "../../host-inventory/schema";
import { defineConnector } from "../define";

export const managedHostConnector = defineConnector({
  id: "managed-host",
  name: "Vertex und verwaltete Hosts",
  icon: "Server",
  description:
    "Inventar von Clustern, Knoten, Container-Vorlagen, Stalwart-Postfächern und B2-Backups. Datenstand und fehlende Kosten bleiben sichtbar.",
  kind: "source",
  capabilities: { probe: true, inventory: true },
  configSchema: v.object({}),
  defaultIntervalSeconds: 900,
  setup: {
    steps: [
      "Hostexporter nach docs/host-inventory.md installieren.",
      "Einen auf diesen Host begrenzten Zugang registrieren.",
      "Export alle 15 Minuten aktivieren und den ersten Abgleich prüfen.",
    ],
  },
  async check(target, _config, _secrets, ctx) {
    const row = await db.query.hostInventory.findFirst({
      where: eq(hostInventory.hostname, target),
    });
    if (row) {
      const latest = await latestPlan(db, periodOf(ctx.now));
      const host =
        latest &&
        (await db.query.resources.findFirst({
          columns: { id: true },
          where: and(
            eq(resources.type, "host"),
            eq(resources.provider, "other"),
            eq(resources.externalId, target),
            eq(resources.status, "active"),
          ),
        }));
      const vertex = vertexHost(latest?.plan, host?.id);
      const period = periodOf(ctx.now);
      const estimate =
        row.payload.backup && row.payload.backupMonthlyCents == null
          ? await backupEstimate(db, target, period)
          : null;
      return summarizeHost(row.payload, ctx.now, vertex, estimate?.period === period);
    }
    return {
      status: "unknown",
      latencyMs: null,
      message: "Noch kein Hostinventar empfangen",
      raw: {},
    };
  },
});
