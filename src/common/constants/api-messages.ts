export const API_MESSAGES = {
  OTP_EMAIL_ACK:
    'If an account with this email exists, you will receive an OTP  code.',
  INVALID_VERIFICATION_CODE:
    'The verification code is invalid or has expired.',
  INVALID_CREDENTIALS: 'Invalid credentials.',
  UNABLE_TO_SIGN_IN: 'Unable to sign in. Please try again later.',
  ACCOUNT_OPEN: 'This account is open. Sign in as usual.',
  SUPPORT_SESSION_ONLY: 'You can only use support right now.',
  ACCOUNT_DELETED:
    'This account does not exist or has been deleted.',
  ACCOUNT_DELETE_SUCCESS: 'Your account has been deleted successfully.',
  PASSWORD_UPDATED: 'Your password has been updated.',
  PIN_UPDATED: 'Your PIN has been updated.',
  SIGNED_OUT: 'You have been signed out successfully.',
  DEVICE_SIGNED_OUT: 'The selected device has been signed out successfully.',
  ALL_DEVICES_SIGNED_OUT: 'You have been signed out from all devices.',
  NEW_DEVICE_WITHDRAW_LOCKED:
    'Withdrawals are unavailable for the first 12 hours after signing in on a new device.',
  NEW_DEVICE_WITHDRAW_LOCKED_FUNCTION: (timeRemaining: string) =>
    `Withdrawals are locked on new devices. Please try again in ${timeRemaining}.`,
  PIN_RESET_WITHDRAW_LOCKED: (timeRemaining: string) =>
    `Withdrawals are locked after a PIN reset. Please try again in ${timeRemaining}.`,
  PASSWORD_CHANGED: 'Your password has been changed successfully.',
  PIN_CREATED: 'Your PIN has been set successfully.',
  NO_PIN_SET: 'No PIN is set for this account.',
  PIN_CHANGED: 'Your PIN has been changed successfully.',
  DELIVERY_FAILED:
    'We could not send a verification code right now. Please try again later.',
  SIGNIN_OTP_SENT:
    'If an account with this email exists, you will receive an OTP  code.',
  SIGNUP_SUCCESS:
    'Your account has been created successfully. Sign in to continue.',
  PHONE_OTP_SENT: 'Verification code sent to your phone number.',
  PHONE_VERIFIED: 'Phone number verified successfully.',
  FUNDS_LOCKED: 'Your funds are currently locked',
  PLATFORM_MAINTENANCE:
    'TenCoinx is currently undergoing maintenance. Please try again later.',
  PLATFORM_FEATURE_DISABLED: {
    fiatWithdrawalsEnabled: 'Fiat withdrawals are temporarily disabled.',
    cryptoWithdrawalsEnabled: 'Crypto withdrawals are temporarily disabled.',
    fiatDepositsEnabled: 'Fiat deposits are temporarily disabled.',
    fiatSendEnabled: 'Sending money is temporarily disabled.',
    cryptoDepositsEnabled: 'Crypto deposits are temporarily disabled.',
    tradingEnabled: 'Trading is temporarily disabled.',
    cardsEnabled: 'Card services are temporarily disabled.',
  },
  PROFILE_FEATURE_RESTRICTED: {
    fiatWithdrawalsEnabled: 'Fiat withdrawals have been restricted on your account. Contact support for details.',
    cryptoWithdrawalsEnabled: 'Crypto withdrawals have been restricted on your account. Contact support for details.',
    fiatDepositsEnabled: 'Fiat deposits have been restricted on your account. Contact support for details.',
    fiatSendEnabled: 'Sending money has been restricted on your account. Contact support for details.',
    cryptoDepositsEnabled: 'Crypto deposits have been restricted on your account. Contact support for details.',
    tradingEnabled: 'Trading has been restricted on your account. Contact support for details.',
  },
  WITHDRAWAL_RATE_LIMITED: (timeRemaining: string) =>
    `You can only make one withdrawal every 2 minutes. Please try again in ${timeRemaining}.`,
} as const;
