import { Worker } from "bullmq";
import { eq } from "drizzle-orm";
import * as v from "valibot";
import { isFinopsSource } from "../lib/finops-sources";
import { suppressDecommissionedFindings, syncAwsInventory } from "../server/aws/sync";
import { applyOwnerSuggestions } from "../server/billing/service";
import { type CertInput, syncCertificates } from "../server/certs/sync";
import { persistCheckResult } from "../server/checks/persist";
import { recordProjectionFailure, recordProjectionSuccess } from "../server/checks/projection";
import { compactCheckResults } from "../server/checks/retention";
import { loadConnectionSecret } from "../server/connections/service";
import { requireConnector } from "../server/connectors/registry";
import type { CheckResult } from "../server/connectors/types";
import { refreshAutoAllocations } from "../server/costs/auto-allocate";
import { ingestAwsCost, needsAwsClose, shouldRefreshAwsCost } from "../server/costs/ingest";
import { periodOf } from "../server/costs/margin";
import { assertEncryptionKey } from "../server/crypto/secrets";
import { db } from "../server/db";
import { assets } from "../server/db/schema/assets";
import { createHealthHandler } from "../server/http/health-handler";
import { checkDependencies } from "../server/http/readiness";

import { CHECKS_QUEUE, type CheckJobData } from "../server/queue/checks.queue";
import { redisConnection } from "../server/queue/connection";
import { writeWorkerHeartbeat } from "../server/queue/heartbeat";
import { MAIL_POLL_QUEUE, type MailPollJobData } from "../server/queue/mail-poll.queue";
import {
  MAINTENANCE_QUEUE,
  type MaintenanceJobData,
  scheduleDataMaintenance,
} from "../server/queue/maintenance.queue";
import { pruneStaleCIs } from "../server/resources/ci";
import { syncAwsResources } from "../server/resources/sync";
import { reconcileSchedulers } from "./reconcile";

// The production workload has only a few dozen schedules. Keeping concurrency
// modest prevents several metadata-heavy connector runs from overlapping and
// retaining hundreds of megabytes without delaying normal one-minute checks.
const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY ?? 4);
const MAIL_POLL_CONCURRENCY = Number(process.env.MAIL_POLL_CONCURRENCY ?? 1);
// Set to "false" to stop the worker from assigning owners on its own.
const BILLING_AUTO_ASSIGN = process.env.BILLING_AUTO_ASSIGN !== "false";
const HARD_TIMEOUT_MS = 90_000;
// Sweep CIs/facets no source has confirmed in this long (a removed host/domain).
const CI_STALE_DAYS = 3;
const PRUNE_CI_EVERY_RUNS = 500;
let checkRuns = 0;

async function runCheck(assetId: string): Promise<void> {
  const asset = await db.query.assets.findFirst({ where: eq(assets.id, assetId) });
  if (!asset?.enabled || !isFinopsSource(asset.connectorId)) return;

  const connector = requireConnector(asset.connectorId);
  let config = v.parse(connector.configSchema, asset.config) as Record<string, unknown>;
  const secrets = asset.connectionId
    ? await loadConnectionSecret(asset.connectionId, asset.connectorId)
    : {};

  const checkNow = new Date();
  let reconcilePreviousCost = false;
  if (asset.connectorId === "aws" && config.pullCost) {
    // AWS Cost Explorer is billed per API call. Refresh cost data once a day.
    let pullCost = false;
    try {
      if (await shouldRefreshAwsCost(checkNow)) {
        reconcilePreviousCost = await needsAwsClose(checkNow);
        // Keep concurrent refreshes and failed imports from repeating paid calls.
        const key = `kataster:aws-usage:${periodOf(checkNow)}`;
        pullCost = (await redisConnection.set(key, "1", "EX", 86400, "NX")) === "OK";
      }
    } catch (error) {
      // Fail closed: a database read problem must never turn into paid API spam.
      console.error("[worker] AWS cost refresh gate failed", (error as Error)?.message);
    }
    config = {
      ...config,
      pullCost,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HARD_TIMEOUT_MS);

  let result: CheckResult;
  try {
    result = await connector.check(asset.target, config, secrets, {
      signal: controller.signal,
      now: checkNow,
      reconcilePreviousCost,
    });
  } catch (error) {
    result = {
      status: "unknown",
      latencyMs: null,
      message: error instanceof Error ? error.message : "check threw",
      raw: {},
    };
  } finally {
    clearTimeout(timer);
  }

  // AWS: reconcile the normalized domain/CloudFront/cert inventory, then drop the
  // heavy per-service lists so they do not bloat every retained history row.
  if (asset.connectorId === "aws") {
    try {
      await syncAwsInventory(asset.id, result.raw);
      const certs = (result.raw.certs as { list?: CertInput[] } | undefined)?.list;
      if (Array.isArray(certs)) await syncCertificates(asset.id, "acm", certs);
      // Project the synced typed inventory (+ SES tenants) into the resources table.
      await syncAwsResources(asset, result.raw);
      // Drop findings for decommissioned domains.
      await suppressDecommissionedFindings(asset.id, result);
      // Optional: roll month-to-date AWS spend into a metered cost pool.
      await ingestAwsCost(result.raw);
      result = recordProjectionSuccess(result, "aws.inventory-and-cost", checkNow);
    } catch (error) {
      console.error("[worker] aws sync failed", asset.id, (error as Error)?.message);
      result = recordProjectionFailure(result, "aws.inventory-and-cost", error, checkNow);
    }
    const cost = result.raw.cost as Record<string, unknown> | undefined;
    if (cost) {
      delete cost.metering;
      delete cost.previousMetering;
    }
    for (const key of ["zones", "registry", "web", "ses", "tenants", "certs"]) {
      const block = result.raw[key] as { list?: unknown } | undefined;
      if (block && "list" in block) delete (block as { list?: unknown }).list;
    }
  }

  // Auto cost allocation: whenever a cost-relevant provider re-syncs, its pools or
  // usage weights may have moved, so refresh the usage-weighted allocations for the
  // current period. Idempotent and preserves manual allocations.
  if (
    asset.connectorId === "aws" ||
    asset.connectorId === "hetzner-cloud" ||
    asset.connectorId === "railway" ||
    asset.connectorId === "managed-host"
  ) {
    try {
      // Close the attribution loop: a resource discovered before its domain or
      // parent got an owner picks that owner up now. High-confidence only; name
      // matches stay a suggestion for the billing page.
      if (BILLING_AUTO_ASSIGN && asset.connectorId !== "managed-host") {
        const applied = await applyOwnerSuggestions({ minConfidence: "high", actor: "worker" });
        for (const a of applied) {
          console.log(`[worker] assigned ${a.resourceName} to ${a.customerName} (${a.reason})`);
        }
      }
      await refreshAutoAllocations(periodOf(new Date()));
      result = recordProjectionSuccess(result, "cost.allocation", checkNow);
    } catch (error) {
      console.error("[worker] auto-allocate failed", asset.id, (error as Error)?.message);
      result = recordProjectionFailure(result, "cost.allocation", error, checkNow);
    }
  }

  await persistCheckResult(assetId, result);
  await writeWorkerHeartbeat().catch(() => {});

  // Periodic sweep of CIs/facets that no source has confirmed recently (a host or
  // domain removed upstream). Runs rarely, off the check cadence.
  checkRuns += 1;
  if (checkRuns % PRUNE_CI_EVERY_RUNS === 0) {
    await pruneStaleCIs(new Date(Date.now() - CI_STALE_DAYS * 86_400_000)).catch((error) =>
      console.error("[worker] prune stale CIs failed", (error as Error)?.message),
    );
  }
}

async function runMailPoll(_assetId: string): Promise<void> {
  // Legacy queued jobs are acknowledged without collecting monitoring data.
}

async function main() {
  assertEncryptionKey();
  await reconcileSchedulers();
  await scheduleDataMaintenance();

  // Liveness beacon: write now and every 15s, so the app can detect a dead worker
  // even when no checks are running.
  await writeWorkerHeartbeat().catch(() => {});
  const heartbeat = setInterval(() => {
    writeWorkerHeartbeat().catch(() => {});
  }, 15_000);
  heartbeat.unref?.();

  const worker = new Worker<CheckJobData>(CHECKS_QUEUE, (job) => runCheck(job.data.assetId), {
    connection: redisConnection,
    concurrency: CONCURRENCY,
  });

  worker.on("failed", (job, err) => {
    console.error("[worker] check failed", job?.data.assetId, err?.message);
  });
  worker.on("ready", () => {
    console.log(`[worker] listening on "${CHECKS_QUEUE}", concurrency=${CONCURRENCY}`);
  });

  const mailWorker = new Worker<MailPollJobData>(
    MAIL_POLL_QUEUE,
    (job) => runMailPoll(job.data.assetId),
    { connection: redisConnection, concurrency: MAIL_POLL_CONCURRENCY },
  );

  mailWorker.on("failed", (job, err) => {
    console.error("[worker] mail poll failed", job?.data.assetId, err?.message);
  });
  mailWorker.on("ready", () => {
    console.log(`[worker] listening on "${MAIL_POLL_QUEUE}", concurrency=${MAIL_POLL_CONCURRENCY}`);
  });

  const maintenanceWorker = new Worker<MaintenanceJobData>(
    MAINTENANCE_QUEUE,
    async (job) => {
      if (job.data.task !== "compact-check-results") return;
      const result = await compactCheckResults();
      console.log(
        `[worker] compacted check history before ${result.cutoff.toISOString()}, removed ${result.deleted} raw row(s)`,
      );
    },
    { connection: redisConnection, concurrency: 1 },
  );
  maintenanceWorker.on("failed", (_job, error) => {
    console.error("[worker] data maintenance failed", error.message);
  });
  maintenanceWorker.on("ready", () => {
    console.log(`[worker] listening on "${MAINTENANCE_QUEUE}", concurrency=1`);
  });

  await Promise.all([
    worker.waitUntilReady(),
    mailWorker.waitUntilReady(),
    maintenanceWorker.waitUntilReady(),
  ]);
  const readiness = createHealthHandler(async () => {
    if (![worker, mailWorker, maintenanceWorker].every((item) => item.isRunning())) {
      throw new Error("Worker is not running");
    }
    await checkDependencies();
  });
  const healthServer = Bun.serve({
    port: Number(process.env.PORT ?? 3000),
    fetch: (request) =>
      new URL(request.url).pathname === "/api/health"
        ? readiness()
        : new Response("Not found", { status: 404 }),
  });

  const shutdown = async () => {
    healthServer.stop();
    clearInterval(heartbeat);
    console.log("[worker] shutting down");
    await Promise.all([worker.close(), mailWorker.close(), maintenanceWorker.close()]);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((error) => {
  console.error("[worker] fatal", error);
  process.exit(1);
});
