import type { MissingWalletDeposit } from '@prisma/client';

const UNREADABLE = 'unreadable:';

/** What stands in for the id of a deposit the company listed without one. The same item always gets the same. */
export const placeholderId = (fingerprint: string): string =>
  `${UNREADABLE}${fingerprint}`;

/** `last_result` of a deposit without an id that two admins closed (B328), and what it becomes once one from before is credited. */
export const CLOSED_WITHOUT_ID = 'closed-by-staff';
export const CREDITED_AFTER_CLOSING =
  'one-from-before-was-credited-after-it-was-closed';

/** Whether the company gave this deposit an id. Without one there is nothing to fetch, so no look can ever settle it. */
export const hasProviderId = ({
  providerTransactionId,
}: Pick<MissingWalletDeposit, 'providerTransactionId'>): boolean =>
  !providerTransactionId.startsWith(UNREADABLE);
