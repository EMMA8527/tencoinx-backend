export type DepositMethodKey = 'bank_transfer' | 'mobile_money';
export type WithdrawMethodKey = 'bank_transfer' | 'mobile_money';
export type RecipientSearchKey = 'username' | 'email' | 'phone' | 'uid';
export type RequestMethodKey = 'username' | 'share_link' | 'qr_code';

export const VIP_TIER_LABELS: Record<number, string> = {
  1: 'Bronze',
  2: 'Silver',
  3: 'Gold',
  4: 'Platinum',
  5: 'Diamond',
};

export const DEPOSIT_METHODS: Record<
  DepositMethodKey,
  {
    label: string;
    estArrival: string;
    feeLabel: string;
    feePercent: number;
  }
> = {
  bank_transfer: {
    label: 'Bank Transfer',
    estArrival: '5–30 minutes',
    feeLabel: 'FREE',
    feePercent: 0,
  },
  mobile_money: {
    label: 'Mobile Money',
    estArrival: '1–5 minutes',
    feeLabel: 'FREE',
    feePercent: 0,
  }
};

export const WITHDRAW_METHODS: Record<
  WithdrawMethodKey,
  {
    label: string;
    estArrival: string;
  }
> = {
  bank_transfer: {
    label: 'Bank Transfer',
    estArrival: '1–24 hours',
  },
  mobile_money: {
    label: 'Mobile Money',
    estArrival: '1–15 minutes',
  },
};

export const NOTIFICATION_TYPE_LABELS: Record<string, string> = {
  WITHDRAW: 'Withdrawal',
  DEPOSIT_BANK_TRANSFER: 'Bank deposit',
  MOBILE_MONEY_WITHDRAW: 'Mobile money withdrawal',
  GENERAL: 'General',
  SYSTEM: 'System',
};

export const PLATFORM_FEE_PERCENT = 0.3;

/** Platform fee charged on member-to-member sends. 0 keeps TCX-to-TCX transfers free. */
export const SEND_PLATFORM_FEE_PERCENT = 0;

/** Hours a newly registered device must wait before initiating a withdrawal. */
export const NEW_DEVICE_WITHDRAW_LOCK_HOURS = 12;

/** D-030: hours money may not leave the account after a forgotten PIN is reset. */
export const PIN_RESET_WITHDRAW_LOCK_HOURS = 12;
