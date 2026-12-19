import { awsConnector } from "./aws/aws.connector";
import { managedHostConnector } from "./managed-host/managed-host.connector";
import type { AnyConnector } from "./types";

const connectorList: AnyConnector[] = [managedHostConnector, awsConnector];

export const connectorRegistry: Map<string, AnyConnector> = new Map(
  connectorList.map((c) => [c.id, c]),
);

export function getConnector(id: string): AnyConnector | undefined {
  return connectorRegistry.get(id);
}

export function requireConnector(id: string): AnyConnector {
  const connector = connectorRegistry.get(id);
  if (!connector) {
    throw new Error(`Unknown connector: ${id}`);
  }
  return connector;
}

export function listConnectors(): AnyConnector[] {
  return [...connectorRegistry.values()];
}
