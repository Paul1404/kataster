import type { AwsMetering, AwsReport } from "./aws-model";
import { toEurCents } from "./fx";

type Bill = NonNullable<AwsMetering["domains"]>[number];

const recurring = new Set([
  "REGISTER_DOMAIN",
  "RENEW_DOMAIN",
  "TRANSFER_IN_DOMAIN",
  "TRANSFER_ON_RENEW",
]);
const once = new Set([
  "DELETE_DOMAIN",
  "UPDATE_DOMAIN_CONTACT",
  "UPDATE_NAMESERVER",
  "CHANGE_PRIVACY_PROTECTION",
  "DOMAIN_LOCK",
  "ENABLE_AUTORENEW",
  "DISABLE_AUTORENEW",
  "ADD_DNSSEC",
  "REMOVE_DNSSEC",
  "EXPIRE_DOMAIN",
  "TRANSFER_OUT_DOMAIN",
  "CHANGE_DOMAIN_OWNER",
  "PUSH_DOMAIN",
  "INTERNAL_TRANSFER_OUT_DOMAIN",
  "INTERNAL_TRANSFER_IN_DOMAIN",
  "RELEASE_TO_GANDI",
  "RESTORE_DOMAIN",
]);

function month(date: string) {
  const d = new Date(date);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
}

function period(index: number) {
  return new Date(Date.UTC(Math.floor(index / 12), index % 12)).toISOString().slice(0, 7);
}

// ListDomains supplies today's expiry, which can be identical on several bills.
// Walk backwards so each extension consumes its own year only once.
function coverageEnds(bills: Bill[]) {
  const ends = new Map<string, number>();
  return bills.map(({ domain, operation, expiresAt, billedAt }) => {
    if (!recurring.has(operation)) return undefined;
    const billed = month(billedAt);
    const expiry = expiresAt ? month(expiresAt) : Number.NaN;
    const end = Math.min(ends.get(domain) ?? Infinity, expiry > billed ? expiry : Infinity);
    if (!Number.isFinite(end) || end <= billed) return undefined;
    ends.set(domain, operation === "REGISTER_DOMAIN" ? billed : Math.max(billed, end - 12));
    return end;
  });
}

export function domainShares(
  metering: AwsMetering,
  prior: AwsReport["domains"] = [],
): Pick<AwsReport, "domains" | "warnings"> {
  const domains: AwsReport["domains"] = [];
  const warnings = new Set<string>();
  if (!metering.domains) warnings.add("Die Abrechnungsdaten für AWS-Domains fehlen.");

  const current = month(metering.period);
  const unique = new Map<string, Bill>();
  for (const bill of metering.domains ?? []) {
    const domain = bill.domain.toLowerCase().replace(/\.$/, "");
    const time = Date.parse(bill.billedAt);
    const price = Number(bill.usd);
    if (
      !domain ||
      !Number.isFinite(time) ||
      !bill.usd.trim() ||
      !Number.isFinite(price) ||
      price < 0
    ) {
      warnings.add("Eine ungültige AWS-Domainbuchung konnte nicht zugeordnet werden.");
      continue;
    }
    const key = JSON.stringify([domain, bill.operation, time, price]);
    if (!unique.has(key) || bill.expiresAt) unique.set(key, { ...bill, domain });
  }
  const bills = [...unique.values()].sort(
    (a, b) => Date.parse(b.billedAt) - Date.parse(a.billedAt),
  );
  const ends = coverageEnds(bills);
  const previousEnd = new Map<string, number>();
  for (const [i, bill] of [...bills.entries()].reverse()) {
    const { domain, operation, billedAt, usd } = bill;
    const billed = month(billedAt);
    if (billed > current) continue;
    const amountCents = toEurCents(Math.round(Number(usd) * 100), "USD");
    let start = billed;
    let months = once.has(operation) ? 1 : 0;
    if (recurring.has(operation)) {
      months = 12;
      const end = ends[i];
      if (operation === "REGISTER_DOMAIN") {
        // Only registration has a known start. A transfer may retain an existing term.
        if (end && (end - billed) % 12 === 0) months = end - billed;
      } else {
        start = Math.max(billed, previousEnd.get(domain) ?? billed, end ? end - 12 : billed);
      }
      previousEnd.set(domain, start + months);
    }
    const offset = current - start;
    const active = months >= 12 && offset >= 0 && offset < months;
    if (!active && billed !== current) continue;
    if (!months)
      warnings.add(
        `${domain}: Für die AWS-Gebühr „${operation}“ ist keine Laufzeit bekannt. Sie bleibt im Monatsanteil unberücksichtigt.`,
      );
    if (months >= 12)
      warnings.add(
        `${domain}: AWS nennt in der Abrechnung keine Laufzeit. Geschätzt sind ${months} Monate ab ${period(start)}.`,
      );
    // Assign indivisible cents to the earliest covered months.
    const shareCents = active
      ? Math.floor(amountCents / months) + Number(offset < amountCents % months)
      : 0;
    domains.push({
      domain,
      operation,
      billedAt,
      startPeriod: period(start),
      months,
      amountCents,
      estimated: months !== 1,
      shareCents,
    });
  }
  // A multi-year term can outlive the registrar query window. Carry the original
  // EUR amount so a later exchange-rate change cannot alter the remaining cents.
  for (const term of prior) {
    const offset = current - month(term.startPeriod);
    if (term.months < 12 || offset < 0 || offset >= term.months) continue;
    if (metering.domains && month(term.billedAt) >= current - 14) continue;
    if (
      domains.some(
        (d) =>
          d.domain === term.domain &&
          d.operation === term.operation &&
          d.billedAt === term.billedAt,
      )
    )
      continue;
    domains.push({
      ...term,
      shareCents:
        Math.floor(term.amountCents / term.months) +
        Number(offset < term.amountCents % term.months),
    });
  }
  return { domains, warnings: [...warnings] };
}
