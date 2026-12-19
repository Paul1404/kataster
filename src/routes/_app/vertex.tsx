import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Card } from "@/components/ui/card";
import {
  formatBytes,
  formatDateTime,
  formatEuro,
  formatNumber,
  formatPeriod,
  relativeTime,
} from "@/lib/format";
import { orpc, type orpcClient } from "@/lib/orpc";
import { groupNamespaces, vertexSearch } from "@/lib/vertex";

export const Route = createFileRoute("/_app/vertex")({
  validateSearch: vertexSearch,
  component: VertexPage,
});

type Overview = Awaited<ReturnType<typeof orpcClient.vertex.overview>>;
function inventory(host: NonNullable<Overview["cluster"]>) {
  if (host.freshness === "missing") return "Inventar fehlt";
  return (
    (host.freshness === "stale" ? "Inventar veraltet, zuletzt " : "Inventar ") +
    relativeTime(host.observedAt)
  );
}

function VertexPage() {
  const query = useQuery(orpc.vertex.overview.queryOptions());
  const data = query.data;
  return (
    <div className="[overflow-wrap:anywhere]">
      <PageHeader
        title="Vertex"
        description={
          data?.cluster
            ? [data.cluster.name ?? "Logischer Cluster", inventory(data.cluster)].join(", ")
            : "Kubernetes-Cluster bei Contabo"
        }
        actions={
          <Link
            to="/costs"
            className="inline-flex min-h-11 items-center gap-1 text-sm font-medium hover:underline"
          >
            Kosten bearbeiten <ArrowUpRight className="size-4" />
          </Link>
        }
      />
      <div className="space-y-5 p-4 text-sm sm:p-8">
        {query.isError && (
          <p role="alert">
            Das Clusterinventar konnte nicht geladen werden.{" "}
            <button type="button" className="underline" onClick={() => query.refetch()}>
              Erneut versuchen
            </button>
          </p>
        )}
        {query.isPending && <p>Clusterinventar wird geladen…</p>}
        {data &&
          (data.cluster ? (
            <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
              <div className="min-w-0 space-y-6">
                <Infrastructure data={data} />
                <Backup data={data} />
              </div>
              <Workloads data={data} />
            </div>
          ) : (
            <p>Lege unter „Kosten“ den Contabo-Plan mit Cluster und VPS an.</p>
          ))}
      </div>
    </div>
  );
}

function Infrastructure({ data }: { data: Overview }) {
  return (
    <Card className="divide-y tabular-nums">
      <div className="flex flex-wrap items-center justify-between gap-2 p-4">
        <div>
          <h2 className="font-semibold">Contabo VPS ({formatNumber(data.nodes.length)})</h2>
          <p className="text-xs text-muted-foreground">{formatPeriod(data.period)}, brutto</p>
        </div>
        <span className="text-xl font-semibold">
          {data.totalCents != null && formatEuro(data.totalCents)}
        </span>
      </div>
      <div className="hidden grid-cols-[1fr_6rem_6rem] bg-muted/40 px-4 py-2 text-right text-xs text-muted-foreground sm:grid">
        <span className="text-left">Knoten</span>
        <span>Server</span>
        <span>Netzwerk</span>
      </div>
      {data.nodes.map((node, i) => (
        <div
          key={node.resourceId}
          className="grid grid-cols-2 items-center gap-y-2 px-4 py-3 sm:grid-cols-[1fr_6rem_6rem]"
        >
          <div className="col-span-2 sm:col-span-1">
            <p className="font-medium">{node.name ?? `VPS ${formatNumber(i + 1)}`}</p>
            <p className="text-xs text-muted-foreground">
              {[node.os, inventory(node)].filter(Boolean).join(", ")}
            </p>
          </div>
          <div className="sm:text-right">
            <span className="block text-xs text-muted-foreground sm:hidden">Server</span>
            {formatEuro(node.serverCents)}
          </div>
          <div className="text-right">
            <span className="block text-xs text-muted-foreground sm:hidden">Netzwerk</span>
            {formatEuro(node.networkCents)}
          </div>
        </div>
      ))}
      <div className="flex justify-between gap-3 p-4">
        <span>Gemeinsamer Image-Speicher</span>
        <span>{data.imageStorageCents != null && formatEuro(data.imageStorageCents)}</span>
      </div>
      {data.planPeriod && data.planPeriod !== data.period && (
        <p className="p-4 text-xs text-muted-foreground">
          Preise aus {formatPeriod(data.planPeriod)} übernommen
        </p>
      )}
    </Card>
  );
}

function Backup({ data }: { data: Overview }) {
  return (
    <Card className="divide-y">
      <h2 className="p-4 font-semibold">Backup bei Backblaze B2</h2>
      {!data.backups.length && (
        <p className="p-4 text-muted-foreground">Keine Sicherung gemeldet.</p>
      )}
      {data.backups.map((b) => (
        <dl
          key={b.resourceId}
          className="grid grid-cols-[1fr_auto] gap-2 p-4 [&_dd]:text-right [&_dt]:text-muted-foreground"
        >
          <dt>Letzter Erfolg</dt>
          <dd>{formatDateTime(b.lastSuccessAt)}</dd>
          <dt>Komprimiert</dt>
          <dd>{formatBytes(b.packedBytes)}</dd>
          {b.accountCount != null && (
            <>
              <dt>Gesicherte Konten</dt>
              <dd>{formatNumber(b.accountCount)}</dd>
            </>
          )}
          <dt>Speicherkosten (Schätzung)</dt>
          <dd>{b.estimateCents == null ? "k. A." : formatEuro(b.estimateCents)}</dd>
        </dl>
      ))}
      {data.stalwart && (
        <p className="p-4">
          Stalwart belegt {formatBytes(data.stalwart.usedBytes)} mit{" "}
          {formatNumber(data.stalwart.mailboxCount)}{" "}
          {data.stalwart.mailboxCount === 1 ? "Postfach" : "Postfächern"}.
        </p>
      )}
    </Card>
  );
}

function revealNamespace(element: HTMLDivElement | null) {
  element?.scrollIntoView({ block: "nearest" });
}

function Workloads({ data }: { data: Overview }) {
  const { namespace } = Route.useSearch();
  const groups = groupNamespaces(data.workloads);
  return (
    <Card className="min-w-0 divide-y">
      <div className="p-4">
        <h2 className="font-semibold">Workloads nach Namespace</h2>
        <p className="text-xs text-muted-foreground">
          {formatNumber(groups.length)} {groups.length === 1 ? "Namespace" : "Namespaces"},{" "}
          {formatNumber(data.workloads.length)} Controller
        </p>
      </div>
      {data.unclassifiedCount > 0 && (
        <p className="p-4">
          Container ohne eindeutigen Controller: {formatNumber(data.unclassifiedCount)}
        </p>
      )}
      {namespace && !groups.some(([name]) => name === namespace) && (
        <p className="p-4">
          Namespace „{namespace}“ fehlt im Inventar.{" "}
          <Link className="underline" to="/vertex" search={{}}>
            Auswahl aufheben
          </Link>
        </p>
      )}
      {groups.map(([name, items]) => {
        const open = name === namespace;
        return (
          <div key={name} ref={open ? revealNamespace : undefined}>
            <Link
              to="/vertex"
              search={open ? {} : { namespace: name }}
              resetScroll={false}
              aria-expanded={open}
              className="flex min-h-12 items-center gap-2 px-4 py-3 hover:bg-accent aria-expanded:bg-primary/10"
            >
              <ChevronRight className={open ? "size-4 shrink-0 rotate-90" : "size-4 shrink-0"} />
              <span className="flex-1 font-medium">
                {name}
                <span className="block text-xs font-normal text-muted-foreground">
                  {items[0]?.context === "platform" ? "Plattform" : "Anwendung"}
                </span>
              </span>
              <span className="text-xs">{formatNumber(items.length)} Controller</span>
            </Link>
            {open && (
              <div className="divide-y border-l-2 border-primary bg-muted/30 pl-4">
                {items.map((item) => (
                  <details key={item.id}>
                    <summary className="min-h-11 cursor-pointer py-3 pr-4">
                      <span className="text-xs text-muted-foreground">{item.kind} </span>
                      {item.controller}
                    </summary>
                    {item.containers.map((c) => (
                      <div key={c.resourceId} className="px-4 pb-3">
                        <p>{c.name}</p>
                        <code className="text-xs text-muted-foreground">
                          {c.image ?? "Kein Image gemeldet"}
                        </code>
                      </div>
                    ))}
                  </details>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </Card>
  );
}
