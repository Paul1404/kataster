import { expect, it, vi } from "vitest";
import { FINOPS_SOURCE_IDS } from "../lib/finops-sources";
import { listConnectors } from "../server/connectors/registry";
import { checksQueue } from "../server/queue/checks.queue";
import { mailPollQueue } from "../server/queue/mail-poll.queue";
import { reconcileSchedulers } from "./reconcile";

vi.mock("../server/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: async () =>
          ["aws", "managed-host", "railway", "hetzner-cloud", "mailcow"].map((connectorId) => ({
            id: connectorId,
            connectorId,
            intervalSeconds: 60,
          })),
      }),
    }),
  },
}));
vi.mock("../server/queue/checks.queue", () => ({
  checksQueue: {
    getJobSchedulers: async () => [
      { key: "asset:railway" },
      { key: "asset:aws" },
      { key: "other" },
    ],
    upsertJobScheduler: vi.fn(),
    removeJobScheduler: vi.fn(),
  },
}));
vi.mock("../server/queue/mail-poll.queue", () => ({
  mailPollQueue: {
    getJobSchedulers: async () => [{ key: "mailpoll:mailcow" }],
    removeJobScheduler: vi.fn(),
  },
}));

it("only registers and schedules AWS and managed hosts, even with enabled legacy rows", async () => {
  expect([...FINOPS_SOURCE_IDS].sort()).toEqual(["aws", "managed-host"]);
  expect(
    listConnectors()
      .map((c) => c.id)
      .sort(),
  ).toEqual(["aws", "managed-host"]);
  await reconcileSchedulers();
  expect(checksQueue.upsertJobScheduler).toHaveBeenCalledTimes(2);
  for (const id of FINOPS_SOURCE_IDS)
    expect(checksQueue.upsertJobScheduler).toHaveBeenCalledWith(
      `asset:${id}`,
      { every: 900000 },
      { name: "check", data: { assetId: id } },
    );
  expect(checksQueue.removeJobScheduler).toHaveBeenCalledExactlyOnceWith("asset:railway");
  expect(mailPollQueue.removeJobScheduler).toHaveBeenCalledExactlyOnceWith("mailpoll:mailcow");
});
