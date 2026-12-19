// Turns the cockpit's raw attention counters into one prioritised worklist.
// Pure on purpose: the dashboard only renders what comes out of here, and the
// ordering rules are covered by tests instead of by reading JSX.

import { isCustomerResource } from "./customer-scope";
import { formatEuro, formatNumber } from "./format";

export type ActionSeverity = "critical" | "warning" | "info";

/** Where a row sends the operator. Only routes that actually fix the problem. */
export interface ActionLink {
  to: "/objects" | "/billing" | "/costs" | "/ci" | "/sources";
  search?: { owner?: string; type?: string; sort?: string };
}

export interface ActionItem {
  id: string;
  area: "customer" | "platform";
  severity: ActionSeverity;
  title: string;
  detail: string;
  link: ActionLink;
}

/** Everything the cockpit knows about work that is still open. */
export interface CockpitAttention {
  unassignedCount: number;
  unassignedCostCents: number;
  unpricedCount: number;
  uncoveredPoolCount: number;
  uncoveredPoolCents: number;
  incompleteSourceCount: number;
}

const SEVERITY_RANK: Record<ActionSeverity, number> = { critical: 0, warning: 1, info: 2 };

function plural(count: number, one: string, many: string): string {
  return `${formatNumber(count)} ${count === 1 ? one : many}`;
}

/**
 * Build the "Handlungsbedarf" list, most urgent first. Rows are emitted in a
 * fixed source order and then stably sorted by severity, so equally severe
 * rows keep a predictable position.
 */
export function buildActionItems(a: CockpitAttention): ActionItem[] {
  const items: ActionItem[] = [];

  if (a.incompleteSourceCount > 0) {
    items.push({
      id: "source-data",
      area: "platform",
      severity: "warning",
      title: `${plural(a.incompleteSourceCount, "Datenquelle unvollständig", "Datenquellen unvollständig")}`,
      detail: "Datenstand und letzte Übertragung prüfen.",
      link: { to: "/sources" },
    });
  }

  if (a.unassignedCount > 0) {
    items.push({
      id: "unassigned",
      area: "customer",
      severity: "warning",
      title: `${plural(a.unassignedCount, "Leistung ohne Kundenzuordnung", "Leistungen ohne Kundenzuordnung")}`,
      detail:
        a.unassignedCostCents === 0
          ? "Kunden für diese Leistungen auswählen."
          : `${formatEuro(a.unassignedCostCents)} Kosten laufen in den Eigenaufwand.`,
      link: { to: "/objects", search: { owner: "unassigned", sort: "cost" } },
    });
  }

  if (a.unpricedCount > 0) {
    items.push({
      id: "unpriced",
      area: "customer",
      severity: "warning",
      title: `${plural(a.unpricedCount, "Kunde ohne Position", "Kunden ohne Positionen")}`,
      detail: "Diese Kunden verursachen Kosten, werden aber nicht berechnet.",
      link: { to: "/billing" },
    });
  }

  if (a.uncoveredPoolCount > 0) {
    items.push({
      id: "uncovered-pools",
      area: "platform",
      severity: "info",
      title: `${plural(a.uncoveredPoolCount, "Kostentopf ohne Zuordnung", "Kostentöpfe ohne Zuordnung")}`,
      detail: `${formatEuro(a.uncoveredPoolCents)} sind keinem Objekt zugeteilt.`,
      link: { to: "/costs" },
    });
  }

  return items
    .map((item, index) => ({ item, index }))
    .sort(
      (a1, b1) =>
        SEVERITY_RANK[a1.item.severity] - SEVERITY_RANK[b1.item.severity] || a1.index - b1.index,
    )
    .map((entry) => entry.item);
}

export function customerAttention(rows: readonly { type: string; costCents: number }[]) {
  const services = rows.filter((row) => isCustomerResource(row.type));
  return {
    unassignedCount: services.length,
    unassignedCostCents: services.reduce((sum, row) => sum + row.costCents, 0),
  };
}

export function poolAttention(rows: readonly { amountCents: number }[]) {
  const open = rows.filter((row) => row.amountCents !== 0);
  return {
    uncoveredPoolCount: open.length,
    uncoveredPoolCents: open.reduce((sum, row) => sum + row.amountCents, 0),
  };
}
