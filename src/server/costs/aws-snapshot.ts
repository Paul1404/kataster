import * as v from "valibot";
import type { AwsReport } from "./aws-model";

const cents = v.pipe(v.number(), v.integer());
const reportSchema = v.object({
  inventory: v.optional(
    v.object({
      health: v.nullable(v.object({ count: cents, features: cents })),
      dnssecKeys: v.nullable(cents),
    }),
  ),
  ssmSince: v.optional(v.pipe(v.string(), v.isoDate())),
  period: v.string(),
  observedAt: v.pipe(v.string(), v.isoTimestamp()),
  estimated: v.boolean(),
  usdToEur: v.number(),
  actualUsd: v.string(),
  actualCents: cents,
  operatingCents: cents,
  singleKeyOperatingCents: v.optional(cents),
  forecastCents: v.nullable(cents),
  taxCents: cents,
  registrarCents: cents,
  healthCheckCents: cents,
  dnsCents: cents,
  kmsCents: cents,
  sharedCents: cents,
  domains: v.array(
    v.object({
      domain: v.string(),
      operation: v.string(),
      billedAt: v.string(),
      startPeriod: v.string(),
      months: cents,
      amountCents: cents,
      estimated: v.boolean(),
      shareCents: cents,
    }),
  ),
  warnings: v.array(v.string()),
});

export function readAwsReport(
  period: string,
  pools: { provider: string; metadata: Record<string, unknown> }[],
): AwsReport | null {
  const snapshot = pools.find((p) => p.provider === "aws" && p.metadata.awsReport)?.metadata
    .awsReport;
  if (!snapshot) return null;
  const parsed = v.safeParse(reportSchema, snapshot);
  return parsed.success && parsed.output.period === period ? parsed.output : null;
}
