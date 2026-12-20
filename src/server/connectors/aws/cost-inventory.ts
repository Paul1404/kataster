import {
  GetDNSSECCommand,
  ListHealthChecksCommand,
  ListHostedZonesCommand,
  type Route53Client,
} from "@aws-sdk/client-route-53";
import type { AwsCostInventory } from "../../costs/aws-model";

// The operator opts into non-AWS endpoint pricing and DNSSEC-only key storage
// in us-east-1. Retain counts, never endpoint details or key identifiers.
export async function costInventory(
  client: Route53Client,
  signal: AbortSignal,
): Promise<AwsCostInventory> {
  const options = { abortSignal: signal };
  async function checks() {
    let count = 0;
    let features = 0;
    let marker: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await client.send(new ListHealthChecksCommand({ Marker: marker }), options);
      if (!page.HealthChecks) return null;
      for (const check of page.HealthChecks) {
        const config = check.HealthCheckConfig;
        if (
          !config?.Type ||
          !["HTTP", "HTTPS", "TCP", "HTTP_STR_MATCH", "HTTPS_STR_MATCH"].includes(config.Type)
        )
          return null;
        count++;
        features +=
          Number(config.Type.startsWith("HTTPS")) +
          Number(config.Type.endsWith("_STR_MATCH")) +
          Number(config.RequestInterval === 10) +
          Number(!!config.MeasureLatency);
      }
      if (!page.IsTruncated) break;
      marker = page.NextMarker;
      if (!marker || seen.has(marker)) return null;
      seen.add(marker);
    } while (marker);
    return { count, features };
  }
  async function keys() {
    const arns = new Set<string>();
    const seen = new Set<string>();
    let marker: string | undefined;
    do {
      const page = await client.send(new ListHostedZonesCommand({ Marker: marker }), options);
      if (!page.HostedZones) return null;
      for (const zone of page.HostedZones) {
        if (zone.Config?.PrivateZone) continue;
        if (!zone.Id) return null;
        const dns = await client.send(
          new GetDNSSECCommand({ HostedZoneId: zone.Id.split("/").pop() }),
          options,
        );
        if (
          !dns.KeySigningKeys ||
          !["SIGNING", "NOT_SIGNING"].includes(dns.Status?.ServeSignature ?? "")
        )
          return null;
        for (const key of dns.KeySigningKeys) {
          if (!key.KmsArn) return null;
          arns.add(key.KmsArn);
        }
      }
      if (!page.IsTruncated) break;
      marker = page.NextMarker;
      if (!marker || seen.has(marker)) return null;
      seen.add(marker);
    } while (marker);
    return arns.size;
  }
  const [health, dnssecKeys] = await Promise.all([
    checks().catch(() => null),
    keys().catch(() => null),
  ]);
  signal.throwIfAborted();
  return { health, dnssecKeys };
}
