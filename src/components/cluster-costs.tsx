import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { type ClusterDraft, readPlan } from "@/lib/cluster-costs";
import { centsToInput, formatEuro, formatPeriod } from "@/lib/format";
import { orpc, orpcClient } from "@/lib/orpc";

type Data = Awaited<ReturnType<typeof orpcClient.costs.contabo.get>>;
const emptyNode = { resourceId: "", server: "", network: "" };

export function ClusterCosts({ period }: { period: string }) {
  const query = useQuery(orpc.costs.contabo.get.queryOptions());
  if (query.isError) return <p role="alert">Contabo-Kosten konnten nicht geladen werden.</p>;
  if (!query.data || query.data.period !== period) return null;
  return <Editor key={JSON.stringify(query.data.plan)} data={query.data} />;
}

function Editor({ data: { hosts, period, plan } }: { data: Data }) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<ClusterDraft>(() => ({
    clusterId: plan?.clusterId ?? "",
    storage: plan ? centsToInput(plan.imageStorageCents) : "",
    nodes: plan?.nodes.map((n) => ({
      resourceId: n.resourceId,
      server: centsToInput(n.serverCents),
      network: centsToInput(n.networkCents),
    })) ?? [emptyNode],
  }));
  const result = readPlan(draft, hosts);
  const save = useMutation({
    mutationFn: async () => {
      if (!result) throw new Error("Bitte prüfe die Eingaben.");
      return orpcClient.costs.contabo.save({ period, ...result.plan });
    },
    onSuccess: async () => {
      toast.success("Monatskosten gespeichert.");
      await Promise.all(
        [orpc.costs, orpc.dashboard, orpc.billing, orpc.resources, orpc.customers].map((api) =>
          qc.invalidateQueries({ queryKey: api.key() }),
        ),
      );
    },
  });
  const hostSelect = (label: string, value: string, set: (id: string) => void) => (
    <Label className="grid min-w-0 gap-1">
      {label}
      <select
        className="h-10 w-full min-w-0 rounded-md border bg-background px-2"
        value={value}
        onChange={(e) => set(e.target.value)}
      >
        <option value="">Host auswählen</option>
        {value && !hosts.some((h) => h.id === value) && (
          <option value={value}>Host nicht mehr aktiv</option>
        )}
        {hosts.map((h) => (
          <option
            key={h.id}
            value={h.id}
            disabled={
              h.id !== value &&
              (draft.clusterId === h.id || draft.nodes.some((n) => n.resourceId === h.id))
            }
          >
            {h.name}
          </option>
        ))}
      </select>
    </Label>
  );
  const money = (label: string, value: string, set: (v: string) => void) => (
    <Label className="grid min-w-0 gap-1">
      {label}
      <Input
        inputMode="decimal"
        placeholder="EUR"
        value={value}
        onChange={(e) => set(e.target.value)}
      />
    </Label>
  );
  return (
    <Card className="p-4 text-sm">
      <details>
        <summary className="cursor-pointer font-medium">
          Vertex auf Contabo, monatliche Plankosten{" "}
          {result && <span className="text-primary">{formatEuro(result.total)}</span>}
        </summary>
        <p className="my-3 text-muted-foreground">
          Bruttobeträge in Euro ab {formatPeriod(period)} (UTC). Der Plan ersetzt hinterlegte
          Hostpreise der ausgewählten Knoten und gilt für Folgemonate, bis du ihn änderst. Er ist
          eine Schätzung, kein Rechnungsbetrag.
        </p>
        {hosts.length < 2 && (
          <p>
            Für den Plan brauchst du einen logischen Cluster und mindestens einen weiteren aktiven
            Host als Knoten.
          </p>
        )}
        <fieldset className="space-y-3" disabled={save.isPending || hosts.length < 2}>
          <div className="grid gap-3 sm:grid-cols-2">
            {hostSelect("Logischer Cluster", draft.clusterId, (clusterId) =>
              setDraft({ ...draft, clusterId }),
            )}
            {money("Image-Speicher gesamt", draft.storage, (storage) =>
              setDraft({ ...draft, storage }),
            )}
          </div>
          {draft.nodes.map((node, i) => {
            const change = (patch: Partial<typeof node>) =>
              setDraft({
                ...draft,
                nodes: draft.nodes.map((n, j) => (i === j ? { ...n, ...patch } : n)),
              });
            return (
              <div
                key={node.resourceId || "new"}
                className="grid gap-3 border-t pt-3 lg:grid-cols-[2fr_1fr_1fr_auto] lg:items-end"
              >
                {hostSelect("Knoten", node.resourceId, (resourceId) => change({ resourceId }))}
                {money("Server", node.server, (server) => change({ server }))}
                {money("Netzwerk", node.network, (network) => change({ network }))}
                <Button
                  variant="outline"
                  disabled={draft.nodes.length === 1}
                  onClick={() =>
                    setDraft({ ...draft, nodes: draft.nodes.filter((_, j) => i !== j) })
                  }
                >
                  Knoten entfernen
                </Button>
              </div>
            );
          })}
          <Button
            variant="outline"
            disabled={
              draft.nodes.length >= hosts.length - 1 || draft.nodes.some((n) => !n.resourceId)
            }
            onClick={() => setDraft({ ...draft, nodes: [...draft.nodes, emptyNode] })}
          >
            Knoten hinzufügen
          </Button>
          <p className="text-muted-foreground">
            Der Cluster erhält einen gemeinsamen Kostenpool. Nach Abzug manueller Anteile verteilt
            sich der Rest gleichmäßig auf alle verbleibenden aktiven Container und Postfächer des
            Clusters. Auch Objekte ohne Kundenzuordnung zählen mit.
          </p>
          <p aria-live="polite">
            {result
              ? `Monatlich brutto ${formatEuro(result.total)}`
              : "Wähle unterschiedliche Hosts und gib alle Beträge mit höchstens zwei Nachkommastellen ein."}
          </p>
          <Button disabled={!result} onClick={() => save.mutate()}>
            Monatskosten speichern
          </Button>
          {save.error && <p role="alert">{save.error.message}</p>}
        </fieldset>
      </details>
    </Card>
  );
}
