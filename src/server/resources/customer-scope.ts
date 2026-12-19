import { and, eq, inArray, sql } from "drizzle-orm";
import { CUSTOMER_RESOURCE_TYPES } from "../../lib/customer-scope";
import { resources } from "../db/schema/resources";

export const activeCustomerResource = and(
  eq(resources.status, "active"),
  inArray(resources.type, CUSTOMER_RESOURCE_TYPES),
);

export const customerResourceCount = sql<number>`(
  select count(*)::int from ${resources}
  where ${resources.ownerCustomerId} = "customers"."id" and ${activeCustomerResource}
)`;
