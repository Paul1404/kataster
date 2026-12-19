import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { loadMarginReport, loadReadiness } from "../billing/service";
import { db, pool } from "../db";
import { costAllocations, providerCosts } from "../db/schema/costs";
import { resources } from "../db/schema/resources";
import type { AwsMetering, AwsReport } from "./aws-model";
import {
  AWS_COST_LABEL,
  AWS_COST_REFRESH_INTERVAL_MS,
  ingestAwsCost,
  isAwsCostRefreshDue,
  needsAwsClose,
  shouldRefreshAwsCost,
  splitDnsCost,
} from "./ingest";
import { effectiveAllocations, periodOf } from "./margin";

describe("isAwsCostRefreshDue", () => {
  const now = new Date("2026-07-21T12:00:00Z");

  it("refreshes when no successful cost ingestion exists", () => {
    expect(isAwsCostRefreshDue(null, now)).toBe(true);
  });

  it("suppresses the paid API call for 24 hours", () => {
    const recent = new Date(now.getTime() - AWS_COST_REFRESH_INTERVAL_MS + 1);
    expect(isAwsCostRefreshDue(recent, now)).toBe(false);
  });

  it("refreshes once the daily interval has elapsed", () => {
    const due = new Date(now.getTime() - AWS_COST_REFRESH_INTERVAL_MS);
    expect(isAwsCostRefreshDue(due, now)).toBe(true);
  });

  it("does not refresh for a future timestamp", () => {
    expect(isAwsCostRefreshDue(new Date("2026-07-22T12:00:00Z"), now)).toBe(false);
  });
});

it("reserves private DNS shares and splits public costs in stable domain order", () => {
  const zones = [{ name: "z.test" }, { name: "A.test." }, { name: "private.test", private: true }];
  for (const list of [zones, [...zones].reverse()]) {
    expect(splitDnsCost({ zones: list, route53Cents: 101 })).toEqual([
      { zone: "a.test", cents: 34 },
      { zone: "z.test", cents: 33 },
    ]);
  }
  expect(splitDnsCost({ zones: [], route53Cents: 101 })).toEqual([]);
});

it("filters obsolete automatic account shares only for the current period", () => {
  const pools = [{ provider: "aws", label: AWS_COST_LABEL, id: "acct" }];
  const rows = [true, false].map((auto) => ({ providerCostId: "acct", auto }));
  expect(effectiveAllocations(periodOf(new Date()), rows, pools)).toEqual([rows[1]]);
  expect(effectiveAllocations("2000-01", rows, pools)).toEqual(rows);
});

it.skipIf(!process.env.KATASTER_AWS_TEST_SOCKET)(
  "reconciles operating pools atomically and preserves explicit shares",
  async () => {
    const socket = process.env.KATASTER_AWS_TEST_SOCKET;
    expect(socket).toMatch(/^\/tmp\/katasteraws\.[a-zA-Z0-9]+$/);
    expect(process.env.DATABASE_URL).toBe(`postgresql:///kataster_aws_test?host=${socket}`);
    const now = new Date();
    const period = periodOf(now);
    const metering: AwsMetering = {
      period,
      observedAt: now.toISOString(),
      estimated: true,
      usage: [
        { service: "Amazon Route 53", usageType: "HostedZone", usd: "1" },
        { service: "Amazon Route 53", usageType: "HealthCheck", usd: "2" },
        { service: "AWS Key Management Service", usageType: "Keys", usd: "1" },
        { service: "Tax", usageType: "Tax", usd: "1" },
      ],
      domains: ["a.test", "missing.test"].map((domain) => ({
        domain,
        operation: "REGISTER_DOMAIN",
        billedAt: now.toISOString(),
        expiresAt: null,
        usd: "12",
      })),
    };
    const zones = { list: [{ name: "A.test.", dnssecEnabled: true }, { name: "missing.test" }] };
    const read = () => db.select().from(providerCosts).orderBy(providerCosts.label);
    try {
      expect(await read()).toHaveLength(0);
      await db.insert(resources).values(
        ["a.test", "manual.test", "extra.test"].map((name) => ({
          id: name,
          externalId: name,
          name,
          type: "domain" as const,
          provider: "aws" as const,
        })),
      );
      await db.insert(providerCosts).values({
        id: "acct",
        provider: "aws",
        period,
        label: AWS_COST_LABEL,
        source: "metered",
        amountCents: 500,
      });
      expect(await shouldRefreshAwsCost(now)).toBe(true);
      await db.insert(costAllocations).values(
        ["manual.test", "extra.test"].map((resourceId) => ({
          period,
          resourceId,
          mode: "weighted" as const,
          providerCostId: "acct",
          weight: 0.25,
          auto: resourceId === "extra.test",
        })),
      );
      const write = () => ingestAwsCost({ cost: { metering }, zones });
      await Promise.all([write(), write()]);
      expect(await shouldRefreshAwsCost(now)).toBe(false);
      const pools = await read();
      expect(pools).toHaveLength(2);
      const report = pools[0]!.metadata.awsReport as AwsReport;
      expect(report.domains).toHaveLength(2);
      expect(pools[1]).toMatchObject({
        label: "Route 53 a.test",
        amountCents: report.dnsCents / 2 + report.domains[0]!.shareCents,
      });
      expect(pools[0]!.amountCents + pools[1]!.amountCents).toBe(report.operatingCents);
      const shares = await db.select().from(costAllocations).orderBy(costAllocations.resourceId);
      expect(shares).toMatchObject([
        { resourceId: "a.test", providerCostId: pools[1]!.id, auto: true },
        { resourceId: "manual.test", providerCostId: "acct", weight: 0.25, auto: false },
      ]);
      expect((await loadMarginReport()).totalCostCents).toBe(report.operatingCents);
      await ingestAwsCost({ cost: { metering: { ...metering, domains: null } }, zones });
      await ingestAwsCost({ cost: { metering } });
      expect((await read()).map((p) => p.amountCents)).toEqual(pools.map((p) => p.amountCents));
      const changed = {
        ...metering,
        domains: null,
        usage: [
          ...metering.usage,
          { service: "Amazon Registrar", usageType: "Route53-Domains", usd: "7" },
        ],
      };
      await ingestAwsCost({ cost: { metering: changed } });
      const fresh = (await loadMarginReport()).awsReport!;
      expect(fresh.actualCents).toBe(report.actualCents + 644);
      expect(fresh.domains).toEqual(report.domains);
      expect(fresh.warnings.join(" ")).toContain("Zonenbestand");
      await write();
      await db.insert(providerCosts).values({
        provider: "aws",
        period,
        label: "Route 53 extra.test",
        source: "fixed",
        amountCents: 1,
      });
      await expect(
        ingestAwsCost({
          cost: { metering },
          zones: { list: [...zones.list, { name: "extra.test" }] },
        }),
      ).rejects.toThrow();
      expect((await read()).slice(0, 2).map((p) => p.amountCents)).toEqual(
        pools.map((p) => p.amountCents),
      );
      const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 4));
      expect(await needsAwsClose(next)).toBe(true);
      const closed = {
        ...metering,
        observedAt: next.toISOString(),
        estimated: false,
        usage: [
          ...metering.usage,
          { service: "Amazon Registrar", usageType: "Route53-Domains", usd: "7" },
        ],
      };
      const later = {
        ...metering,
        period: periodOf(next),
        observedAt: next.toISOString(),
        domains: [],
      };
      await ingestAwsCost({
        cost: { metering: later, previousMetering: closed },
        zones: { list: [] },
      });
      expect(await needsAwsClose(next)).toBe(false);
      const closingReport = (await loadMarginReport(period)).awsReport!;
      expect(closingReport.actualCents).toBe(report.actualCents + 644);
      expect(closingReport.estimated).toBe(false);
      expect((await loadMarginReport(later.period)).awsReport?.actualCents).toBe(
        report.actualCents,
      );
      expect((await read()).find((p) => p.id === pools[1]!.id)?.amountCents).toBeGreaterThan(0);
      await db.delete(costAllocations).where(eq(costAllocations.providerCostId, "acct"));
      expect((await loadReadiness()).uncoveredPools.map((p) => p.label)).toEqual([
        "Route 53 extra.test",
      ]);
    } finally {
      await pool.end();
    }
  },
);
