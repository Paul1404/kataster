import { describe, expect, it } from "vitest";
import type { AwsMetering } from "./aws-model";
import { buildAwsReport } from "./aws-report";

const row = (usageType: string, usd: string, service = "Amazon Route 53") => ({
  service,
  usageType,
  usd,
});
const sample: AwsMetering = {
  period: "2026-04",
  observedAt: "2026-04-16T21:00:00Z",
  estimated: true,
  usage: [],
  domains: [],
};
const empty = { domains: [], warnings: [] };
const term = {
  domain: "example.org",
  operation: "RENEW_DOMAIN",
  billedAt: "2026-03-01T00:00:00Z",
  startPeriod: "2026-03",
  months: 12,
  amountCents: 1104,
  shareCents: 92,
  estimated: false,
};

describe("buildAwsReport", () => {
  it("counts CE charges once and replaces registrar cash with active shares before estimating tax", () => {
    const usage = [
      row("HostedZone", "5"),
      row("DNS-Queries", "1"),
      row("HealthCheck", "2"),
      row("EU-KMS-Keys", "1", "AWS Key Management Service"),
      row("Requests", "1", "Amazon S3"),
      row("Registration", "20", "Amazon Registrar"),
      row("", "6", "Tax"),
      row("Credit", "-3", "Amazon S3"),
    ];
    const domains = [
      term,
      { ...term, billedAt: "2026-04-10T00:00:00Z", months: 1, amountCents: 1840, shareCents: 0 },
    ];
    const report = buildAwsReport({ ...sample, usage }, { domains, warnings: ["Hinweis"] });
    expect(report).toMatchObject({
      actualUsd: "33",
      actualCents: 3036,
      registrarCents: 1840,
      healthCheckCents: 184,
      taxCents: 552,
      forecastCents: 3588,
      operatingCents: 1766,
      dnsCents: 644,
      kmsCents: 184,
      sharedCents: 846,
      domains,
    });
    expect(report.warnings.join(" ")).toMatch(/Hinweis.*Steuersatz/);
  });
  it("preserves subcent usage and reconciles rounding without negative shared costs", () => {
    const usage = [
      row("HostedZone", "0.006"),
      row("KMS-Keys", "0.006", "AWS Key Management Service"),
      row("DNS-Queries", "0.00000000000000001"),
    ];
    const report = buildAwsReport({ ...sample, usage, observedAt: "2026-05-01T00:00:00Z" }, empty);
    expect(report.actualUsd).toBe("0.01200000000000001");
    expect(report.actualCents).toBe(1);
    expect(report.dnsCents + report.kmsCents).toBe(1);
    expect(report.sharedCents).toBe(0);
  });
  it("uses UTC days across leap years and stops projecting after month end", () => {
    const metering = {
      ...sample,
      period: "2024-02",
      usage: [row("DNS-Queries", "14"), row("HostedZone", "1")],
    };
    for (const [observedAt, expected] of [
      ["2024-02-15T00:00:00Z", 2760],
      ["2024-02-29T23:59:59Z", 1426],
      ["2024-03-10T00:00:00Z", 1380],
    ] as const) {
      const report = buildAwsReport({ ...metering, observedAt }, empty);
      expect(report.forecastCents).toBe(expected);
      expect(report.operatingCents).toBe(expected);
    }
  });
  it("withholds thin forecasts and retains known coverage through registrar outages", () => {
    for (const usage of [[], [row("DNS-Queries", "1")]]) {
      const report = buildAwsReport(
        { ...sample, observedAt: "2026-04-03T23:00:00Z", domains: null, usage },
        { domains: [term], warnings: [] },
      );
      expect(report.forecastCents).toBeNull();
      expect(report.operatingCents).toBe(92 + usage.length * 92);
      expect(report.warnings.join(" ")).toMatch(/Kalendertage.*verzögert.*Registrar/);
    }
  });
  it("keeps credits and upfront fees in cash without projecting them or unknown meters", () => {
    const usage = [
      row("DNS-Queries", "-6.005"),
      row("UpfrontFee", "2", "Amazon EC2"),
      row("Other", "1"),
    ];
    expect(buildAwsReport({ ...sample, usage }, empty)).toMatchObject({
      actualUsd: "-3.005",
      actualCents: -276,
      forecastCents: -276,
      dnsCents: 0,
      operatingCents: 92,
      sharedCents: 92,
    });
  });
  it("rejects malformed amounts instead of silently understating costs", () => {
    expect(() => buildAwsReport({ ...sample, usage: [row("HostedZone", "NaN")] }, empty)).toThrow(
      "AWS-Kostenbetrag",
    );
  });
});
