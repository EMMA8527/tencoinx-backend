
export const PayTxType = {
  DEPOSIT: 'DEPOSIT',
  WITHDRAW: 'WITHDRAW',
  SEND: 'SEND',
  RECEIVE: 'RECEIVE',
} as const;
export type PayTxType = (typeof PayTxType)[keyof typeof PayTxType];

export const PayTxStatus = {
  PENDING: 'PENDING',
  PROCESSING: 'PROCESSING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
} as const;

export type PayTxStatus = (typeof PayTxStatus)[keyof typeof PayTxStatus];

export const PayTxMethod = {
  BANK_TRANSFER: 'BANK_TRANSFER',
  MOBILE_MONEY: 'MOBILE_MONEY',
  TCX_USER: 'TCX_USER',
} as const;
export type PayTxMethod = (typeof PayTxMethod)[keyof typeof PayTxMethod];

export const MoneyReqStatus = {
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  DECLINED: 'DECLINED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED',
} as const;
export type MoneyReqStatus = (typeof MoneyReqStatus)[keyof typeof MoneyReqStatus];

export const MoneyReqMethod = {
  USERNAME: 'USERNAME',
  SHARE_LINK: 'SHARE_LINK',
  QR_CODE: 'QR_CODE',
} as const;
export type MoneyReqMethod = (typeof MoneyReqMethod)[keyof typeof MoneyReqMethod];

/** Mirrors Prisma `NotificationType` enum — use this instead of importing from @prisma/client */
export const PayNotificationType = {
  WITHDRAW: 'WITHDRAW',
  DEPOSIT_BANK_TRANSFER: 'DEPOSIT_BANK_TRANSFER',
  MOBILE_MONEY_WITHDRAW: 'MOBILE_MONEY_WITHDRAW',
  GENERAL: 'GENERAL',
  SYSTEM: 'SYSTEM',
} as const;
export type PayNotificationType =
  (typeof PayNotificationType)[keyof typeof PayNotificationType];
