import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { PageHeader } from "@/components/page-header";
import { SourceCoverage } from "@/components/source-coverage";
import { Card } from "@/components/ui/card";
import { formatDateTime, formatEuro, formatNumber, formatPeriod } from "@/lib/format";
import { orpc } from "@/lib/orpc";

export const Route = createFileRoute("/_app/sources")({ component: SourcesPage });

function Report({
  row,
}: {
  row: { name: string | null; observed: Date | null; fresh: boolean; cents?: number };
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 py-3">
      <div>
        <p className="font-medium">{row.name ?? "Kein aktiver Bericht"}</p>
        <p className={row.fresh ? "text-muted-foreground" : "text-status-degraded"}>
          {row.observed
            ? `${row.fresh ? "Stand" : "Veraltet"}: ${formatDateTime(row.observed)}`
            : "Inventar fehlt"}
        </p>
      </div>
      {row.cents !== undefined && <span className="font-mono">{formatEuro(row.cents)}</span>}
    </div>
  );
}

function SourcesPage() {
  const { data, isError, isPending } = useQuery(
    orpc.dashboard.sources.queryOptions({ refetchInterval: 60000 }),
  );
  const vertex = data?.vertex;
  return (
    <div>
      <PageHeader
        title="Datenquellen"
        description="Woher das Inventar stammt und welche Kosten für den Monat vorliegen."
      />
      <div className="space-y-6 p-4 text-sm wrap-anywhere sm:p-8">
        {isError && <p>Die Datenquellen konnten nicht geladen werden.</p>}
        {isPending && <p>Lade Datenquellen…</p>}
        {data && (
          <div className="grid items-start gap-6 xl:grid-cols-2">
            <section className="min-w-0 space-y-3">
              <h2 className="font-medium">Inventar</h2>
              {vertex && (
                <Card className="px-4">
                  <div className="flex flex-wrap items-center justify-between gap-x-3 border-b">
                    <a
                      href="/vertex"
                      className="inline-flex min-h-11 items-center font-semibold text-primary hover:underline"
                    >
                      Vertex
                    </a>
                    <span>Clusterbericht</span>
                  </div>
                  <Report
                    row={{ name: vertex.name, observed: vertex.observed, fresh: vertex.fresh }}
                  />
                  <details className="border-t">
                    <summary className="cursor-pointer py-3 font-medium">
                      Knoten im Contabo-Plan ({formatNumber(vertex.nodes.length)})
                      {vertex.nodes.some((n) => !n.fresh) && (
                        <span className="block text-status-degraded">
                          Knotenberichte fehlen oder sind veraltet
                        </span>
                      )}
                    </summary>
                    <p className="text-xs text-muted-foreground">
                      Server und Netzwerk für {formatPeriod(vertex.period)}
                    </p>
                    <div className="divide-y">
                      {vertex.nodes.map((n) => (
                        <Report key={n.id} row={n} />
                      ))}
                      <p className="py-3">
                        Gemeinsamer Image-Speicher: {formatEuro(vertex.storage)}
                      </p>
                    </div>
                  </details>
                </Card>
              )}
              {data.other.length > 0 && (
                <Card className="divide-y px-4">
                  <h3 className="py-3 font-medium">Inventarberichte außerhalb des Clusterplans</h3>
                  {data.other.map((h) => (
                    <Report key={h.id} row={h} />
                  ))}
                </Card>
              )}
              {data.aws.map((a) => (
                <Card key={a.id} className="space-y-1 p-4">
                  <h3 className="font-medium">AWS: {a.name}</h3>
                  <p>
                    {a.complete
                      ? "Abgleich abgeschlossen"
                      : a.status === "down"
                        ? "Abgleich fehlgeschlagen"
                        : a.status === "degraded"
                          ? "Abgleich unvollständig"
                          : "Kein aktueller Abgleich"}
                  </p>
                  {a.checked && (
                    <p className="text-muted-foreground">
                      Letzte Prüfung: {formatDateTime(a.checked)}
                    </p>
                  )}
                </Card>
              ))}
              {!vertex && !data.other.length && !data.aws.length && (
                <p>Noch keine Inventarquelle verbunden.</p>
              )}
              <Link
                to="/connections"
                className="inline-flex min-h-11 items-center text-primary hover:underline"
              >
                Verbindungen verwalten
              </Link>
            </section>
            <section className="min-w-0 space-y-3">
              <h2 className="font-medium">Kosten für {formatPeriod(data.period)}</h2>
              <SourceCoverage coverage={data.coverage} />
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
