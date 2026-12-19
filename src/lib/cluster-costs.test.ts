import { expect, it } from "vitest";
import { readPlan } from "./cluster-costs";
import { compareProviders, inventoryViews, manualProviders } from "./infrastructure";

const hosts = [{ id: "cluster" }, { id: "one" }, { id: "two" }];
const draft = {
  clusterId: "cluster",
  storage: "1,01",
  nodes: [
    { resourceId: "one", server: "10", network: "0" },
    { resourceId: "two", server: "10.01", network: "1,10" },
  ],
};
it("adds gross server and network charges per node and image storage once", () => {
  expect(readPlan(draft, hosts)).toEqual({
    total: 2212,
    plan: {
      clusterId: "cluster",
      imageStorageCents: 101,
      nodes: [
        { resourceId: "one", serverCents: 1000, networkCents: 0 },
        { resourceId: "two", serverCents: 1001, networkCents: 110 },
      ],
    },
  });
});
it("requires distinct active hosts and explicit amounts within the database range", () => {
  for (const storage of ["", "-2", "1.234", "1,0x", "1e4", "21474836,47"])
    expect(readPlan({ ...draft, storage }, hosts)).toBeNull();
  for (const clusterId of ["one", "unknown"])
    expect(readPlan({ ...draft, clusterId }, hosts)).toBeNull();
  expect(readPlan({ ...draft, nodes: [] }, hosts)).toBeNull();
  expect(readPlan({ ...draft, nodes: [...draft.nodes, ...draft.nodes] }, hosts)).toBeNull();
});
it("keeps historical providers filterable without offering them for new pools", () => {
  expect(["railway", "aws", "contabo"].sort(compareProviders)).toEqual([
    "contabo",
    "aws",
    "railway",
  ]);
  expect(manualProviders).toEqual(["contabo", "aws", "other"]);
  expect(inventoryViews.map((v) => v.search)).toEqual([
    { type: "host" },
    { type: "container" },
    { provider: "aws" },
  ]);
});
