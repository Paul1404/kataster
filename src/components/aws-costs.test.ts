import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import type { AwsReport } from "@/server/costs/aws-model";
import { AwsCosts } from "./aws-costs";

function render(report: AwsReport | null) {
  return renderToStaticMarkup(createElement(AwsCosts, { report })).replaceAll("\u00a0", " ");
}

test("missing AWS snapshots do not imply zero spend", () => {
  const view = render(null);
  expect(view).toContain("kein AWS-Kostenbericht");
  expect(view).not.toContain("€");
});

test("AWS separates prior UTC bookings, one-time fees, tax and missing forecasts", () => {
  const term = {
    domain: "demo.example.test",
    operation: "RENEW_DOMAIN",
    billedAt: "2026-11-30T23:59:00Z",
    startPeriod: "2026-12",
    months: 12,
    amountCents: 1200,
    estimated: true,
    shareCents: 100,
  };
  const view = render({
    period: "2026-12",
    observedAt: "2026-12-19T10:00:00Z",
    estimated: true,
    usdToEur: 0.92,
    actualUsd: "25",
    actualCents: 2300,
    operatingCents: 1500,
    forecastCents: null,
    taxCents: 300,
    registrarCents: 800,
    healthCheckCents: 1200,
    dnsCents: 0,
    kmsCents: 0,
    sharedCents: 1400,
    domains: [
      term,
      {
        ...term,
        billedAt: "2026-12-01T00:00:00Z",
        operation: "RESTORE_DOMAIN",
        months: 1,
        amountCents: 800,
        shareCents: 0,
      },
    ],
    warnings: ["Laufzeit geschätzt."],
  });
  for (const text of [
    "Vorläufige Werte",
    "25,00 USD",
    "23,00 €",
    "15,00 €",
    "k. A.",
    "Steuer auf Kontoebene",
    "3,00 €",
    "Domainanteile vor Steuern",
    "1,00 €",
    "30.11.2026",
    "Frühere Buchung",
    "Dezember 2026 bis November 2027",
    "Einmalige Gebühr",
    "Laufzeit geschätzt.",
  ])
    expect(view).toContain(text);
});
