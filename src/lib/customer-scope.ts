import type { ResourceTypeValue } from "../server/resources/map";

export const CUSTOMER_RESOURCE_TYPES = [
  "domain",
  "registered_domain",
  "mailbox",
  "mail_domain",
  "ses_tenant",
] as const satisfies readonly ResourceTypeValue[];

const customerTypes = new Set<string>(CUSTOMER_RESOURCE_TYPES);

export function isCustomerResource(type: string): boolean {
  return customerTypes.has(type);
}
