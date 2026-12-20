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

describe("daily Cost Explorer usage", () => {
  const prior = { ...row("DNS-Queries", "15"), day: "2026-04-15" };
  const partial = { ...row("DNS-Queries", "0.5"), day: "2026-04-16" };

  it("counts partial charges once and taxes only the unbooked forecast increment", () => {
    const usage = [prior, partial, { ...row("", "3.10", "Tax"), day: partial.day }];
    expect(buildAwsReport({ ...sample, usage }, empty)).toMatchObject({
      actualUsd: "18.6",
      actualCents: 1711,
      forecastCents: 3312,
      operatingCents: 3312,
      dnsCents: 2760,
      sharedCents: 552,
    });
  });

  it("keeps a spike in today's usage without consuming other meters or future days", () => {
    const usage = [
      prior,
      { ...partial, usd: "5" },
      { ...row("KMS-Keys", "15", "AWS Key Management Service"), day: prior.day },
    ];
    expect(buildAwsReport({ ...sample, usage }, empty)).toMatchObject({
      actualUsd: "35",
      forecastCents: 5888,
      operatingCents: 5888,
      dnsCents: 3128,
      kmsCents: 2760,
    });
  });

  it("never forecasts below the amount already booked on the final UTC day", () => {
    const usage = [prior, { ...partial, day: "2026-04-30", usd: "20" }];
    expect(
      buildAwsReport({ ...sample, observedAt: "2026-05-01T01:00:00+02:00", usage }, empty),
    ).toMatchObject({
      actualCents: 3220,
      forecastCents: 3220,
      operatingCents: 3220,
    });
  });

  it("does not extrapolate a partial day without prior data", () => {
    expect(buildAwsReport({ ...sample, usage: [partial] }, empty)).toMatchObject({
      actualCents: 46,
      forecastCents: null,
      operatingCents: 46,
    });
  });

  it("projects metered operations and leaves unfamiliar charges fixed", () => {
    const usage = [
      row("EU-HybridInvocation", "1", "AWS Systems Manager"),
      row("EU-Automation-StepCount", "1", "AWS Systems Manager"),
      row("EU-ReadCapacityUnit-Hrs", "1", "Amazon DynamoDB"),
      row("EU-WriteCapacityUnit-Hrs", "1", "Amazon DynamoDB"),
      row("EU-UnknownCount", "1", "AWS Systems Manager"),
    ].map((entry) => ({ ...entry, day: prior.day }));
    expect(buildAwsReport({ ...sample, usage }, empty)).toMatchObject({
      actualCents: 460,
      forecastCents: 828,
      operatingCents: 828,
      sharedCents: 828,
    });
  });
});

describe("inventory-based AWS forecast", () => {
  const inventory = { health: { count: 2, features: 0 }, dnssecKeys: 3 };
  const usage = [
    row("Health-Check-Non-AWS", "3"),
    row("Health-Check-Option-Non-AWS", "6"),
    row("us-east-1-KMS-Keys", "4", "AWS Key Management Service"),
    row("EUC1-HybridInvocation", "2", "AWS Systems Manager"),
    row("AWS-Automation-StepCount", "1", "AWS Systems Manager"),
  ].map((r) => ({ ...r, day: "2026-04-02" }));
  const data = { ...sample, usage, inventory, ssmSince: "2026-04-16" };
  it("preserves cash and uses the deployed count, not the consolidation scenario", () => {
    expect(buildAwsReport(data, empty)).toMatchObject({
      actualCents: 1600 * 0.92,
      forecastCents: 1679,
      operatingCents: 414,
      singleKeyOperatingCents: 230,
      kmsCents: 276,
    });
    const zero = buildAwsReport(
      { ...data, inventory: { health: { count: 0, features: 0 }, dnssecKeys: 0 } },
      empty,
    );
    expect(zero.operatingCents).toBe(0);
    expect(zero.forecastCents).toBe(zero.actualCents);
  });
  it("keeps historical cash and projects only post-change automation", () => {
    const report = buildAwsReport(
      {
        ...data,
        ssmSince: "2026-04-11",
        usage: [...usage, { ...usage[3]!, day: "2026-04-13", usd: "0.5" }],
      },
      empty,
    );
    expect(report.operatingCents).toBe(690);
    expect(report.forecastCents).toBe(1863);
  });
  it("falls back on incomplete reads and leaves unrelated KMS charges alone", () => {
    const other = { ...usage[2]!, usageType: "eu-west-1-KMS-Keys", usd: "1" };
    const r = buildAwsReport(
      { ...data, usage: [...usage, other], inventory: { ...inventory, health: null } },
      empty,
    );
    expect(r.kmsCents).toBe(460);
    expect(r.warnings.join(" ")).toContain("Route-53");
    expect(r.operatingCents).toBe(2116);
  });
  it("does not charge a partial day twice or project beyond a closed period", () => {
    const r = buildAwsReport(
      { ...data, usage: [...usage, { ...usage[0]!, day: "2026-04-16", usd: "0.05" }] },
      empty,
    );
    expect(r.forecastCents).toBe(1679);
    const closed = buildAwsReport({ ...data, observedAt: "2026-05-02T00:00:00Z" }, empty);
    expect(closed.forecastCents).toBe(closed.actualCents);
  });
});
