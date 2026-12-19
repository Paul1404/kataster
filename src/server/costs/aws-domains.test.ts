import { expect, it } from "vitest";
import { domainShares } from "./aws-domains";
import type { AwsMetering } from "./aws-model";
import { toEurCents } from "./fx";

const renewal = {
  domain: "example.com",
  billedAt: "2026-12-10T00:00:00Z",
  operation: "RENEW_DOMAIN",
  expiresAt: "2028-01-12T00:00:00Z",
  usd: "10.01",
};
function report(period: string, domains: AwsMetering["domains"]) {
  return domainShares({
    period,
    domains,
    estimated: false,
    usage: [],
    observedAt: "2026-12-20T00:00:00Z",
  });
}

it("retains an early charge and distributes every converted cent only during coverage", () => {
  const december = report("2026-12", [renewal]);
  expect(december.domains).toMatchObject([
    { startPeriod: "2027-01", months: 12, shareCents: 0, estimated: true },
  ]);
  expect(december.warnings.join()).toContain("Geschätzt");
  const shares = Array.from(
    { length: 12 },
    (_, i) =>
      report(`2027-${String(i + 1).padStart(2, "0")}`, [renewal]).domains[0]?.shareCents ?? 0,
  );
  expect(Math.min(...shares)).toBeGreaterThan(0);
  expect(shares.reduce((a, b) => a + b, 0)).toBe(toEurCents(1001, "USD"));
  expect(report("2028-01", [renewal]).domains).toEqual([]);
});

it("uses the shared live expiry once across registration, renewal and repeated pages", () => {
  const registration = {
    ...renewal,
    operation: "REGISTER_DOMAIN",
    billedAt: "2026-01-12T00:00:00Z",
  };
  const bills = [renewal, registration, { ...renewal, domain: "EXAMPLE.COM.", usd: "10.010" }];
  expect(report("2026-12", bills).domains).toMatchObject([
    { months: 12, startPeriod: "2026-01", shareCents: 76 },
    { months: 12, startPeriod: "2027-01", shareCents: 0 },
  ]);
  expect(report("2027-01", bills).domains).toMatchObject([{ operation: "RENEW_DOMAIN" }]);
});

it("distinguishes a registration term from time remaining on transfer", () => {
  const bill = { ...renewal, expiresAt: "2028-12-10T00:00:00Z" };
  expect(report("2026-12", [{ ...bill, operation: "REGISTER_DOMAIN" }]).domains).toMatchObject([
    { months: 24, estimated: true },
  ]);
  for (const operation of ["TRANSFER_IN_DOMAIN", "TRANSFER_ON_RENEW", "RENEW_DOMAIN"]) {
    expect(report("2026-12", [{ ...bill, operation }]).domains).toMatchObject([
      { months: 12, startPeriod: "2027-12", shareCents: 0 },
    ]);
  }
});

it("separates one-time and unknown charges from recurring costs", () => {
  const bills = ["CHANGE_DOMAIN_OWNER", "NEW_FEE"].map((operation) => ({ ...renewal, operation }));
  const result = report("2026-12", bills);
  expect(result.domains).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ months: 1, shareCents: 0, estimated: false }),
      expect.objectContaining({ months: 0, shareCents: 0 }),
    ]),
  );
  expect(result.warnings.join()).toContain("NEW_FEE");
  expect(report("2027-01", bills).domains).toEqual([]);
});

it("uses UTC and carries an estimated term without an expiry", () => {
  const bill = { ...renewal, billedAt: "2027-01-01T00:30:00+01:00", expiresAt: null };
  expect(report("2027-01", [bill]).domains).toMatchObject([
    { startPeriod: "2026-12", months: 12, estimated: true },
  ]);
  expect(report("2026-11", [bill]).domains).toEqual([]);
});

it("distinguishes missing, empty and malformed billing detail", () => {
  expect(report("2026-12", null).warnings).toHaveLength(1);
  expect(report("2026-12", [])).toEqual({ domains: [], warnings: [] });
  expect(report("2026-12", [{ ...renewal, usd: "invalid" }]).warnings).toHaveLength(1);
});

it("retains multi-year coverage beyond the registrar lookback without double counting", () => {
  const bill = { ...renewal, operation: "REGISTER_DOMAIN", expiresAt: "2028-12-10T00:00:00Z" };
  const prior = report("2028-02", [bill]).domains;
  const carried = domainShares(
    {
      period: "2028-03",
      observedAt: "2028-03-10T00:00:00Z",
      estimated: true,
      usage: [],
      domains: [],
    },
    prior,
  );
  expect(carried.domains).toEqual(report("2028-03", [bill]).domains);
  expect(carried.domains).toHaveLength(1);
});
