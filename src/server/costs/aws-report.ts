import type { AwsMetering, AwsReport } from "./aws-model";
import { USD_TO_EUR } from "./fx";

type Usage = AwsMetering["usage"][number];

function category({ service, usageType }: Usage) {
  const type = usageType.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (/^tax$/i.test(service) || type === "tax") return "tax";
  if (/registrar|route 53 domains/i.test(service)) return "registrar";
  if (/credit|refund|upfront|onetime|setupfee|purchase/.test(type)) return "once";
  if (service === "Amazon Route 53") {
    if (/domain|registration|renewal|transferin/.test(type)) return "registrar";
    if (type.includes("healthcheck")) return "health";
    if (type.endsWith("hostedzone") || type.endsWith("hostedzones")) return "zone";
    if (/dnsqueries|^(standard|latency|geo|weighted)?queries$/.test(type)) return "query";
  }
  if (service === "AWS Key Management Service" && /keys?|requests?|hours?/.test(type)) return "kms";
  if (/systems manager/i.test(service) && /hybridinvocations?|stepcount|stepduration/.test(type))
    return "variable";
  if (/dynamodb/i.test(service) && /(read|write)(capacity|request)units?/.test(type))
    return "variable";
  // Unknown charges stay at their booked amount unless the meter identifies usage.
  return /hours?|requests?|bytes|gbmo|timedstorage|messagesent|recipients|datatransfer/.test(type)
    ? "variable"
    : "fixed";
}

function decimal(units: bigint, places: number) {
  const digits = units
    .toString()
    .replace("-", "")
    .padStart(places + 1, "0");
  if (!places) return units.toString();
  const fraction = digits.slice(-places).replace(/0+$/, "");
  return (units < 0n ? "-" : "") + digits.slice(0, -places) + (fraction ? `.${fraction}` : "");
}

export function buildAwsReport(
  metering: AwsMetering,
  coverage: { domains: AwsReport["domains"]; warnings: string[] },
): AwsReport {
  const { period, observedAt, estimated, usage } = metering;
  const warnings = [...coverage.warnings];
  const start = Date.parse(`${period}-01T00:00:00Z`);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  const days = (end.getTime() - start) / 86400000;
  const elapsed = Math.min(days, Math.floor((Date.parse(observedAt) - start) / 86400000));
  const today = new Date(observedAt).toISOString().slice(0, 10);
  const forecastable = elapsed >= 3 && usage.some((row) => !row.day || row.day < today);
  const observed = BigInt(forecastable ? elapsed : days);
  const remaining = BigInt(days) - observed;
  if (!forecastable)
    warnings.push("Für eine Prognose fehlen Kostendaten oder drei vollständige Kalendertage.");
  if (estimated || elapsed < days)
    warnings.push(
      "AWS kann Kosten verzögert melden. Die Hochrechnung nutzt vollständige UTC-Tage.",
    );
  if (metering.domains === null)
    warnings.push(
      "Abrechnungsdetails des Registrars fehlen. Die Betriebskosten enthalten nur bekannte Domainanteile.",
    );

  // Sum signed decimal strings at a common precision before any currency rounding.
  const places = usage.reduce((n, row) => Math.max(n, row.usd.split(".")[1]?.length ?? 0), 6);
  const scale = 10n ** BigInt(places);
  const totals = {
    tax: 0n,
    registrar: 0n,
    health: 0n,
    zone: 0n,
    query: 0n,
    kms: 0n,
    variable: 0n,
    fixed: 0n,
  };
  const meters = new Map<
    string,
    {
      kind: "query" | "health" | "kms" | "variable";
      completed: bigint;
      partial: bigint;
      baselineDays: number;
    }
  >();
  const { inventory, ssmSince } = metering;
  const checks = inventory?.health;
  const keyCount = inventory?.dnssecKeys;
  if (inventory && !checks)
    warnings.push(
      "Route-53-Prüfungen nicht vollständig erfasst. Die Schätzung folgt dem bisherigen Verbrauch.",
    );
  if (inventory && keyCount == null)
    warnings.push(
      "DNSSEC-Schlüssel nicht vollständig erfasst. Die Schätzung folgt dem bisherigen KMS-Verbrauch.",
    );
  const ssmDays = ssmSince ? elapsed - (Date.parse(ssmSince) - start) / 86400000 : 0;
  if (ssmSince && ssmDays < 3)
    warnings.push(
      "Seit der SSM-Umstellung sind noch keine drei vollen Tage vergangen. Nur bereits gemeldeter SSM-Verbrauch ist berücksichtigt.",
    );
  const partial = { health: 0n, kms: 0n };
  let actual = 0n;
  let positive = 0n;
  let health = 0n;
  for (const row of usage) {
    if (!/^[+-]?\d+(\.\d+)?$/.test(row.usd)) throw new Error("Ungültiger AWS-Kostenbetrag.");
    const [whole, fraction = ""] = row.usd.split(".");
    const amount = BigInt(whole + fraction.padEnd(places, "0"));
    actual += amount;
    const kind = category(row);
    if (kind === "health") health += amount;
    if (kind !== "tax" && amount > 0n) positive += amount;
    if (kind === "once" || (amount < 0n && kind !== "tax" && kind !== "registrar")) continue;
    // Retired meters remain in expenditure. Only the current inventory determines future charges.
    if (kind === "health" && checks && row.usageType.endsWith("Non-AWS")) {
      if (row.day === today) partial.health += amount;
      continue;
    }
    if (kind === "kms" && keyCount != null && row.usageType === "us-east-1-KMS-Keys") {
      if (row.day === today) partial.kms += amount;
      continue;
    }
    const resetSsm =
      row.service === "AWS Systems Manager" &&
      /HybridInvocation|Automation-(StepCount|ScriptDuration|StepDuration)/i.test(row.usageType);
    if (ssmSince && row.day && resetSsm) {
      if (row.day < ssmSince) continue;
      if (ssmDays < 3) {
        totals.fixed += amount;
        continue;
      }
    }
    if (kind === "query" || kind === "health" || kind === "kms" || kind === "variable") {
      const key = JSON.stringify([row.service, row.usageType]);
      const meter = meters.get(key) ?? {
        kind,
        completed: 0n,
        partial: 0n,
        baselineDays: ssmSince && row.day && resetSsm ? ssmDays : 0,
      };
      if (row.day && row.day >= today) meter.partial += amount;
      else meter.completed += amount;
      meters.set(key, meter);
    } else totals[kind] += amount;
  }

  // Variable totals use observed days as their denominator. Today's bookings
  // consume only today's expected spend for the same meter, never future days.
  let extra = 0n;
  // Standard Route 53 non-AWS endpoint prices and customer-managed KMS key storage.
  // Never apply them to KMS requests, other regions or the prior month's cash.
  function addInventory(kind: "health" | "kms", cents: number) {
    const monthly = (BigInt(cents) * scale) / 100n;
    totals[kind] += monthly * observed;
    if (remaining > 0n) {
      const day = BigInt(days);
      const booked = partial[kind] * day;
      // biome-ignore lint/complexity/useMathMinMax: Math.min cannot compare BigInt values.
      const future = monthly * remaining - (booked > monthly ? monthly : booked);
      if (future > 0n) extra += (future * observed) / BigInt(days);
    }
  }
  if (checks) addInventory("health", checks.count * 75 + checks.features * 200);
  if (keyCount != null) addInventory("kms", keyCount * 100);
  for (const { kind, completed, partial, baselineDays } of meters.values()) {
    if (baselineDays) {
      const rate = completed / BigInt(baselineDays);
      const future =
        remaining > 0n ? rate * (remaining - 1n) + (partial < rate ? rate - partial : 0n) : 0n;
      extra += future * observed;
      totals[kind] += rate * BigInt(days) * observed;
      continue;
    }
    const bookedToday = partial * observed;
    // biome-ignore lint/complexity/useMathMinMax: Math.min cannot compare BigInt values.
    const covered = bookedToday < completed ? bookedToday : completed;
    const additional = remaining > 0n ? completed * remaining - covered : 0n;
    extra += additional;
    totals[kind] += completed * observed + bookedToday + additional;
  }

  // Keep the FX, day and tax ratios exact through the final cent boundary.
  const rate = USD_TO_EUR.toString();
  const fx = BigInt(rate.replace(".", "")) * 100n;
  const divisor = scale * 10n ** BigInt(rate.split(".")[1]?.length ?? 0);

  const variable = totals.query + totals.health + totals.kms + totals.variable;
  const hasTaxRate = positive > 0n && totals.tax > 0n;
  const base = hasTaxRate ? positive : 1n;
  const gross = hasTaxRate ? positive + totals.tax : 1n;
  function round(value: bigint, denominator: bigint) {
    // Match Math.round, including ties towards positive infinity on credits.
    const half = denominator / 2n;
    return Number((value + (value < 0n ? -half + 1n : half)) / denominator);
  }
  const eur = (units: bigint) => round(units * fx, divisor);
  if (hasTaxRate)
    warnings.push(
      "Für Betriebskosten inklusive Domainanteilen und zusätzlichen Verbrauch gilt geschätzt derselbe Steuersatz wie für die positiven Nettokosten.",
    );
  else if (totals.tax !== 0n)
    warnings.push(
      "Aus den Buchungen lässt sich kein positiver Steuersatz für die Betriebskosten ableiten.",
    );

  const domainCents = coverage.domains.reduce((sum, term) => sum + term.shareCents, 0);
  const denominator = divisor * observed;
  const net =
    ((totals.zone + totals.fixed) * observed + variable) * fx + BigInt(domainCents) * denominator;
  const operatingCents = round(net * gross, denominator * base);
  // Round cumulative boundaries so two fractional shares cannot overdraw the pool.
  const dns = totals.zone * observed + totals.query;
  const dnsCents = round(dns * fx, denominator);
  const kmsCents = round((dns + totals.kms) * fx, denominator) - dnsCents;
  const actualCents = eur(actual);
  const forecastCents = forecastable
    ? round((actual * observed * base + extra * gross) * fx, denominator * base)
    : null;

  return {
    period,
    observedAt,
    estimated,
    usdToEur: USD_TO_EUR,
    ...(inventory ? { inventory } : {}),
    ...(ssmSince ? { ssmSince } : {}),
    actualUsd: decimal(actual, places),
    actualCents,
    operatingCents,
    ...(keyCount && keyCount > 1
      ? {
          singleKeyOperatingCents: round(
            (net - BigInt(keyCount - 1) * scale * fx * observed) * gross,
            denominator * base,
          ),
        }
      : {}),
    forecastCents,
    taxCents: eur(totals.tax),
    registrarCents: eur(totals.registrar),
    healthCheckCents: eur(health),
    dnsCents,
    kmsCents,
    sharedCents: operatingCents - domainCents - dnsCents - kmsCents,
    domains: coverage.domains,
    warnings,
  };
}
