import type { Job, JobOptions, JobStatus, Queue } from 'bull';

/** Queue names, one place, so a producer and its consumer cannot drift apart. */
export const QUEUES = {
  NOTIFICATION: 'notification-queue',
  RECONCILE: 'reconcile-queue',
  CRYPTO_BALANCE: 'crypto-balance-queue',
  YELLOW_CARD: 'yellowcard-queue',
} as const;

export const JOBS = {
  NOTIFICATION_DELIVER: 'notification.deliver',
  NOTIFICATION_EMAIL: 'notification.email',
  RECONCILE_WITHDRAWALS: 'withdrawals.reconcile',
  CHECK_WALLET_DEPOSITS: 'wallet-deposits.check',
  CLOSE_RESOLVED_TICKETS: 'support.close-resolved',
  CRYPTO_DEPOSIT_BALANCE_REFRESH: 'crypto.deposit-balance.refresh',
  YELLOW_CARD_CATALOG_SYNC: 'yellowcard.catalog.sync',
  EXCHANGE_RATES_SYNC: 'exchange-rates.sync',
} as const;

export type EnsureQueueJobResult =
  | 'enqueued'
  | 'exists'
  | 'retried'
  | 'completed';

/**
 * What ensureQueueJob does when a job with the same id has already COMPLETED (only reachable while the queue still holds
 * it, i.e. removeOnComplete is not `true`):
 * - `skip`: the work already ran; at-least-once producers must not run it twice.
 * - `refire`: the caller has just read state that says the work is still due.
 */
export type CompletedJobPolicy = 'skip' | 'refire';

/** The slice of a Bull queue ensureQueueJob needs (and a test can fake). */
export type EnsureQueueJobQueue = Pick<Queue, 'getJob' | 'add'>;

type EnsureJobState = JobStatus | 'stuck';

/**
 * Bull's getState checks its lists one by one, so a job moving between two of them can read as 'stuck' for an instant.
 * Read once more before treating it as truly stuck.
 */
async function readJobState(job: Job): Promise<EnsureJobState> {
  const state = await job.getState();
  return state === 'stuck' ? job.getState() : state;
}

async function replaceJob(
  queue: EnsureQueueJobQueue,
  existing: Job,
  name: string,
  data: object,
  jobId: string,
  opts: Omit<JobOptions, 'jobId'>,
): Promise<'enqueued'> {
  // remove() throws if the job is locked (active): that propagates, and the caller's next pass sees 'exists'.
  await existing.remove();
  // A concurrent caller may re-add first; Bull's add is then a no-op on the same jobId, so the job exists once.
  await queue.add(name, data, { ...opts, jobId });
  return 'enqueued';
}

/**
 * Enqueues by stable jobId, so the same work is never queued twice, and recovers the cases where a plain `queue.add`
 * with that id silently does nothing because Bull still holds the old job (Waysdrop's bull-job.ts):
 *
 * | existing job               | result    | action                       |
 * |----------------------------|-----------|------------------------------|
 * | none                       | enqueued  | add                          |
 * | waiting/active/delayed/    | exists    | nothing: it will run         |
 * |   paused                   |           |                              |
 * | failed (kept by removeOnFail) | retried | retry it (original data)    |
 * | completed, `skip`          | completed | nothing: it already ran      |
 * | completed, `refire`        | enqueued  | remove and add               |
 * | stuck (in no list)         | enqueued  | remove and add               |
 *
 * O(1) Redis round trips (at most 4).
 */
export async function ensureQueueJob(
  queue: EnsureQueueJobQueue,
  name: string,
  data: object,
  jobId: string,
  opts: Omit<JobOptions, 'jobId'> = {},
  ifCompleted: CompletedJobPolicy = 'skip',
): Promise<EnsureQueueJobResult> {
  const existing = await queue.getJob(jobId);
  if (!existing) {
    await queue.add(name, data, { ...opts, jobId });
    return 'enqueued';
  }

  const state = await readJobState(existing);
  switch (state) {
    case 'waiting':
    case 'active':
    case 'delayed':
    case 'paused':
      return 'exists';

    case 'failed':
      try {
        await existing.retry();
        return 'retried';
      } catch (error) {
        // Another caller retried it between our read and our retry: it is live again, which is what we wanted.
        const now = await readJobState(existing);
        if (now === 'waiting' || now === 'active' || now === 'delayed') {
          return 'exists';
        }
        throw error;
      }

    case 'completed':
      if (ifCompleted === 'skip') return 'completed';
      return replaceJob(queue, existing, name, data, jobId, opts);

    case 'stuck':
      return replaceJob(queue, existing, name, data, jobId, opts);

    default: {
      const unreachable: never = state;
      throw new Error(
        `ensureQueueJob: unknown job state ${String(unreachable)}`,
      );
    }
  }
}
