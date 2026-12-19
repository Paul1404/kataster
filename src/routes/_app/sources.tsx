import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/ui/card";
import { isFinopsSource } from "@/lib/finops-sources";
import { formatDateTime, relativeTime } from "@/lib/format";
import { orpc } from "@/lib/orpc";

export const Route = createFileRoute("/_app/sources")({ component: SourcesPage });
function SourcesPage() {
  const query = useQuery(orpc.assets.list.queryOptions({ refetchInterval: 60_000 }));
  const sources = (query.data ?? []).filter((s) => s.enabled && isFinopsSource(s.connectorId));
  return (
    <div>
      <PageHeader
        title="Datenquellen"
        description="Vertex meldet Hosts und Workloads. AWS liefert Inventar und Kosten."
      />
      <div className="space-y-4 p-4 sm:p-8">
        <Link to="/connections" className="text-sm text-primary hover:underline">
          Verbindungen verwalten
        </Link>
        {query.isError && <p>Die Datenquellen konnten nicht geladen werden.</p>}
        {sources.map((source) => (
          <Card key={source.id} className="space-y-2 wrap-anywhere p-5">
            <div className="flex flex-wrap justify-between gap-2">
              <div>
                <p className="text-xs text-primary">
                  {source.connectorId === "managed-host"
                    ? "Vertex auf Contabo"
                    : source.connectorId === "aws"
                      ? "AWS"
                      : source.connectorId}
                </p>
                <h2 className="font-medium">{source.name}</h2>
              </div>
              <span className="text-xs text-muted-foreground">
                Letzte Prüfung:{" "}
                {source.lastCheckedAt
                  ? `${formatDateTime(source.lastCheckedAt)} (${relativeTime(source.lastCheckedAt)})`
                  : "nie"}
              </span>
            </div>
            <p className="text-sm text-muted-foreground">
              {source.lastStatus === "up"
                ? "Daten übernommen"
                : source.lastStatus === "degraded"
                  ? "Daten unvollständig"
                  : source.lastStatus === "down"
                    ? "Abgleich fehlgeschlagen"
                    : "Noch kein aktueller Datenstand"}
            </p>
            {source.lastMessage && <p className="text-sm">{source.lastMessage}</p>}
          </Card>
        ))}
        {query.isSuccess && sources.length === 0 && <p>Noch keine Datenquellen verbunden.</p>}
      </div>
    </div>
  );
}
