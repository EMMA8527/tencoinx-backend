import { Logger } from '@nestjs/common';
import { OnQueueActive, OnQueueCompleted, OnQueueFailed } from '@nestjs/bull';
import type { Job } from 'bull';
import { redactForLog } from '../utils/text.util';

/**
 * Lifecycle logging for every Bull consumer (Waysdrop's BaseQueueConsumer, without Sentry, which this backend does not
 * initialise). Logs the queue, job name, id and attempt; never the payload, even though ours hold ids only.
 */
export abstract class BaseQueueConsumer {
  protected abstract readonly logger: Logger;
  protected abstract readonly queueName: string;

  /** High-volume jobs whose start and finish are not worth a line each; failures are always logged. */
  protected readonly quietJobNames: ReadonlySet<string> = new Set();

  @OnQueueActive()
  onQueueActive(job: Job) {
    if (this.quietJobNames.has(job.name)) return;
    this.logger.log(
      `Queue job started (${this.queueName}): ${job.name} id=${String(job.id)} attempt=${job.attemptsMade + 1}`,
    );
  }

  @OnQueueCompleted()
  onQueueCompleted(job: Job) {
    if (this.quietJobNames.has(job.name)) return;
    const duration = job.processedOn ? Date.now() - job.processedOn : 0;
    this.logger.log(
      `Queue job completed (${this.queueName}): ${job.name} id=${String(job.id)} in ${duration}ms`,
    );
  }

  @OnQueueFailed()
  onQueueFailed(job: Job, error: Error) {
    const attempts = job.opts.attempts ?? 1;
    const final = job.attemptsMade >= attempts;
    const line = `Queue job failed (${this.queueName}): ${job.name} id=${String(job.id)} attempt=${job.attemptsMade}/${attempts}${final ? ' (giving up)' : ''}: ${redactForLog(error)}`;
    if (final) {
      this.logger.error(line, error.stack);
    } else {
      this.logger.warn(line);
    }
  }
}
