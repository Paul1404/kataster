import { call } from "@orpc/server";
import { expect, it, vi } from "vitest";
import { db, pool } from "../db";
import { costAllocations } from "../db/schema/costs";
import { customers } from "../db/schema/customers";
import { resourceHistory, resources } from "../db/schema/resources";
import { handleMcpMessage } from "../mcp/server";
import { customersRouter } from "../orpc/routers/customers.router";
import { resourcesRouter } from "../orpc/routers/resources.router";
import { applyOwnerSuggestions, countUnassigned, loadReadiness, loadStatements } from "./service";

vi.mock("../auth", () => ({
  auth: { api: { getSession: async () => ({ user: { id: "operator" }, session: {} }) } },
}));
vi.mock("../checks/persist", () => ({ persistCheckResult: vi.fn() }));
vi.mock("../queue/schedule", () => ({ scheduleAsset: vi.fn() }));

async function mcp(name: string, args: Record<string, unknown> = {}) {
  const response = await handleMcpMessage(
    { id: 1, method: "tools/call", params: { name, arguments: args } },
    { id: null, name: "test", scopes: ["read", "write"] },
  );
  if (!response || !("result" in response)) throw new Error("Missing MCP response");
  const result = response.result as { content: [{ text: string }]; isError?: boolean };
  return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
}

it.skipIf(!process.env.KATASTER_SCOPE_SOCKET)(
  "keeps technical owners historical across customer, billing, worker and MCP operations",
  async () => {
    const socket = process.env.KATASTER_SCOPE_SOCKET;
    expect(socket).toMatch(/^\/tmp\/katscope\.[a-zA-Z0-9]+$/);
    expect(process.env.DATABASE_URL).toBe(`postgresql:///kataster_scope_test?host=${socket}`);
    try {
      expect(await db.select().from(resources)).toHaveLength(0);
      await db.insert(customers).values({ id: "a", name: "Example", kind: "customer_business" });
      const rows = [
        ["domain", "example.test", "a"],
        ["mailbox", "user@example.test", null],
        ["backup", "backup", "a"],
        ["container", "app.example.test", null],
        ["dns_zone", "other.test", "a"],
        ["acm_cert", "cert.example.test", null],
        ["ses_tenant", "retired", null],
      ] as const;
      await db.insert(resources).values(
        rows.map<typeof resources.$inferInsert>(([type, name, ownerCustomerId]) => ({
          id: type,
          type,
          name,
          externalId: name,
          ownerCustomerId,
          provider: "other",
          status: name === "retired" ? "decommissioned" : "active",
        })),
      );
      const period = "2030-01";
      await db.insert(costAllocations).values(
        rows.map<typeof costAllocations.$inferInsert>(([resourceId]) => ({
          resourceId,
          mode: "fixed",
          period,
          amountCents: 100,
        })),
      );
      const context = { headers: new Headers() };
      expect(await countUnassigned()).toBe(1);
      expect(await loadReadiness(period)).toMatchObject({
        unassigned: [{ id: "mailbox" }],
        unassignedCostCents: 100,
      });
      expect(await mcp("list_resources", { unownedOnly: true })).toMatchObject([{ id: "mailbox" }]);
      expect(await mcp("list_customers")).toMatchObject([{ resourceCount: 1 }]);
      expect(await call(customersRouter.list, undefined, { context })).toMatchObject([
        { resourceCount: 1, hasDns: false },
      ]);
      expect(await call(customersRouter.get, { id: "a" }, { context })).toMatchObject({
        resources: [{ id: "domain" }],
      });
      await expect(
        call(
          resourcesRouter.assignOwners,
          { resourceIds: ["mailbox", "container"], customerId: "a" },
          { context },
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(
        await mcp("assign_resource_owner", { resourceIds: ["backup"], customerId: null }),
      ).toContain("Technische Ressourcen");
      expect(await db.select().from(resourceHistory)).toHaveLength(0);
      expect(await applyOwnerSuggestions({ actor: "worker" })).toMatchObject([
        { resourceId: "mailbox", customerId: "a" },
      ]);
      expect(await countUnassigned()).toBe(0);
      expect((await loadStatements(period)).statements).toMatchObject([
        { costCents: 200, freeResourceCount: 0 },
      ]);
      expect(
        (await db.select().from(resources)).find((r) => r.id === "backup")?.ownerCustomerId,
      ).toBe("a");
      expect(await db.select().from(resourceHistory)).toMatchObject([
        { resourceId: "mailbox", actor: "worker" },
      ]);
    } finally {
      await pool.end();
    }
  },
);
