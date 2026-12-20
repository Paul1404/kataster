import { Link } from "@tanstack/react-router";
import { Card } from "@/components/ui/card";
import {
  formatDate,
  formatDateTime,
  formatDecimal,
  formatEuro,
  formatNumber,
  formatPeriod,
} from "@/lib/format";
import type { AwsReport } from "@/server/costs/aws-model";

type Term = AwsReport["domains"][number];

const operations: Record<string, string> = {
  REGISTER_DOMAIN: "Registrierung",
  RENEW_DOMAIN: "Verlängerung",
  TRANSFER_ON_RENEW: "Transfer mit Verlängerung",
  TRANSFER_IN_DOMAIN: "Transfer",
  RESTORE_DOMAIN: "Wiederherstellung",
  CHANGE_DOMAIN_OWNER: "Inhaberwechsel",
};

function coverage(term: Term) {
  if (!term.months) return "Laufzeit unbekannt";
  if (term.months === 1) return "Einmalige Gebühr";
  const [year, month] = term.startPeriod.split("-");
  const end = new Date(Date.UTC(Number(year), Number(month) + term.months - 2, 1));
  return `${formatPeriod(term.startPeriod)} bis ${formatPeriod(end.toISOString().slice(0, 7))}${term.estimated ? " (geschätzt)" : ""}`;
}

function Registrar({ report }: { report: AwsReport }) {
  return (
    <div className="space-y-2 border-t pt-4">
      <h3 className="font-medium">Domainbuchungen vor Steuern</h3>
      <p className="text-xs text-muted-foreground">
        Der Buchungsbetrag zählt im Buchungsmonat. Für die Betriebskosten zählt nur der Anteil für{" "}
        {formatPeriod(report.period)}. AWS weist die Steuer für das gesamte Konto aus.
      </p>
      {!report.domains.length && <p>Keine Buchungsdetails verfügbar.</p>}
      {report.domains.map((term) => {
        const billed = new Date(term.billedAt).toISOString().slice(0, 10);
        return (
          <div
            key={`${term.domain}-${term.billedAt}-${term.operation}-${term.amountCents}`}
            className="grid gap-2 border-t py-3 @2xl:grid-cols-[1fr_1fr_auto]"
          >
            <div>
              <p className="font-medium">{term.domain}</p>
              <p className="text-xs text-muted-foreground">
                {operations[term.operation] ?? term.operation} am {formatDate(`${billed}T12:00:00`)}{" "}
                (UTC)
              </p>
            </div>
            <div>
              <p>{coverage(term)}</p>
              <p className="text-xs text-muted-foreground">
                {billed.startsWith(report.period)
                  ? "Im gewählten Monat gebucht"
                  : "Frühere Buchung"}{" "}
                für {formatEuro(term.amountCents)}
              </p>
            </div>
            <p className="tabular-nums @2xl:text-right">
              Monatsanteil <strong>{formatEuro(term.shareCents)}</strong>
            </p>
          </div>
        );
      })}
    </div>
  );
}

export function AwsCosts({
  report,
  compact = false,
}: {
  report: AwsReport | null;
  compact?: boolean;
}) {
  if (!report)
    return (
      <p className="text-sm text-muted-foreground">
        Für diesen Monat liegt kein AWS-Kostenbericht vor.
      </p>
    );
  const metrics = [
    [
      "Bisherige Ausgaben",
      report.actualCents,
      `${formatDecimal(Number(report.actualUsd), 2)} USD laut Cost Explorer`,
    ],
    [
      "Betriebskosten",
      report.operatingCents,
      report.forecastCents === null
        ? "Bisheriger Verbrauch mit anteiligen Domainkosten"
        : "Voller Monat mit anteiligen Domainkosten",
    ],
    [
      "Ausgaben bis Monatsende",
      report.forecastCents,
      report.forecastCents === null
        ? "Keine Prognose verfügbar"
        : "Prognose mit einmaligen Gebühren",
    ],
  ] as const;
  const expenses = [
    ["Domainregistrar", report.registrarCents],
    ["Steuer auf Kontoebene", report.taxCents],
    ["Route 53 Health Checks", report.healthCheckCents],
  ] as const;
  const operating = [
    ["Domainanteile vor Steuern", report.domains.reduce((sum, term) => sum + term.shareCents, 0)],
    ["DNS", report.dnsCents],
    ["KMS", report.kmsCents],
    ["Gemeinsame Kosten inkl. Steueranteil", report.sharedCents],
  ] as const;
  return (
    <Card className="@container space-y-4 wrap-anywhere p-4 text-sm sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-x-4">
        <h2 className="font-semibold">AWS im {formatPeriod(report.period)}</h2>
        {compact && (
          <Link
            to="/costs"
            className="inline-flex min-h-11 items-center text-primary hover:underline"
          >
            Kostendetails
          </Link>
        )}
      </div>
      <p className="-mt-2 text-xs text-muted-foreground">
        {report.estimated && <strong className="text-status-degraded">Vorläufige Werte. </strong>}
        Synchronisiert am {formatDateTime(report.observedAt)}. Fester Kurs von{" "}
        {formatNumber(report.usdToEur)} EUR je USD.
      </p>
      <dl className="grid gap-4 @2xl:grid-cols-3">
        {metrics.map(([label, amount, hint]) => (
          <div
            key={label}
            className="grid grid-cols-[1fr_auto] items-baseline gap-x-2 gap-y-1 @2xl:block"
          >
            <dt>{label}</dt>
            <dd className="font-semibold tabular-nums @2xl:my-1 @2xl:text-xl">
              {amount === null ? "k. A." : formatEuro(amount)}
            </dd>
            <dd className="col-span-full text-xs text-muted-foreground">{hint}</dd>
          </div>
        ))}
      </dl>
      {(report.inventory || report.ssmSince) && (
        <div className="space-y-1 text-xs text-muted-foreground">
          {report.inventory?.health && (
            <p>
              {formatNumber(report.inventory.health.count)} externe Route-53-Prüfungen.{" "}
              {formatNumber(report.inventory.health.features)} kostenpflichtige Zusatzfunktionen.
            </p>
          )}
          {report.inventory?.dnssecKeys != null && (
            <p>
              DNSSEC-Schlüssel in us-east-1: {formatNumber(report.inventory.dnssecKeys)}. Gemeinsam
              genutzte Schlüssel zählen einmal.
            </p>
          )}
          {report.singleKeyOperatingCents != null && (
            <p className="font-medium text-foreground">
              Mit einem gemeinsamen DNSSEC-Schlüssel lägen die monatlichen AWS-Betriebskosten bei{" "}
              {formatEuro(report.singleKeyOperatingCents)}.
            </p>
          )}
          {report.ssmSince && (
            <p>
              SSM-Verbrauch ab {formatDate(`${report.ssmSince}T12:00:00Z`)}. Frühere Gebühren
              bleiben in den Ausgaben enthalten.
            </p>
          )}
          <p>
            Die Betriebskosten verwenden den aktuellen Bestand für den ganzen Monat. Die
            Ausgabenprognose berücksichtigt Änderungen nur für die verbleibende Zeit.
          </p>
        </div>
      )}
      {report.warnings.length > 0 && (
        <details className="rounded-md bg-muted px-3 text-xs">
          <summary className="cursor-pointer py-3.5 font-medium text-status-degraded">
            Hinweise zur Berechnung ({formatNumber(report.warnings.length)})
          </summary>
          <ul className="list-disc space-y-2 pb-3 pl-4">
            {report.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </details>
      )}
      {!compact && (
        <>
          <div className="grid gap-5 border-t pt-4 @2xl:grid-cols-2">
            {(
              [
                ["Ausgewählte bisherige Ausgaben", expenses],
                ["Zusammensetzung der Betriebskosten", operating],
              ] as const
            ).map(([title, rows]) => (
              <div key={title}>
                <h3 className="font-medium">{title}</h3>
                <dl className="mt-2 space-y-1">
                  {rows.map(([label, cents]) => (
                    <div key={label} className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd className="shrink-0 tabular-nums">{formatEuro(cents)}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
          <Registrar report={report} />
        </>
      )}
    </Card>
  );
}
