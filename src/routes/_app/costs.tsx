import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ChevronRight, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { AwsCosts } from "@/components/aws-costs";
import { ClusterCosts } from "@/components/cluster-costs";
import { ConnectorGlyph } from "@/components/connector-glyph";
import { ListToolbar } from "@/components/list-toolbar";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type AllocationEntry,
  type AllocationResource,
  type AllocationRowView,
  groupAllocations,
  poolGaps,
  type RowMode,
} from "@/lib/cost-allocation-groups";
import { isCustomerResource } from "@/lib/customer-scope";
import {
  centsToInput,
  formatEuro,
  formatNumber,
  formatPeriod,
  parseEuroToCents,
  resourceTypeLabel,
} from "@/lib/format";
import {
  compareProviders,
  manualProviders as PROVIDERS,
  providerLabel,
} from "@/lib/infrastructure";
import { orpc, orpcClient } from "@/lib/orpc";
import { periodScopedKey } from "@/lib/period-scope";

export const Route = createFileRoute("/_app/costs")({
  component: CostsPage,
});

type Pool = Awaited<ReturnType<typeof orpcClient.costs.pools.list>>[number];

function currentPeriod(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
const fmt = formatEuro;
const toCents = parseEuroToCents;

function CostsPage() {
  const [period, setPeriod] = useState(currentPeriod());
  const qc = useQueryClient();

  const summaryQuery = useQuery(orpc.costs.summary.queryOptions({ input: { period } }));
  const poolsQuery = useQuery(orpc.costs.pools.list.queryOptions({ input: { period } }));
  const allocQuery = useQuery(orpc.costs.allocations.list.queryOptions({ input: { period } }));
  const resourcesQuery = useQuery(orpc.resources.list.queryOptions({ input: {} }));

  const summary = summaryQuery.data;
  const poolTotalCents = (poolsQuery.data ?? []).reduce((sum, p) => sum + p.amountCents, 0);
  const overheadCents = summary?.unallocatedCostCents ?? 0;
  const customerCents = (summary?.totalCostCents ?? 0) - overheadCents;
  // Money that no allocation accounts for (or accounts for twice). Zero whenever
  // every pool's weights sum to one; the rollup rounds per pool so it stays exact.
  const gapCents = poolTotalCents - (summary?.totalCostCents ?? 0);

  async function invalidate() {
    await Promise.all(
      [orpc.costs, orpc.billing, orpc.dashboard, orpc.customers, orpc.resources].map((api) =>
        qc.invalidateQueries({ queryKey: api.key() }),
      ),
    );
  }

  return (
    <div>
      <PageHeader
        title="Kosten"
        description="Monatskosten für Vertex, Backblaze B2 und AWS."
        actions={
          <>
            <Input
              type="month"
              value={period}
              onChange={(e) => setPeriod(e.target.value)}
              className="w-40"
            />
            <Link
              to="/billing"
              className="text-sm text-muted-foreground transition-colors hover:text-foreground"
            >
              Zur Abrechnung
            </Link>
          </>
        }
      />

      <div className="space-y-8 p-4 sm:p-8">
        {[summaryQuery, poolsQuery, allocQuery, resourcesQuery].some((q) => q.isError) ? (
          <p role="alert">Kosten konnten nicht vollständig geladen werden.</p>
        ) : !summary || !poolsQuery.data || !allocQuery.data || !resourcesQuery.data ? (
          <p>Kosten werden geladen…</p>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-3">
              <Totals
                label="Betriebskosten"
                cents={poolTotalCents}
                hint={
                  summary.awsReport?.forecastCents != null
                    ? "Alle Anbieter mit AWS für den vollen Monat."
                    : "Erfasste Anbieterbeträge inklusive Schätzungen."
                }
              />
              <Totals
                label="Kunden zugerechnet"
                cents={customerCents}
                hint="Kostenanteile der Kundenobjekte vor der Abrechnung."
              />
              <Totals
                label="Eigenaufwand"
                cents={overheadCents}
                hint="Nicht zugeordnete Anteile und Kosten für interne Dienste."
                muted
              />
            </div>
            {summary && gapCents !== 0 && (
              <p className="text-xs text-status-degraded">
                {gapCents > 0
                  ? `${formatEuro(gapCents)} der Anbieterkosten sind nicht verteilt`
                  : `Es sind ${formatEuro(-gapCents)} mehr verteilt als erfasst`}
                . Bitte prüfe feste Beträge und die Summe der Poolanteile.
              </p>
            )}

            <AwsCosts report={summary.awsReport} />
            {period === currentPeriod() && <ClusterCosts period={period} />}
            <ProviderCostPools
              period={period}
              pools={poolsQuery.data ?? []}
              onChange={invalidate}
            />

            {/* Allocations */}
            <Allocations
              period={period}
              resources={resourcesQuery.data.filter((r) => isCustomerResource(r.type))}
              allocations={allocQuery.data ?? []}
              pools={poolsQuery.data ?? []}
              onChange={invalidate}
            />
          </>
        )}
      </div>
    </div>
  );
}

function Totals({
  label,
  cents,
  hint,
  muted,
}: {
  label: string;
  cents: number;
  hint: string;
  muted?: boolean;
}) {
  return (
    <Card className="p-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div
        className={`mt-1 text-2xl font-semibold tabular-nums ${muted ? "text-muted-foreground" : ""}`}
      >
        {fmt(cents)}
      </div>
      <div className="mt-1 text-xs text-muted-foreground">{hint}</div>
    </Card>
  );
}

function ProviderCostPools({
  period,
  pools,
  onChange,
}: {
  period: string;
  pools: Pool[];
  onChange: () => Promise<void>;
}) {
  const [provider, setProvider] = useState<string>(PROVIDERS[0]);
  const [label, setLabel] = useState("");
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);

  async function add() {
    const amountCents = toCents(amount);
    if (!label.trim() || amountCents == null) return;
    setBusy(true);
    try {
      await orpcClient.costs.pools.upsert({
        provider: provider as (typeof PROVIDERS)[number],
        period,
        label: label.trim(),
        amountCents,
      });
      setLabel("");
      setAmount("");
      await onChange();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Kosten konnten nicht hinzugefügt werden");
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    try {
      await orpcClient.costs.pools.remove({ id });
      await onChange();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Kosten konnten nicht gelöscht werden");
    }
  }

  const byProvider = new Map<string, Pool[]>();
  for (const p of pools) {
    const list = byProvider.get(p.provider);
    if (list) list.push(p);
    else byProvider.set(p.provider, [p]);
  }
  const providers = [...byProvider.keys()].sort(compareProviders);
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-medium">Anbieterkosten ({formatPeriod(period)})</h2>
      <p className="text-xs text-muted-foreground">
        Der Clusterplan enthält Bruttopreise. Die B2-Speicherkosten sind geschätzt. Zusätzliche
        Kosten gelten nur für den gewählten Monat.
      </p>
      <Card className="divide-y divide-border p-0">
        {pools.length === 0 ? (
          <div className="p-4 text-xs text-muted-foreground">Noch keine Anbieterkosten.</div>
        ) : (
          providers.map((prov) => {
            const list = byProvider.get(prov)!;
            const dns = list.filter((p) => p.group === "dns");
            const rest = list.filter((p) => p.group !== "dns");
            return (
              <div key={prov} className="p-2">
                <div className="flex items-center gap-2 px-2 py-1.5">
                  <ConnectorGlyph connectorId={prov} className="size-4 shrink-0" />
                  <span className="flex-1 text-sm font-medium">{providerLabel(prov)}</span>
                  <span className="text-sm font-medium tabular-nums">
                    {fmt(list.reduce((s, p) => s + p.amountCents, 0))}
                  </span>
                  <span className="w-9" />
                </div>
                {rest.map((p) => (
                  <div key={p.id}>
                    <PoolRow pool={p} onRemove={remove} />
                    {p.breakdown && (
                      <dl className="grid gap-2 pl-8 py-2 text-xs sm:grid-cols-3">
                        {(
                          [
                            ["VPS", p.breakdown.vps],
                            ["Netzwerk", p.breakdown.network],
                            ["Image-Speicher", p.breakdown.storage],
                          ] as const
                        ).map(([name, value]) => (
                          <div key={name} className="flex flex-wrap gap-2">
                            <dt className="text-muted-foreground">{name}</dt>
                            <dd className="tabular-nums">{fmt(value)}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                  </div>
                ))}
                {dns.length > 0 && <DnsGroup pools={dns} />}
              </div>
            );
          })
        )}
        <div className="flex flex-wrap items-center gap-2 p-3">
          <Select value={provider} onValueChange={setProvider}>
            <SelectTrigger className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PROVIDERS.map((p) => (
                <SelectItem key={p} value={p}>
                  {providerLabel(p)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Input
            placeholder="Bezeichnung der Zusatzkosten"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            className="min-w-44 flex-1"
          />
          <Input
            placeholder="€ / Monat"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="w-28"
            inputMode="decimal"
          />
          <Button disabled={busy} onClick={add}>
            <Plus className="size-4" />
            Hinzufügen
          </Button>
        </div>
      </Card>
    </section>
  );
}

function allocationHint(count: number): string {
  if (count === 0) return "keinem Objekt zugeordnet, zählt als Eigenaufwand";
  return count === 1 ? "auf 1 Objekt" : `auf ${count} Objekte verteilt`;
}

function PoolRow({
  pool,
  onRemove,
  indent,
}: {
  pool: Pool;
  onRemove?: (id: string) => void;
  indent?: boolean;
}) {
  return (
    <div
      className={`flex flex-wrap items-center gap-2 rounded-md py-1.5 pr-2 text-sm hover:bg-accent ${indent ? "pl-12" : "pl-8"}`}
    >
      <span className="min-w-0 flex-1 wrap-anywhere">{pool.displayLabel}</span>
      <span className="order-last w-full text-xs text-muted-foreground lg:order-none lg:w-auto">
        {pool.estimated
          ? "Inventarschätzung, "
          : pool.managed
            ? pool.source === "fixed"
              ? "Monatsplan, "
              : "Abgleich, "
            : "Manuell, "}
        {allocationHint(pool.allocationCount)}
      </span>
      <span className="w-20 shrink-0 text-right tabular-nums text-muted-foreground">
        {fmt(pool.amountCents)}
      </span>
      {onRemove && !pool.managed ? (
        <Button
          variant="ghost"
          size="icon"
          onClick={() => onRemove(pool.id)}
          aria-label="Kosten löschen"
        >
          <Trash2 className="size-4" />
        </Button>
      ) : (
        <span className="w-9 shrink-0" />
      )}
    </div>
  );
}

function DnsGroup({ pools }: { pools: Pool[] }) {
  const [open, setOpen] = useState(false);
  const total = pools.reduce((s, p) => s + p.amountCents, 0);
  const unassigned = pools.filter((p) => p.allocationCount === 0).length;
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 rounded-md py-1.5 pl-3 pr-2 text-left text-sm hover:bg-accent"
      >
        <ChevronRight
          className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-90" : ""}`}
        />
        <span className="min-w-0 flex-1 truncate">
          DNS und Registrar, {pools.length} {pools.length === 1 ? "Domain" : "Domains"}
        </span>
        <span
          className={`hidden shrink-0 text-xs sm:inline ${unassigned > 0 ? "text-status-degraded" : "text-muted-foreground"}`}
        >
          {unassigned > 0 ? `${unassigned} ohne Zuordnung` : "je Zone auf ihre Domain"}
        </span>
        <span className="w-20 shrink-0 text-right tabular-nums text-muted-foreground">
          {fmt(total)}
        </span>
        <span className="w-9 shrink-0" />
      </button>
      {open && pools.map((p) => <PoolRow key={p.id} pool={p} indent />)}
    </div>
  );
}

function Allocations({
  period,
  resources,
  allocations,
  pools,
  onChange,
}: {
  period: string;
  resources: AllocationResource[];
  allocations: AllocationEntry[];
  pools: Pool[];
  onChange: () => Promise<void>;
}) {
  const [providerFilter, setProviderFilter] = useState<string>("all");
  const [ownerFilter, setOwnerFilter] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [openKeys, setOpenKeys] = useState<Set<string>>(new Set());
  const q = search.trim().toLowerCase();
  const filtering = q !== "" || providerFilter !== "all" || ownerFilter !== "all";
  const shown = resources.filter(
    (r) =>
      (providerFilter === "all" || r.provider === providerFilter) &&
      (ownerFilter === "all" ||
        (ownerFilter === "unassigned" ? !r.ownerName : r.ownerName === ownerFilter)) &&
      (!q || r.name.toLowerCase().includes(q) || (r.ownerName ?? "").toLowerCase().includes(q)),
  );
  const owners = [...new Set(resources.map((r) => r.ownerName).filter(Boolean))].sort() as string[];
  const groupPools = pools.map((p) =>
    p.group === "dns" ? { ...p, displayLabel: `AWS-Domain, ${p.displayLabel}` } : p,
  );
  const gaps = poolGaps(pools, allocations);
  const groups = groupAllocations({ resources: shown, allocations, pools: groupPools });
  const toggle = (key: string) =>
    setOpenKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <section className="space-y-3">
      <h2 className="text-sm font-medium">Kostenverteilung ({formatPeriod(period)})</h2>
      <p className="text-xs text-muted-foreground">
        Contabo und Backblaze B2 zählen zum Eigenaufwand. Mit „Poolanteil“ ordnest du einem Dienst
        eines Kunden einen Prozentsatz für diesen Monat zu. Der Rest bleibt Eigenaufwand. Pro Dienst
        ist ein Pool möglich. DNS und Registrar bleiben direkt der Domain zugeordnet. Die Zuordnung
        ändert keine Kundenpreise oder Rechnungen.
      </p>
      {gaps.map(({ id, displayLabel, gap }) => (
        <p
          className={gap > 0 ? "text-sm text-muted-foreground" : "text-sm text-status-degraded"}
          key={id}
        >
          {displayLabel}: {formatEuro(Math.abs(gap))}{" "}
          {gap > 0 ? "verbleiben als Eigenaufwand" : "zu viel verteilt"}
        </p>
      ))}
      <ListToolbar search={search} onSearch={setSearch} placeholder="Objekt oder Kunde suchen">
        <Select value={providerFilter} onValueChange={setProviderFilter}>
          <SelectTrigger className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Alle Anbieter</SelectItem>
            {[...new Set(resources.map((r) => r.provider))].sort(compareProviders).map((p) => (
              <SelectItem key={p} value={p}>
                {providerLabel(p)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={ownerFilter} onValueChange={setOwnerFilter}>
          <SelectTrigger className="w-44">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Alle Kunden</SelectItem>
            <SelectItem value="unassigned">Ohne Kunde</SelectItem>
            {owners.map((o) => (
              <SelectItem key={o} value={o}>
                {o}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </ListToolbar>
      <Card className="divide-y divide-border p-0">
        {groups.length === 0 ? (
          <div className="p-4 text-xs text-muted-foreground">
            {resources.length === 0 ? "Noch keine Objekte." : "Kein Objekt passt zum Filter."}
          </div>
        ) : (
          groups.map((g) => {
            // While filtering, show the matches without an extra click.
            const open = filtering || openKeys.has(g.key);
            return (
              <div key={g.key}>
                <button
                  type="button"
                  onClick={() => toggle(g.key)}
                  aria-expanded={open}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent"
                >
                  <ChevronRight
                    className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-90" : ""}`}
                  />
                  {g.pool && (
                    <ConnectorGlyph
                      connectorId={g.pool.provider}
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                  )}
                  <span className="min-w-0 flex-1 wrap-anywhere font-medium">{g.title}</span>
                  <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
                    {g.rows.length === 1 ? "1 Objekt" : `${g.rows.length} Objekte`}
                  </span>
                  <span className="w-20 shrink-0 text-right tabular-nums">
                    {g.key === "none" ? "" : fmt(g.cents)}
                  </span>
                </button>
                {open && (
                  <div className="pb-2">
                    {g.rows.map((row) => (
                      <AllocationRow
                        key={periodScopedKey(period, row.resource.id)}
                        period={period}
                        row={row}
                        pools={pools}
                        onChange={onChange}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </Card>
    </section>
  );
}

const MODE_LABEL: Record<RowMode, string> = {
  auto: "Automatisch",
  fixed: "Fester Betrag",
  weighted: "Poolanteil",
  zero: "Keine Kosten",
};

function AllocationRow({
  period,
  row,
  pools,
  onChange,
}: {
  period: string;
  row: AllocationRowView;
  pools: Pool[];
  onChange: () => Promise<void>;
}) {
  const { resource, alloc, mode } = row;
  const [busy, setBusy] = useState(false);
  const [fixed, setFixed] = useState(
    alloc?.amountCents != null && alloc.amountCents > 0 ? centsToInput(alloc.amountCents) : "",
  );
  const [draftMode, setMode] = useState(mode);
  const [weight, setWeight] = useState(
    alloc?.weight != null && !alloc.auto ? String(alloc.weight * 100).replace(".", ",") : "",
  );
  const [poolId, setPoolId] = useState(alloc?.providerCostId ?? "");
  const direct = pools.some((p) => p.provider === "aws" && p.resourceId === resource.id);
  const percent = /^\d+(?:[,.]\d+)?$/.test(weight.trim()) ? Number(weight.replace(",", ".")) : 0;
  const amount = toCents(fixed);
  const valid =
    draftMode === "weighted"
      ? poolId && percent > 0 && percent <= 100
      : draftMode === "fixed"
        ? amount != null && amount > 0
        : true;

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      await onChange();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Verteilung konnte nicht aktualisiert werden");
    } finally {
      setBusy(false);
    }
  }

  function save() {
    if (!valid) return;
    if (draftMode === "auto") {
      if (alloc) void run(() => orpcClient.costs.allocations.remove({ id: alloc.id }));
    } else if (draftMode === "weighted") {
      void run(() =>
        orpcClient.costs.allocations.upsert({
          resourceId: resource.id,
          period,
          mode: "weighted",
          weight: percent / 100,
          providerCostId: poolId,
        }),
      );
    } else {
      void run(() =>
        orpcClient.costs.allocations.upsert({
          resourceId: resource.id,
          period,
          mode: "fixed",
          amountCents: draftMode === "zero" ? 0 : amount,
        }),
      );
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 py-2 pl-3 lg:pl-10 pr-3 text-sm hover:bg-accent">
      <ConnectorGlyph
        connectorId={resource.provider}
        className="size-3.5 shrink-0 text-muted-foreground"
      />
      <span className="min-w-0 basis-4/5 lg:flex-1 wrap-anywhere" title={resource.name}>
        {resource.name}
        <span className="ml-2 text-xs text-muted-foreground">
          {resourceTypeLabel(resource.type)}{" "}
          {alloc?.weight != null && `${formatNumber(alloc.weight * 100)} %`}
        </span>
      </span>
      <span className="w-full lg:w-40 truncate text-xs text-muted-foreground">
        {resource.ownerName ?? "ohne Kunde"}
      </span>
      {direct && alloc?.auto ? (
        <span className="text-xs">AWS-Domain</span>
      ) : (
        <>
          <Select value={draftMode} onValueChange={(v) => setMode(v as RowMode)} disabled={busy}>
            <SelectTrigger aria-label={`Verteilung für ${resource.name}`} className="h-10 w-36">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(MODE_LABEL) as RowMode[]).map((m) => (
                <SelectItem key={m} value={m} disabled={direct && m !== "auto"}>
                  {MODE_LABEL[m]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {draftMode === "fixed" && (
            <Input
              aria-label="Fester Betrag in Euro"
              value={fixed}
              disabled={busy}
              onChange={(e) => setFixed(e.target.value)}
              placeholder="€ / Monat"
              className="w-24"
              inputMode="decimal"
            />
          )}
          {draftMode === "weighted" && (
            <>
              <Select value={poolId} onValueChange={setPoolId} disabled={busy}>
                <SelectTrigger className="w-48 max-w-full" aria-label="Kostenpool">
                  <SelectValue placeholder="Pool auswählen" />
                </SelectTrigger>
                <SelectContent>
                  {pools
                    .filter((p) => !(p.provider === "aws" && p.resourceId))
                    .map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.displayLabel}
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
              <span className="flex items-center gap-1">
                <Input
                  aria-label="Anteil in Prozent"
                  className="w-20"
                  inputMode="decimal"
                  value={weight}
                  onChange={(e) => setWeight(e.target.value)}
                  disabled={busy}
                />
                %
              </span>
            </>
          )}
          {(draftMode !== mode || draftMode === "fixed" || draftMode === "weighted") && (
            <Button disabled={busy || !valid} onClick={save}>
              Speichern
            </Button>
          )}
        </>
      )}
      <span className="w-20 shrink-0 text-right tabular-nums text-muted-foreground">
        {row.cents > 0 ? fmt(row.cents) : fmt(0)}
      </span>
    </div>
  );
}
