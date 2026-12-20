import * as v from "valibot";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckContext } from "../types";

// --- Mock the AWS SDK clients. Each Command carries a tag; each client's
// send() routes on that tag and returns canned data. ---

const sendImpls: Record<string, (input: any) => any> = {};
function cmd(tag: string) {
  return class {
    input: any;
    __tag = tag;
    constructor(input: any) {
      this.input = input;
    }
  };
}
function client() {
  return class {
    async send(command: any) {
      const impl = sendImpls[command.__tag];
      if (!impl) throw new Error(`no mock for ${command.__tag}`);
      return impl(command.input);
    }
  };
}

vi.mock("@aws-sdk/client-route-53", () => ({
  Route53Client: client(),
  ListHealthChecksCommand: cmd("ListHealthChecks"),
  ListHostedZonesCommand: cmd("ListHostedZones"),
  ListResourceRecordSetsCommand: cmd("ListResourceRecordSets"),
  GetDNSSECCommand: cmd("GetDNSSEC"),
}));
vi.mock("@aws-sdk/client-route-53-domains", () => ({
  Route53DomainsClient: client(),
  ViewBillingCommand: cmd("ViewBilling"),
  ListDomainsCommand: cmd("ListDomains"),
}));
vi.mock("@aws-sdk/client-cost-explorer", () => ({
  CostExplorerClient: client(),
  GetCostAndUsageCommand: cmd("GetCostAndUsage"),
}));
vi.mock("@aws-sdk/client-cloudfront", () => ({
  CloudFrontClient: client(),
  ListDistributionsCommand: cmd("ListDistributions"),
}));
vi.mock("@aws-sdk/client-sesv2", () => ({
  SESv2Client: client(),
  ListEmailIdentitiesCommand: cmd("ListEmailIdentities"),
  ListTenantsCommand: cmd("ListTenants"),
}));
vi.mock("@aws-sdk/client-acm", () => ({
  ACMClient: client(),
  ListCertificatesCommand: cmd("ListCertificates"),
}));

// Avoid real DNS lookups; return the zone's own NS so delegation matches.
vi.mock("node:dns/promises", () => ({ resolveNs: vi.fn(async () => ["ns-1.awsdns.com."]) }));

const { awsConnector } = await import("./aws.connector");

const ctx: CheckContext = {
  signal: new AbortController().signal,
  now: new Date("2026-06-28T00:00:00Z"),
};
const secrets = { accessKeyId: "k", secretAccessKey: "s", region: "us-east-1" };
// Tenants default off here so the many single-service tests don't each need a
// ListTenants mock; the dedicated tenants test opts in.
const cfg = (over: Record<string, unknown> = {}) =>
  v.parse(awsConnector.configSchema, { checkDnssec: false, pullTenants: false, ...over }) as any;

function setMocks(m: Partial<Record<string, (input: any) => any>>) {
  for (const k of Object.keys(sendImpls)) delete sendImpls[k];
  Object.assign(sendImpls, m);
}

afterEach(() => {
  for (const k of Object.keys(sendImpls)) delete sendImpls[k];
});

const HEALTHY_ZONE = {
  ListHostedZones: () => ({
    HostedZones: [{ Id: "/hostedzone/Z1", Name: "example.com.", Config: { PrivateZone: false } }],
  }),
  ListResourceRecordSets: () => ({
    ResourceRecordSets: [
      {
        Name: "example.com.",
        Type: "NS",
        TTL: 3600,
        ResourceRecords: [{ Value: "ns-1.awsdns.com." }],
      },
      { Name: "example.com.", Type: "SOA", TTL: 900, ResourceRecords: [{ Value: "ns-1." }] },
      { Name: "example.com.", Type: "A", TTL: 300, ResourceRecords: [{ Value: "1.2.3.4" }] },
    ],
  }),
};

describe("awsConnector", () => {
  it("keeps TTL advisories separate from incomplete inventory reads", async () => {
    const dns = cfg({ pullWeb: false, pullRegistry: false, pullSes: false, pullCerts: false });
    const zone = HEALTHY_ZONE.ListResourceRecordSets();
    zone.ResourceRecordSets[2]!.TTL = 30;
    setMocks({ ...HEALTHY_ZONE, ListResourceRecordSets: () => zone });
    const complete = await awsConnector.check("*", dns, secrets, ctx);
    expect(complete.status).toBe("up");
    expect(complete.raw.findings).toContainEqual(expect.objectContaining({ code: "ttl_too_low" }));
    setMocks({ ListHostedZones: HEALTHY_ZONE.ListHostedZones });
    const partial = await awsConnector.check("*", dns, secrets, ctx);
    expect(partial.status).toBe("degraded");
    expect(partial.message).toContain("Unvollständige DNS-Abfragen");
    expect(partial.raw.findings).toContainEqual(
      expect.objectContaining({ code: "record_scan_failed" }),
    );
  });

  it("is healthy when every service returns clean data", async () => {
    setMocks({
      ...HEALTHY_ZONE,
      ListDomains: () => ({
        Domains: [
          {
            DomainName: "example.com",
            Expiry: new Date("2028-01-01"),
            AutoRenew: true,
            TransferLock: true,
          },
        ],
      }),
      ListDistributions: () => ({ DistributionList: { Items: [] } }),
      ListEmailIdentities: () => ({
        EmailIdentities: [
          {
            IdentityName: "example.com",
            IdentityType: "DOMAIN",
            VerificationStatus: "SUCCESS",
            SendingEnabled: true,
          },
        ],
      }),
      ListCertificates: () => ({ CertificateSummaryList: [] }),
    });
    const r = await awsConnector.check("*", cfg(), secrets, ctx);
    expect(r.status).toBe("up");
    const raw = r.raw as any;
    expect(raw.zones.count).toBe(1);
    expect(raw.registry.count).toBe(1);
    expect(raw.ses.list[0].name).toBe("example.com");
  });

  it("flags a domain expiring within 30 days and auto-renew off", async () => {
    setMocks({
      ListDomains: () => ({
        Domains: [
          {
            DomainName: "soon.com",
            Expiry: new Date("2026-07-10"),
            AutoRenew: false,
            TransferLock: false,
          },
        ],
      }),
    });
    const r = await awsConnector.check(
      "*",
      cfg({ pullDns: false, pullWeb: false, pullSes: false, pullCerts: false }),
      secrets,
      ctx,
    );
    expect(r.status).toBe("up");
    const codes = (r.raw as any).findings.map((f: any) => f.code);
    expect(codes).toContain("registry_expiring");
    expect(codes).toContain("registry_autorenew_off");
  });

  it("infers a CloudFront redirect from an s3-website origin", async () => {
    setMocks({
      ListDistributions: () => ({
        DistributionList: {
          Items: [
            {
              Id: "E1",
              Enabled: true,
              Status: "Deployed",
              Aliases: { Items: ["redir.com"] },
              Origins: { Items: [{ DomainName: "bucket.s3-website-eu.amazonaws.com" }] },
            },
          ],
        },
      }),
    });
    const r = await awsConnector.check(
      "*",
      cfg({ pullDns: false, pullRegistry: false, pullSes: false, pullCerts: false }),
      secrets,
      ctx,
    );
    expect((r.raw as any).web.list[0].behavior).toBe("redirect");
  });

  it("collects ACM certs and flags imminent expiry", async () => {
    setMocks({
      ListCertificates: () => ({
        CertificateSummaryList: [
          {
            DomainName: "Soon.com.",
            NotAfter: new Date("2026-07-05"),
            SubjectAlternativeNameSummaries: ["soon.com", "www.soon.com"],
            Status: "ISSUED",
          },
        ],
      }),
    });
    const r = await awsConnector.check(
      "*",
      cfg({ pullDns: false, pullRegistry: false, pullWeb: false, pullSes: false }),
      secrets,
      ctx,
    );
    const raw = r.raw as any;
    expect(raw.certs.list[0].commonName).toBe("soon.com");
    expect(r.status).toBe("up");
    expect(raw.findings.map((f: any) => f.code)).toContain("cert_expiring");
  });

  it("degrades (not down) when one service fails but others succeed", async () => {
    setMocks({
      ...HEALTHY_ZONE,
      ListDomains: () => {
        throw new Error("AccessDenied");
      },
      ListDistributions: () => ({ DistributionList: { Items: [] } }),
      ListEmailIdentities: () => ({ EmailIdentities: [] }),
    });
    const r = await awsConnector.check("*", cfg(), secrets, ctx);
    expect(r.status).toBe("degraded");
    expect((r.raw as any).registry).toBeUndefined();
    expect((r.raw as any).zones.count).toBe(1);
  });

  it("collects SES tenants when enabled", async () => {
    setMocks({
      ListTenants: () => ({
        Tenants: [
          {
            TenantName: "Tenant-Kulturzentrum-Musterhausen",
            TenantId: "tn-abc",
            TenantArn: "arn:aws:ses:eu-central-1:1:tenant/Tenant-Kulturzentrum-Musterhausen/tn-abc",
          },
        ],
      }),
    });
    const r = await awsConnector.check(
      "*",
      cfg({
        pullDns: false,
        pullRegistry: false,
        pullWeb: false,
        pullSes: false,
        pullCerts: false,
        pullTenants: true,
      }),
      secrets,
      ctx,
    );
    const raw = r.raw as any;
    expect(raw.tenants.count).toBe(1);
    expect(raw.tenants.list[0].name).toBe("Tenant-Kulturzentrum-Musterhausen");
    expect(raw.tenants.list[0].id).toBe("tn-abc");
  });

  it("is down when every enabled service fails (bad credentials)", async () => {
    setMocks({
      ListHostedZones: () => {
        throw new Error("InvalidClientTokenId");
      },
      ListDomains: () => {
        throw new Error("InvalidClientTokenId");
      },
    });
    const r = await awsConnector.check(
      "*",
      cfg({ pullWeb: false, pullSes: false, pullCerts: false }),
      secrets,
      ctx,
    );
    expect(r.status).toBe("down");
  });
});

describe("AWS billing", () => {
  const check = (
    options: {
      forecastInventory?: boolean;
      ssmSince?: string;
      reconcilePreviousCost?: boolean;
      pullCost?: boolean;
      pullRegistry?: boolean;
    } = {},
    now = ctx.now,
  ) =>
    awsConnector.check(
      "*",
      cfg({
        pullWeb: false,
        pullRegistry: false,
        pullSes: false,
        pullCerts: false,
        pullDns: false,
        pullCost: true,
        ...options,
      }),
      secrets,
      { ...ctx, now, reconcilePreviousCost: options.reconcilePreviousCost },
    );
  const group = (service: string, usageType: string, Amount: string) => ({
    Keys: [service, usageType],
    Metrics: { UnblendedCost: { Amount, Unit: "USD" } },
  });
  const charge = {
    DomainName: "EXAMPLE.ORG.",
    Operation: "RENEW_DOMAIN",
    BillDate: ctx.now,
    Price: 12,
    InvoiceId: "private",
  };
  const TimePeriod = { Start: "2026-06-28", End: "2026-06-29" };
  const empty = { ResultsByTime: [{ TimePeriod, Groups: [], Estimated: false }] };

  it("counts paginated health options and unique signing keys without retaining identifiers", async () => {
    setMocks({
      GetCostAndUsage: () => empty,
      ViewBilling: () => ({ BillingRecords: [] }),
      ListHealthChecks: ({ Marker }) =>
        Marker
          ? { HealthChecks: [{ HealthCheckConfig: { Type: "TCP" } }] }
          : {
              IsTruncated: true,
              NextMarker: "next",
              HealthChecks: [
                {
                  HealthCheckConfig: {
                    Type: "HTTPS_STR_MATCH",
                    RequestInterval: 10,
                    MeasureLatency: true,
                  },
                },
              ],
            },
      ListHostedZones: ({ Marker }) =>
        Marker
          ? { HostedZones: [{ Id: "B" }] }
          : { HostedZones: [{ Id: "A" }], IsTruncated: true, NextMarker: "more" },
      GetDNSSEC: () => ({
        Status: { ServeSignature: "SIGNING" },
        KeySigningKeys: [{ KmsArn: "shared" }],
      }),
    });
    const report = await check({ forecastInventory: true, ssmSince: "2026-06-22" });
    expect(report.raw.cost).toMatchObject({
      metering: {
        ssmSince: "2026-06-22",
        inventory: { health: { count: 2, features: 4 }, dnssecKeys: 1 },
      },
    });
    expect(JSON.stringify(report.raw.cost)).not.toContain("shared");
  });

  it("does not mistake an unavailable inventory for retired resources", async () => {
    setMocks({ GetCostAndUsage: () => empty, ViewBilling: () => ({ BillingRecords: [] }) });
    const report = await check({ forecastInventory: true, ssmSince: "2026-05-01" });
    expect(report.raw.cost).toMatchObject({
      metering: { inventory: { health: null, dnssecKeys: null } },
    });
    expect(JSON.stringify(report.raw.cost)).not.toContain("ssmSince");
  });

  it("sums exact usage across pages before rounding and enriches registrar history", async () => {
    const ce = vi.fn(({ NextPageToken }) =>
      NextPageToken
        ? {
            ResultsByTime: [
              {
                TimePeriod,
                Estimated: true,
                Groups: [group("Tax", "", "0.004"), group("DNS", "", "-3.00")],
              },
            ],
          }
        : {
            ResultsByTime: [
              {
                TimePeriod: { Start: "2026-06-27" },
                Estimated: false,
                Groups: [group("DNS", "Zone", "1.00400000000000001")],
              },
            ],
            NextPageToken: "next",
          },
    );
    const billing = vi.fn(({ Marker }) =>
      Marker ? { BillingRecords: [charge] } : { BillingRecords: [], NextPageMarker: "more" },
    );
    setMocks({
      GetCostAndUsage: ce,
      ViewBilling: billing,
      ListDomains: () => ({
        Domains: [{ DomainName: "example.org", Expiry: new Date("2027-06-28") }],
      }),
    });
    const result = await check({ pullRegistry: true });
    expect(ce.mock.calls.map(([input]) => input)).toEqual(
      [undefined, "next"].map((NextPageToken) => ({
        NextPageToken,
        TimePeriod: { Start: "2026-06-01", End: "2026-06-29" },
        Granularity: "DAILY",
        Metrics: ["UnblendedCost"],
        GroupBy: [
          { Type: "DIMENSION", Key: "SERVICE" },
          { Type: "DIMENSION", Key: "USAGE_TYPE" },
        ],
      })),
    );
    expect(billing).toHaveBeenNthCalledWith(2, {
      Start: new Date("2025-04-01"),
      End: ctx.now,
      Marker: "more",
      MaxItems: 100,
    });
    expect((result.raw as any).cost).toEqual({
      period: "2026-06",
      currency: "USD",
      amountCents: -199,
      byService: { Tax: 0, DNS: -200 },
      metering: {
        period: "2026-06",
        observedAt: ctx.now.toISOString(),
        estimated: true,
        usage: [
          { day: "2026-06-27", service: "DNS", usageType: "Zone", usd: "1.00400000000000001" },
          { day: "2026-06-28", service: "Tax", usageType: "", usd: "0.004" },
          { day: "2026-06-28", service: "DNS", usageType: "", usd: "-3.00" },
        ],
        domains: [
          {
            domain: "example.org",
            operation: "RENEW_DOMAIN",
            billedAt: ctx.now.toISOString(),
            usd: "12",
            expiresAt: "2027-06-28T00:00:00.000Z",
          },
        ],
      },
    });
  });

  it("separates daily usage, totals and estimates across a UTC year boundary", async () => {
    const now = new Date("2027-01-01T23:59:59Z");
    const ce = vi.fn(() => ({
      ResultsByTime: [
        {
          TimePeriod: { Start: "2026-12-31" },
          Estimated: false,
          Groups: [group("DNS", "Zone", "9")],
        },
        {
          TimePeriod: { Start: "2027-01-01" },
          Estimated: true,
          Groups: [group("DNS", "Zone", "0.25")],
        },
      ],
    }));
    const billing = vi.fn(() => ({ BillingRecords: [charge] }));
    setMocks({ GetCostAndUsage: ce, ViewBilling: billing });
    const result = await check({ reconcilePreviousCost: true }, now);
    expect(ce).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        Granularity: "DAILY",
        TimePeriod: { Start: "2026-12-01", End: "2027-01-02" },
      }),
    );
    expect(billing).toHaveBeenCalledTimes(1);
    const cost = (result.raw as any).cost;
    expect(cost).toMatchObject({
      period: "2027-01",
      amountCents: 25,
      byService: { DNS: 25 },
      metering: { period: "2027-01", estimated: true, usage: [{ day: "2027-01-01", usd: "0.25" }] },
      previousMetering: {
        period: "2026-12",
        estimated: false,
        usage: [{ day: "2026-12-31", usd: "9" }],
      },
    });
    expect(cost.previousMetering.domains).toEqual(cost.metering.domains);
    expect(cost.metering.domains).toHaveLength(1);
  });

  it.each([undefined, "2026-05-31", "2026-06-29", "2026-06-00"])(
    "rejects missing or out-of-range day %s",
    async (Start) => {
      setMocks({
        GetCostAndUsage: () => ({ ResultsByTime: [{ TimePeriod: { Start }, Groups: [] }] }),
      });
      expect((await check()).raw).not.toHaveProperty("cost");
    },
  );

  it("does not invent an empty prior period when only current data arrives", async () => {
    setMocks({ GetCostAndUsage: () => empty, ViewBilling: () => ({ BillingRecords: [] }) });
    const result = await check({ reconcilePreviousCost: true });
    expect(result.raw).toHaveProperty("cost.metering");
    expect(result.raw).not.toHaveProperty("cost.previousMetering");
  });

  it("skips both paid reads when gated and distinguishes empty results", async () => {
    const ce = vi.fn(() => empty);
    const billing = vi.fn(() => ({ BillingRecords: [] }));
    setMocks({ GetCostAndUsage: ce, ViewBilling: billing });
    await check({ pullCost: false });
    expect(ce).not.toHaveBeenCalled();
    expect(billing).not.toHaveBeenCalled();
    expect((await check()).raw).toMatchObject({
      cost: { amountCents: 0, metering: { domains: [], usage: [], estimated: false } },
    });
  });

  it("discards incomplete registrar pages independently", async () => {
    setMocks({
      GetCostAndUsage: () => empty,
      ViewBilling: ({ Marker }) => {
        if (Marker) throw new Error("private");
        return { BillingRecords: [charge], NextPageMarker: "more" };
      },
    });
    const result = await check();
    expect(result.raw).toMatchObject({ cost: { metering: { domains: null } } });
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it.each(["error", "cycle", "invalid"])(
    "rejects incomplete account totals on %s",
    async (mode) => {
      setMocks({
        GetCostAndUsage: ({ NextPageToken }) => {
          if (NextPageToken && mode === "error") throw new Error("private");
          if (NextPageToken && mode === "invalid")
            return { ResultsByTime: [{ TimePeriod, Groups: [group("DNS", "Zone", "1x")] }] };
          return { ...empty, NextPageToken: "again" };
        },
      });
      const result = await check();
      expect(result.status).toBe("down");
      expect(result.raw).not.toHaveProperty("cost");
      expect(JSON.stringify(result)).not.toContain("private");
    },
  );
});
