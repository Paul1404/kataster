import { checksQueue } from "./checks.queue";
import { mailPollQueue } from "./mail-poll.queue";

const MIN_INTERVAL_SECONDS = 900;

/** Create or update the repeatable check job for an asset (idempotent by id). */
export async function scheduleAsset(assetId: string, intervalSeconds: number): Promise<void> {
  const every = Math.max(intervalSeconds, MIN_INTERVAL_SECONDS) * 1000;
  await checksQueue.upsertJobScheduler(
    `asset:${assetId}`,
    { every },
    { name: "check", data: { assetId } },
  );
}

/** Remove an asset's repeatable check job. Safe if none exists. */
export async function unscheduleAsset(assetId: string): Promise<void> {
  await checksQueue.removeJobScheduler(`asset:${assetId}`);
}

/** Remove a mailcow asset's mail-poll job. Safe if none exists. */
export async function unscheduleMailPoll(assetId: string): Promise<void> {
  await mailPollQueue.removeJobScheduler(`mailpoll:${assetId}`);
}
