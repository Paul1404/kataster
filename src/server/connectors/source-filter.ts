import { and, eq, inArray } from "drizzle-orm";
import { FINOPS_SOURCE_IDS } from "../../lib/finops-sources";
import { assets } from "../db/schema/assets";

export const supportedSource = inArray(assets.connectorId, [...FINOPS_SOURCE_IDS]);
export const enabledSource = and(supportedSource, eq(assets.enabled, true));
