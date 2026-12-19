import { Link } from "@tanstack/react-router";
import { Card } from "@/components/ui/card";
import { formatDateTime, formatEuro, formatNumber } from "@/lib/format";

interface Coverage {
  contabo: number | null;
  aws: number | null;
  awsUpdated: Date | null;
  awsDue: boolean;
  b2: number | null;
  estimated: number;
  backups: number;
}

export function SourceCoverage({ coverage: c }: { coverage: Coverage }) {
  const rows = [
    [
      "Contabo",
      c.contabo,
      c.contabo === null
        ? "Kein Clusterplan für diesen Monat"
        : "Clusterplan brutto inklusive Netzwerk und Image-Speicher",
    ],
    [
      "AWS",
      c.aws,
      c.awsUpdated
        ? `Betriebskosten laut Abgleich vom ${formatDateTime(c.awsUpdated)}${c.awsDue ? " (Aktualisierung fällig)" : ""}`
        : "Kein aktueller Monatswert aus Cost Explorer",
    ],
    [
      "Backblaze B2",
      c.b2,
      c.backups
        ? `Speicherschätzung aus dem Inventarbericht (${formatNumber(c.estimated)} von ${formatNumber(c.backups)}). Kein Rechnungsbetrag.`
        : "Keine aktive B2-Sicherung erfasst",
    ],
  ] as const;
  return (
    <Card className="divide-y text-sm">
      {rows.map(([name, cents, detail]) => (
        <div
          key={name}
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3"
        >
          <div className="min-w-0 flex-1 basis-52">
            <h3 className="font-medium">{name}</h3>
            <p className="text-xs text-muted-foreground">{detail}</p>
          </div>
          <span className="font-mono tabular-nums wrap-anywhere">
            {cents === null ? "Nicht erfasst" : formatEuro(cents)}
          </span>
        </div>
      ))}
      <Link to="/costs" className="flex min-h-11 items-center px-4 text-primary hover:underline">
        Kosten und Verteilung prüfen
      </Link>
    </Card>
  );
}
