import { expect, it } from "vitest";
import { groupNamespaces, vertexSearch } from "./vertex";

it("accepts only Kubernetes namespace labels in Vertex links", () => {
  for (const namespace of ["a", "web-1", "1".repeat(63)])
    expect(vertexSearch({ namespace, other: true })).toEqual({ namespace });
  for (const namespace of [undefined, [], "", "a".repeat(64), "-a", "a-", "a.b", "A", "a/b"])
    expect(vertexSearch({ namespace })).toEqual({});
});
it("keeps all controllers of a namespace together", () => {
  const a = { namespace: "web", name: "api" },
    b = { namespace: "mail", name: "api" },
    c = { namespace: "web", name: "worker" };
  expect(groupNamespaces([a, b, c])).toEqual([
    ["mail", [b]],
    ["web", [a, c]],
  ]);
});
