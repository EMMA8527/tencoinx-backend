import type { Logger } from '@nestjs/common';
import { redactForLog } from './text.util';

/**
 * Runs follow-up work after money has moved. A failure here is logged, not thrown: reporting an error for a transfer that
 * went through makes the customer send it again.
 */
export async function bestEffort(
  logger: Logger,
  label: string,
  work: () => Promise<unknown>,
): Promise<void> {
  try {
    await work();
  } catch (error) {
    logger.error(`${label} failed: ${redactForLog(error)}`);
  }
}
