import type { Logger } from '@nestjs/common';
import type { Queue } from 'bull';
import { redactForLog } from '../utils/text.util';
import { settleWithin } from '../utils/timeout.util';

/** Scheduling talks to Redis; past this it is given up and logged, and the next boot schedules it. */
const SCHEDULE_TIMEOUT_MS = 10_000;

export interface RepeatableJob {
  readonly queue: Queue;
  /** Also the jobId, so every instance registers the same one. */
  readonly name: string;
  readonly everyMs: number;
  /** For the logs, e.g. "withdrawal reconciliation". */
  readonly label: string;
  readonly logger: Logger;
}

/**
 * Registers a job that Bull runs every `everyMs`, once per tick however many instances register it. Resolves once that has
 * finished, failed or timed out; never rejects. Bull's calls wait for Redis rather than fail, so never await this on boot.
 */
export async function scheduleRepeatableJob(job: RepeatableJob): Promise<void> {
  const { label, logger } = job;
  const failed = (error: unknown) =>
    // Loud: nothing runs the job until a later boot schedules it.
    logger.error(`Could not schedule ${label}: ${redactForLog(error)}`);

  const outcome = await settleWithin(register(job), SCHEDULE_TIMEOUT_MS).catch(
    (error: unknown) => {
      failed(error);
      return null;
    },
  );
  if (outcome && !outcome.settled) {
    logger.error(
      `Scheduling ${label} timed out after ${SCHEDULE_TIMEOUT_MS}ms (Redis unreachable?); it is still pending`,
    );
    outcome.late.then(() => logger.warn(`Scheduled ${label} late`), failed);
  }
}

async function register(job: RepeatableJob): Promise<void> {
  const { queue, name, everyMs, label, logger } = job;
  // A changed interval would otherwise leave the old schedule running next to the new one.
  for (const repeatable of await queue.getRepeatableJobs()) {
    if (repeatable.name === name && Number(repeatable.every) !== everyMs) {
      await queue.removeRepeatableByKey(repeatable.key);
    }
  }
  await queue.add(name, {}, { repeat: { every: everyMs }, jobId: name });
  logger.log(`Scheduled ${label} every ${Math.round(everyMs / 60_000)} min`);
}
