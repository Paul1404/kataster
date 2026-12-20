export interface AwsCostInventory {
  health: { count: number; features: number } | null;
  dnssecKeys: number | null;
}

export interface AwsForecastBasis {
  inventory?: AwsCostInventory;
  ssmSince?: string;
}

// Cost Explorer amounts retain their decimal precision until the period is reconciled.
export interface AwsMetering extends AwsForecastBasis {
  period: string;
  observedAt: string;
  estimated: boolean;
  usage: { service: string; usageType: string; usd: string; day?: string }[];
  // Null indicates unavailable registrar detail. An empty list means no records.
  domains:
    | {
        domain: string;
        operation: string;
        billedAt: string;
        usd: string;
        expiresAt: string | null;
      }[]
    | null;
}

export interface AwsDomainTerm {
  domain: string;
  operation: string;
  billedAt: string;
  startPeriod: string;
  months: number;
  amountCents: number;
  estimated: boolean;
}

// All three views describe AWS alone. Only operating costs feed customer margins.
export interface AwsReport extends AwsForecastBasis {
  period: string;
  observedAt: string;
  estimated: boolean;
  usdToEur: number;
  actualUsd: string;
  actualCents: number;
  operatingCents: number;
  singleKeyOperatingCents?: number;
  forecastCents: number | null;
  taxCents: number;
  registrarCents: number;
  healthCheckCents: number;
  dnsCents: number;
  kmsCents: number;
  sharedCents: number;
  domains: (AwsDomainTerm & { shareCents: number })[];
  warnings: string[];
}
