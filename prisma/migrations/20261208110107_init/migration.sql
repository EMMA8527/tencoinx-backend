-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "UserType" AS ENUM ('PERSONAL', 'BUSINESS');

-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'FROZEN');

-- CreateEnum
CREATE TYPE "KycStatus" AS ENUM ('PENDING', 'VERIFIED', 'FAILED');

-- CreateEnum
CREATE TYPE "SessionStatus" AS ENUM ('ACTIVE', 'EXPIRED', 'REVOKED');

-- CreateEnum
CREATE TYPE "SessionAuthMethod" AS ENUM ('OTP', 'PIN');

-- CreateEnum
CREATE TYPE "PaymentMethodType" AS ENUM ('BANK_TRANSFER', 'MOBILE_MONEY', 'CARD', 'CRYPTO');

-- CreateEnum
CREATE TYPE "BeneficiaryType" AS ENUM ('BANK', 'MOBILE_MONEY', 'TCX_USER');

-- CreateEnum
CREATE TYPE "AddressBookEntryType" AS ENUM ('CRYPTO', 'FIAT_BANK_TRANSFER', 'FIAT_MOBILE_MONEY', 'TCX_USER');

-- CreateEnum
CREATE TYPE "VirtualAccountStatus" AS ENUM ('ACTIVE', 'FROZEN');

-- CreateEnum
CREATE TYPE "GenericStatus" AS ENUM ('ACTIVE', 'REMOVED');

-- CreateEnum
CREATE TYPE "TransactionType" AS ENUM ('DEPOSIT', 'WITHDRAW', 'SEND', 'RECEIVE', 'BUY_CRYPTO', 'SELL_CRYPTO');

-- CreateEnum
CREATE TYPE "TransactionStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CryptoSaleState" AS ENUM ('SENDING', 'CRYPTO_SENT', 'QUIDAX_RECEIVED', 'NEEDS_ATTENTION', 'PAID_OUT', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "TradeProviderId" AS ENUM ('QUIDAX', 'YELLOW_CARD');

-- CreateEnum
CREATE TYPE "TradeDirection" AS ENUM ('BUY', 'SELL');

-- CreateEnum
CREATE TYPE "LaunchCheck" AS ENUM ('SMS_DELIVERY', 'IDENTITY_FLOW', 'REFUND_ROUTE', 'LIVE_TRADE');

-- CreateEnum
CREATE TYPE "TransactionMethod" AS ENUM ('BANK_TRANSFER', 'MOBILE_MONEY', 'TCX_USER');

-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('WITHDRAW', 'DEPOSIT_BANK_TRANSFER', 'MOBILE_MONEY_WITHDRAW', 'GENERAL', 'SYSTEM');

-- CreateEnum
CREATE TYPE "UnmatchedDepositReason" AS ENUM ('UNKNOWN_CUSTOMER', 'CURRENCY_MISMATCH', 'UNSUPPORTED_PAYMENT_TYPE', 'SETTLED_AMOUNT_MISSING', 'SETTLED_AMOUNT_INVALID', 'AMOUNT_PRECISION', 'ACCOUNT_CLOSED', 'CHAIN_MISMATCH', 'CHAIN_AMBIGUOUS', 'CHAIN_UNRESOLVED', 'RECORD_CONFLICT', 'SETTLED_CONFLICT');

-- CreateEnum
CREATE TYPE "UnmatchedDepositStatus" AS ENUM ('NEEDS_REVIEW', 'RESOLVED');

-- CreateEnum
CREATE TYPE "PendingChargeStatus" AS ENUM ('OPEN', 'CREDITED', 'PARKED', 'FAILED', 'NEEDS_REVIEW');

-- CreateEnum
CREATE TYPE "AdminStatus" AS ENUM ('INVITED', 'ACTIVE', 'DISABLED');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "uid" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "phone_verified" BOOLEAN NOT NULL DEFAULT false,
    "password_hash" TEXT,
    "full_name" TEXT NOT NULL,
    "first_name" TEXT NOT NULL,
    "last_name" TEXT NOT NULL,
    "other_name" TEXT,
    "username" TEXT,
    "username_changed_at" TIMESTAMPTZ,
    "terms_version" TEXT,
    "terms_accepted_at" TIMESTAMPTZ,
    "privacy_version" TEXT,
    "privacy_accepted_at" TIMESTAMPTZ,
    "user_type" "UserType" NOT NULL DEFAULT 'PERSONAL',
    "account_status" "AccountStatus" NOT NULL DEFAULT 'ACTIVE',
    "funds_locked" BOOLEAN NOT NULL DEFAULT false,
    "fingerprint" BOOLEAN NOT NULL DEFAULT false,
    "two_factor_auth" BOOLEAN NOT NULL DEFAULT false,
    "two_factor_secret" TEXT,
    "open_x_user_id" TEXT,
    "wallet_ref_id" TEXT NOT NULL,
    "pin_hash" TEXT,
    "pin_created_at" TIMESTAMPTZ,
    "pin_reset_at" TIMESTAMPTZ,
    "pin_sign_in_locked_at" TIMESTAMPTZ,
    "deleted_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_active_at" TIMESTAMPTZ,
    "is_test_user" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "username_holds" (
    "username" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "held_until" TIMESTAMPTZ NOT NULL,
    "released_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "username_holds_pkey" PRIMARY KEY ("username")
);

-- CreateTable
CREATE TABLE "withdrawal_rate_limits" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "last_attempt_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "withdrawal_rate_limits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_profiles" (
    "id" UUID NOT NULL,
    "avatar" TEXT,
    "gender" TEXT,
    "date_of_birth" TEXT,
    "default_currency" TEXT NOT NULL DEFAULT 'NGN',
    "currency_code" TEXT NOT NULL DEFAULT 'NGN',
    "country_code" TEXT NOT NULL DEFAULT 'NG',
    "state" TEXT,
    "city" TEXT,
    "address" TEXT,
    "zip_code" TEXT,
    "country" TEXT,
    "kyc_level" INTEGER NOT NULL DEFAULT 0,
    "kyc_status" "KycStatus" NOT NULL DEFAULT 'PENDING',
    "vip_level" INTEGER NOT NULL DEFAULT 1,
    "trading_volume30d" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "total_deposits" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "total_withdrawals" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "invitation_code" TEXT,
    "profile_updated" BOOLEAN NOT NULL DEFAULT false,
    "phone_verified" BOOLEAN NOT NULL DEFAULT false,
    "selfie_url" TEXT,
    "id_verification_msg" TEXT,
    "id_verification_url" TEXT,
    "id_verification_is_processing" BOOLEAN NOT NULL DEFAULT false,
    "identity_verified" BOOLEAN NOT NULL DEFAULT false,
    "identity_verified_at" TIMESTAMPTZ,
    "identity_type" TEXT,
    "identity_number" TEXT,
    "nin_verified" BOOLEAN NOT NULL DEFAULT false,
    "nin_verified_at" TIMESTAMPTZ,
    "nin_number" TEXT,
    "bvn_verified" BOOLEAN NOT NULL DEFAULT false,
    "bvn_verified_at" TIMESTAMPTZ,
    "bvn_number" TEXT,
    "identity_verified_name" TEXT,
    "identity_verified_first_name" TEXT,
    "identity_verified_middle_name" TEXT,
    "identity_verified_last_name" TEXT,
    "identity_verified_phone" TEXT,
    "identity_verified_dob" TEXT,
    "notification_token" TEXT,
    "push_notification_token" TEXT,
    "push_notification_enable" BOOLEAN NOT NULL DEFAULT false,
    "push_preference_set_at" TIMESTAMPTZ,
    "email_notification_enable" BOOLEAN NOT NULL DEFAULT true,
    "transaction_notification_enable" BOOLEAN NOT NULL DEFAULT true,
    "login_notification_enable" BOOLEAN NOT NULL DEFAULT true,
    "is_under_review" BOOLEAN NOT NULL DEFAULT false,
    "review_message" TEXT,
    "pay_terms_accepted" BOOLEAN NOT NULL DEFAULT false,
    "card_terms_accepted" BOOLEAN NOT NULL DEFAULT false,
    "has_virtual_account" BOOLEAN NOT NULL DEFAULT false,
    "has_mobile_money_account" BOOLEAN NOT NULL DEFAULT false,
    "fiat_withdrawals_enabled" BOOLEAN NOT NULL DEFAULT true,
    "crypto_withdrawals_enabled" BOOLEAN NOT NULL DEFAULT true,
    "fiat_deposits_enabled" BOOLEAN NOT NULL DEFAULT true,
    "fiat_send_enabled" BOOLEAN NOT NULL DEFAULT true,
    "crypto_deposits_enabled" BOOLEAN NOT NULL DEFAULT true,
    "trading_enabled" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "user_id" UUID NOT NULL,
    "kyc_tier_id" UUID,
    "fiat_currency_config_id" TEXT,
    "virtual_account_id" UUID,

    CONSTRAINT "user_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_histories" (
    "id" UUID NOT NULL,
    "status" "KycStatus" NOT NULL,
    "level" INTEGER NOT NULL,
    "provider" TEXT NOT NULL,
    "verification_type" TEXT,
    "verification_status" TEXT,
    "provider_reference_id" TEXT,
    "meta_data" JSONB,
    "message" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "user_id" UUID NOT NULL,

    CONSTRAINT "kyc_histories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_devices" (
    "id" UUID NOT NULL,
    "device_id" TEXT NOT NULL,
    "device_name" TEXT,
    "platform" TEXT,
    "last_seen_at" TIMESTAMPTZ,
    "is_current" BOOLEAN NOT NULL DEFAULT false,
    "is_first_device" BOOLEAN NOT NULL DEFAULT false,
    "meta_data" JSONB,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "push_token" TEXT,
    "push_token_updated_at" TIMESTAMPTZ,
    "user_id" UUID NOT NULL,

    CONSTRAINT "user_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_sessions" (
    "id" UUID NOT NULL,
    "device_id" UUID,
    "session_token_hash" TEXT NOT NULL,
    "ip_address" TEXT,
    "user_agent" TEXT,
    "platform" TEXT,
    "status" "SessionStatus" NOT NULL DEFAULT 'ACTIVE',
    "auth_method" "SessionAuthMethod" NOT NULL DEFAULT 'OTP',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ,
    "last_active_at" TIMESTAMPTZ,
    "user_id" UUID NOT NULL,

    CONSTRAINT "user_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_audit_logs" (
    "id" UUID NOT NULL,
    "session_id" UUID,
    "device_id" UUID,
    "action" TEXT NOT NULL,
    "description" TEXT,
    "ip_address" TEXT,
    "meta" JSONB,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "user_id" UUID NOT NULL,

    CONSTRAINT "user_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "otps" (
    "id" UUID NOT NULL,
    "email" TEXT,
    "phone" TEXT,
    "code_hash" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ,
    "verified_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "user_id" UUID NOT NULL,

    CONSTRAINT "otps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "crypto_wallets" (
    "id" UUID NOT NULL,
    "ref_id" TEXT NOT NULL,
    "wallet_id" TEXT NOT NULL,
    "chain" TEXT NOT NULL,
    "name" TEXT,
    "is_evm_compatible" BOOLEAN NOT NULL DEFAULT false,
    "protocol" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "memo" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "user_id" UUID NOT NULL,

    CONSTRAINT "crypto_wallets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "crypto_wallet_balances" (
    "id" UUID NOT NULL,
    "ticker" TEXT NOT NULL,
    "token_name" TEXT NOT NULL,
    "token_symbol" TEXT NOT NULL,
    "chain" TEXT NOT NULL,
    "decimals" INTEGER NOT NULL,
    "is_native" BOOLEAN NOT NULL DEFAULT false,
    "contract_address" TEXT,
    "balance" DECIMAL(38,18) NOT NULL DEFAULT 0,
    "balance_as_of" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "user_id" UUID NOT NULL,
    "crypto_wallet_id" UUID NOT NULL,

    CONSTRAINT "crypto_wallet_balances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "virtual_accounts" (
    "id" UUID NOT NULL,
    "currency_code" TEXT NOT NULL,
    "account_number" TEXT NOT NULL,
    "account_name" TEXT,
    "bank_name" TEXT,
    "provider" TEXT,
    "status" "VirtualAccountStatus" NOT NULL DEFAULT 'ACTIVE',
    "balance" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "total_deposits" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_activity_at" TIMESTAMPTZ,
    "meta_data" JSONB,
    "user_id" UUID NOT NULL,

    CONSTRAINT "virtual_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payout_accounts" (
    "id" UUID NOT NULL,
    "account_name" TEXT NOT NULL,
    "account_number" TEXT NOT NULL,
    "bank_name" TEXT NOT NULL,
    "bank_code" TEXT,
    "phone_prefix" TEXT,
    "currency_code" TEXT,
    "country_code" TEXT,
    "method_type" "PaymentMethodType" NOT NULL DEFAULT 'BANK_TRANSFER',
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "is_verified" BOOLEAN NOT NULL DEFAULT false,
    "status" "GenericStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "user_id" UUID NOT NULL,
    "payment_method_id" UUID NOT NULL,

    CONSTRAINT "payout_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_methods" (
    "id" UUID NOT NULL,
    "method_type" "PaymentMethodType" NOT NULL DEFAULT 'BANK_TRANSFER',
    "display_name" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "payment_methods_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "beneficiaries" (
    "id" UUID NOT NULL,
    "nickname" TEXT,
    "beneficiary_type" "BeneficiaryType" NOT NULL,
    "bank_name" TEXT,
    "bank_code" TEXT,
    "account_number" TEXT,
    "account_name" TEXT,
    "momo_number" TEXT,
    "momo_provider" TEXT,
    "tcx_username" TEXT,
    "currency_code" TEXT,
    "country_code" TEXT,
    "is_verified" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "user_id" UUID NOT NULL,
    "tcx_user_id" UUID,

    CONSTRAINT "beneficiaries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "address_book" (
    "id" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "entry_type" "AddressBookEntryType" NOT NULL,
    "coin" TEXT,
    "network" TEXT,
    "wallet_address" TEXT,
    "memo" TEXT,
    "is_trusted" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "user_id" UUID NOT NULL,
    "beneficiary_id" UUID,

    CONSTRAINT "address_book_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fiat_currency_configs" (
    "id" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "country_code" TEXT NOT NULL,
    "flag" TEXT,
    "currency_name" TEXT NOT NULL,
    "currency_code" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "phone_prefix" TEXT,
    "lang" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "deposit_enabled" BOOLEAN NOT NULL DEFAULT true,
    "withdraw_enabled" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "payment_methods" JSONB[],
    "min_deposit" INTEGER NOT NULL,
    "max_deposit" INTEGER NOT NULL,
    "min_withdraw" INTEGER NOT NULL,
    "max_withdraw" INTEGER NOT NULL,
    "max_send" INTEGER,
    "modified_by" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "fiat_currency_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_tiers" (
    "id" UUID NOT NULL,
    "level" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "daily_limit_local" DECIMAL(20,2),
    "monthly_limit_local" DECIMAL(20,2),
    "requirements" TEXT[],
    "document_types" TEXT[],
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "fiat_currency_config_id" TEXT NOT NULL,

    CONSTRAINT "kyc_tiers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kyc_document_types" (
    "id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "requires_id_number" BOOLEAN NOT NULL,
    "requires_document_upload" BOOLEAN NOT NULL,
    "requires_back_image" BOOLEAN NOT NULL,
    "estimated_minutes" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "fiat_currency_config_id" TEXT NOT NULL,

    CONSTRAINT "kyc_document_types_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "crypto_transactions" (
    "id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "idempotency_key" TEXT,
    "provider_transaction_id" TEXT,
    "provider_account" TEXT,
    "token_name" TEXT NOT NULL,
    "token_symbol" TEXT NOT NULL,
    "token_ticker" TEXT NOT NULL,
    "blockchain" TEXT NOT NULL,
    "protocol" TEXT NOT NULL,
    "contract_address" TEXT,
    "is_native" BOOLEAN,
    "decimals" INTEGER,
    "from_address" TEXT,
    "to_address" TEXT,
    "total_amount" DECIMAL(38,18),
    "amount" DECIMAL(38,18) NOT NULL,
    "hash" TEXT,
    "note" TEXT,
    "environment" TEXT,
    "network" TEXT,
    "type" "TransactionType",
    "status" TEXT,
    "total_fee" DECIMAL(38,18),
    "network_fee" DECIMAL(38,18),
    "platform_fee" DECIMAL(38,18),
    "confirmation" TEXT,
    "confirmed" BOOLEAN,
    "confirmed_at" TIMESTAMPTZ,
    "transaction_meta_data" JSONB,
    "webhook_meta_data" JSONB,
    "meta_data" JSONB,
    "reconcile_attempts" INTEGER NOT NULL DEFAULT 0,
    "next_reconcile_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "needs_review" BOOLEAN NOT NULL DEFAULT false,
    "review_reason" TEXT,
    "reconcile_no_balance_looks" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "user_id" UUID NOT NULL,
    "crypto_wallet_id" UUID NOT NULL,

    CONSTRAINT "crypto_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fiat_transactions" (
    "id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "idempotency_key" TEXT,
    "type" "TransactionType" NOT NULL,
    "status" "TransactionStatus" NOT NULL DEFAULT 'PENDING',
    "method" "TransactionMethod" NOT NULL,
    "amount" DECIMAL(20,2) NOT NULL,
    "total_amount" DECIMAL(20,2) NOT NULL,
    "fee" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "app_fee" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "merchant_fee" DECIMAL(20,2) NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL,
    "transaction_group_id" TEXT,
    "provider" TEXT NOT NULL,
    "provider_transaction_id" TEXT,
    "provider_reference" TEXT,
    "processor_response" TEXT,
    "provider_account" TEXT,
    "payment_type" TEXT,
    "authorization_model" TEXT,
    "narration" TEXT,
    "description" TEXT,
    "ip_address" TEXT,
    "device_fingerprint" TEXT,
    "approver_id" UUID,
    "requires_approval" BOOLEAN NOT NULL DEFAULT false,
    "approved" BOOLEAN NOT NULL DEFAULT true,
    "approval_message" TEXT,
    "customer" JSONB,
    "payment_method" JSONB,
    "counterparty_id" UUID,
    "counterparty_label" TEXT,
    "meta_data" JSONB,
    "confirmed" BOOLEAN,
    "confirmed_at" TIMESTAMPTZ,
    "reconcile_attempts" INTEGER NOT NULL DEFAULT 0,
    "next_reconcile_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "needs_review" BOOLEAN NOT NULL DEFAULT false,
    "review_reason" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "user_id" UUID NOT NULL,
    "payout_account_id" UUID,

    CONSTRAINT "fiat_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fiat_balance_histories" (
    "id" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "name" TEXT,
    "decimals" INTEGER,
    "transaction_group_id" TEXT,
    "amount" DECIMAL(20,2) NOT NULL,
    "raw_amount" DECIMAL(20,2),
    "before_balance" DECIMAL(20,2) NOT NULL,
    "after_balance" DECIMAL(20,2) NOT NULL,
    "transaction_source" "TransactionType" NOT NULL,
    "transaction_id" UUID,
    "description" TEXT,
    "meta_data" JSONB,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "user_id" UUID NOT NULL,

    CONSTRAINT "fiat_balance_histories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "unmatched_deposits" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_transaction_id" TEXT NOT NULL,
    "provider_reference" TEXT NOT NULL,
    "tx_ref" TEXT,
    "amount" DECIMAL(38,18) NOT NULL,
    "amount_settled" DECIMAL(38,18),
    "currency" TEXT NOT NULL,
    "payment_type" TEXT,
    "reason" "UnmatchedDepositReason" NOT NULL,
    "status" "UnmatchedDepositStatus" NOT NULL DEFAULT 'NEEDS_REVIEW',
    "customer_email" TEXT,
    "resolved_at" TIMESTAMPTZ,
    "resolved_by" TEXT,
    "resolution_note" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "user_id" UUID,

    CONSTRAINT "unmatched_deposits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pending_charges" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_transaction_id" TEXT NOT NULL,
    "status" "PendingChargeStatus" NOT NULL DEFAULT 'OPEN',
    "last_provider_status" TEXT NOT NULL,
    "reconcile_attempts" INTEGER NOT NULL DEFAULT 0,
    "next_reconcile_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "review_reason" TEXT,
    "closed_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "pending_charges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_receipts" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "subject_id" TEXT NOT NULL,
    "received_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "type" "NotificationType" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "read" BOOLEAN NOT NULL DEFAULT false,
    "meta_data" JSONB,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dedupe_key" TEXT,
    "user_id" UUID NOT NULL,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "markets" (
    "id" UUID NOT NULL,
    "currency" TEXT,
    "is_fiat_price" BOOLEAN NOT NULL DEFAULT false,
    "is_crypto_to_fiat_price" BOOLEAN NOT NULL DEFAULT false,
    "data" JSONB,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "markets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_settings" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL DEFAULT 'default',
    "fiat_withdrawals_enabled" BOOLEAN NOT NULL DEFAULT true,
    "crypto_withdrawals_enabled" BOOLEAN NOT NULL DEFAULT true,
    "fiat_deposits_enabled" BOOLEAN NOT NULL DEFAULT true,
    "fiat_send_enabled" BOOLEAN NOT NULL DEFAULT true,
    "crypto_deposits_enabled" BOOLEAN NOT NULL DEFAULT true,
    "trading_enabled" BOOLEAN NOT NULL DEFAULT true,
    "cards_enabled" BOOLEAN NOT NULL DEFAULT false,
    "maintenance_mode" BOOLEAN NOT NULL DEFAULT false,
    "maintenance_message" TEXT NOT NULL DEFAULT '',
    "terms_version" TEXT NOT NULL DEFAULT '2026-12-01',
    "privacy_version" TEXT NOT NULL DEFAULT '2026-12-01',
    "crypto_buy_min" DECIMAL(20,2) NOT NULL DEFAULT 2500,
    "crypto_buy_max" DECIMAL(20,2) NOT NULL DEFAULT 5000000,
    "crypto_sell_min" DECIMAL(20,2) NOT NULL DEFAULT 10,
    "crypto_sell_max" DECIMAL(20,2) NOT NULL DEFAULT 50000,
    "crypto_send_min" DECIMAL(20,2) NOT NULL DEFAULT 1,
    "crypto_send_max" DECIMAL(20,2) NOT NULL DEFAULT 50000,
    "crypto_convert_min" DECIMAL(20,2) NOT NULL DEFAULT 1,
    "crypto_convert_max" DECIMAL(20,2) NOT NULL DEFAULT 100000,
    "fiat_deposit_max" DECIMAL(20,2) NOT NULL DEFAULT 5000000,
    "fiat_withdraw_min" DECIMAL(20,2) NOT NULL DEFAULT 1000,
    "fiat_withdraw_max" DECIMAL(20,2) NOT NULL DEFAULT 2000000,
    "fiat_send_min" DECIMAL(20,2) NOT NULL DEFAULT 100,
    "fiat_send_max" DECIMAL(20,2) NOT NULL DEFAULT 5000000,
    "card_fund_min" DECIMAL(20,2) NOT NULL DEFAULT 500,
    "card_fund_max" DECIMAL(20,2) NOT NULL DEFAULT 500000,
    "card_withdraw_min" DECIMAL(20,2) NOT NULL DEFAULT 5,
    "card_withdraw_max" DECIMAL(20,2) NOT NULL DEFAULT 5000,
    "fiat_withdraw_fee_percent" DECIMAL(7,4) NOT NULL DEFAULT 1.5,
    "crypto_buy_fee_percent" DECIMAL(7,4) NOT NULL DEFAULT 0.5,
    "crypto_sell_fee_percent" DECIMAL(7,4) NOT NULL DEFAULT 0,
    "flutterwave_base_url" TEXT,
    "flutterwave_secret_key" TEXT,
    "flutterwave_webhook_secret" TEXT,
    "openxswitch_api_key" TEXT,
    "openxswitch_account_id" TEXT,
    "openxswitch_webhook_secret" TEXT,
    "dojah_widget_id" TEXT,
    "dojah_app_id" TEXT,
    "dojah_secret_key" TEXT,
    "dojah_webhook_secret" TEXT,
    "dojah_base_url" TEXT,
    "yellowcard_environment" TEXT,
    "yellowcard_api_key" TEXT,
    "yellowcard_secret_key" TEXT,
    "quidax_private_key" TEXT,
    "quidax_webhook_secret" TEXT,
    "coinmarketcap_api_key" TEXT,
    "termii_base_url" TEXT,
    "termii_api_key" TEXT,
    "termii_sender_id" TEXT,
    "modified_by" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_roles" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "permissions" TEXT[],
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "admin_roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "AdminStatus" NOT NULL DEFAULT 'INVITED',
    "invited_by_id" UUID,
    "last_login_at" TIMESTAMPTZ,
    "disabled_at" TIMESTAMPTZ,
    "disabled_reason" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "role_id" UUID NOT NULL,

    CONSTRAINT "admin_users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_audit_logs" (
    "id" UUID NOT NULL,
    "admin_id" UUID,
    "admin_name" TEXT,
    "admin_email" TEXT,
    "action" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "resource_id" TEXT,
    "description" TEXT,
    "result" TEXT NOT NULL,
    "metadata" JSONB,
    "ip_address" TEXT,
    "user_agent" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tradeable_assets" (
    "id" UUID NOT NULL,
    "symbol" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "decimals" INTEGER NOT NULL DEFAULT 6,
    "logo_url" TEXT,
    "buy_enabled" BOOLEAN NOT NULL DEFAULT true,
    "sell_enabled" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "modified_by" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "tradeable_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tradeable_asset_blockchains" (
    "id" UUID NOT NULL,
    "blockchain" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "tradeable_asset_id" UUID NOT NULL,

    CONSTRAINT "tradeable_asset_blockchains_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exchange_rates" (
    "id" UUID NOT NULL,
    "currency" TEXT NOT NULL,
    "base_currency" TEXT NOT NULL DEFAULT 'USD',
    "buy" DECIMAL(38,18) NOT NULL,
    "sell" DECIMAL(38,18) NOT NULL,
    "locale" TEXT,
    "rate_id" TEXT,
    "source" TEXT NOT NULL DEFAULT 'YELLOWCARD',
    "provider_updated_at" TIMESTAMPTZ,
    "synced_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "exchange_rates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "exchange_rate_holds" (
    "currency" TEXT NOT NULL,
    "buy" DECIMAL(38,18) NOT NULL,
    "sell" DECIMAL(38,18) NOT NULL,
    "first_seen_at" TIMESTAMPTZ NOT NULL,
    "last_seen_at" TIMESTAMPTZ NOT NULL,
    "times_seen" INTEGER NOT NULL,

    CONSTRAINT "exchange_rate_holds_pkey" PRIMARY KEY ("currency")
);

-- CreateTable
CREATE TABLE "crypto_trade_transactions" (
    "id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "sequence_id" TEXT,
    "provider" "TradeProviderId" NOT NULL,
    "transaction_id" TEXT,
    "transaction_group_reference" TEXT,
    "type" "TransactionType" NOT NULL,
    "status" "TransactionStatus" NOT NULL DEFAULT 'PENDING',
    "fiat_amount" DECIMAL(24,8) NOT NULL,
    "fiat_currency" TEXT NOT NULL,
    "fee" DECIMAL(24,8) NOT NULL DEFAULT 0,
    "total_fee_usd" DECIMAL(24,8) NOT NULL DEFAULT 0,
    "network_fee" DECIMAL(38,18) NOT NULL DEFAULT 0,
    "network_fee_usd" DECIMAL(24,8) NOT NULL DEFAULT 0,
    "platform_fee" DECIMAL(24,8) NOT NULL DEFAULT 0,
    "platform_fee_usd" DECIMAL(24,8) NOT NULL DEFAULT 0,
    "crypto_amount" DECIMAL(38,18) NOT NULL,
    "crypto_currency" TEXT NOT NULL,
    "crypto_network" TEXT NOT NULL,
    "channel_id" TEXT,
    "network_id" TEXT,
    "wallet_address" TEXT,
    "settlement_address" TEXT,
    "rate" DECIMAL(24,8),
    "rate_ticker" TEXT,
    "crypto_usd_price" DECIMAL(24,8),
    "payment_method" TEXT DEFAULT 'BANK_TRANSFER',
    "bank_info" JSONB,
    "settlement_info" JSONB,
    "fiat_request" JSONB,
    "fiat_response" JSONB,
    "crypto_request" JSONB,
    "crypto_response" JSONB,
    "trade_response" JSONB,
    "meta_data" JSONB,
    "completed" BOOLEAN NOT NULL DEFAULT false,
    "completed_at" TIMESTAMPTZ,
    "provider_status" TEXT,
    "provider_synced_at" TIMESTAMPTZ,
    "provider_final_status" TEXT,
    "sale_reopened_at" TIMESTAMPTZ,
    "reconcile_attempts" INTEGER NOT NULL DEFAULT 0,
    "next_reconcile_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "needs_review" BOOLEAN NOT NULL DEFAULT false,
    "review_reason" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,
    "user_id" UUID NOT NULL,
    "sale_state" "CryptoSaleState",
    "crypto_send_amount" DECIMAL(38,18),
    "crypto_transaction_id" UUID,
    "payout_account_id" UUID,

    CONSTRAINT "crypto_trade_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trade_routes" (
    "id" UUID NOT NULL,
    "country_code" TEXT NOT NULL,
    "direction" "TradeDirection" NOT NULL,
    "payment_method" "PaymentMethodType" NOT NULL,
    "provider" "TradeProviderId" NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "min_amount" DECIMAL(20,2),
    "max_amount" DECIMAL(20,2),
    "currency" TEXT,
    "modified_by" TEXT,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "trade_routes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_catalog_syncs" (
    "provider" "TradeProviderId" NOT NULL,
    "environment" TEXT NOT NULL,
    "synced_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "provider_catalog_syncs_pkey" PRIMARY KEY ("provider")
);

-- CreateTable
CREATE TABLE "provider_channels" (
    "id" UUID NOT NULL,
    "provider" "TradeProviderId" NOT NULL,
    "provider_id" TEXT NOT NULL,
    "country_code" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "direction" "TradeDirection" NOT NULL,
    "payment_method" "PaymentMethodType" NOT NULL,
    "active" BOOLEAN NOT NULL,
    "min_amount" DECIMAL(38,18),
    "max_amount" DECIMAL(38,18),
    "settlement" TEXT NOT NULL,
    "estimated_settlement_seconds" DECIMAL(38,18),
    "last_seen_at" TIMESTAMPTZ NOT NULL,
    "changed_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_channels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_networks" (
    "id" UUID NOT NULL,
    "provider" "TradeProviderId" NOT NULL,
    "provider_id" TEXT NOT NULL,
    "country_code" TEXT,
    "name" TEXT NOT NULL,
    "code" TEXT,
    "account_type" "PaymentMethodType",
    "active" BOOLEAN NOT NULL,
    "channel_ids" TEXT[],
    "last_seen_at" TIMESTAMPTZ NOT NULL,
    "changed_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_networks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_assets" (
    "id" UUID NOT NULL,
    "provider" "TradeProviderId" NOT NULL,
    "coin" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL,
    "requires_memo" BOOLEAN,
    "contract_address" TEXT,
    "limits" JSONB NOT NULL,
    "last_seen_at" TIMESTAMPTZ NOT NULL,
    "changed_at" TIMESTAMPTZ NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "country_launch_checks" (
    "id" UUID NOT NULL,
    "country_code" TEXT NOT NULL,
    "check" "LaunchCheck" NOT NULL,
    "direction" "TradeDirection",
    "payment_method" "PaymentMethodType",
    "passed" BOOLEAN NOT NULL,
    "evidence" TEXT NOT NULL,
    "recorded_by" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "country_launch_checks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quidax_ramp_quotes" (
    "id" UUID NOT NULL,
    "action" "TransactionType" NOT NULL,
    "token" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "amount" DECIMAL(38,18) NOT NULL,
    "wallet_address" TEXT,
    "merchant_reference" TEXT NOT NULL,
    "provider_transaction_id" TEXT NOT NULL,
    "provider_reference" TEXT NOT NULL,
    "from_currency" TEXT NOT NULL,
    "to_currency" TEXT NOT NULL,
    "from_amount" DECIMAL(38,18) NOT NULL,
    "to_amount" DECIMAL(38,18) NOT NULL,
    "status" TEXT NOT NULL,
    "blockchain_fee" DECIMAL(38,18),
    "used_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "user_id" UUID NOT NULL,

    CONSTRAINT "quidax_ramp_quotes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_uid_key" ON "users"("uid");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_username_key" ON "users"("username");

-- CreateIndex
CREATE UNIQUE INDEX "users_wallet_ref_id_key" ON "users"("wallet_ref_id");

-- CreateIndex
CREATE INDEX "users_created_at_idx" ON "users"("created_at");

-- CreateIndex
CREATE INDEX "users_deleted_at_idx" ON "users"("deleted_at");

-- CreateIndex
CREATE INDEX "users_phone_idx" ON "users"("phone");

-- CreateIndex
CREATE INDEX "username_holds_user_id_idx" ON "username_holds"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "withdrawal_rate_limits_user_id_kind_key" ON "withdrawal_rate_limits"("user_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "user_profiles_user_id_key" ON "user_profiles"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_profiles_virtual_account_id_key" ON "user_profiles"("virtual_account_id");

-- CreateIndex
CREATE INDEX "user_profiles_kyc_tier_id_idx" ON "user_profiles"("kyc_tier_id");

-- CreateIndex
CREATE INDEX "user_profiles_fiat_currency_config_id_idx" ON "user_profiles"("fiat_currency_config_id");

-- CreateIndex
CREATE INDEX "user_profiles_kyc_status_idx" ON "user_profiles"("kyc_status");

-- CreateIndex
CREATE INDEX "kyc_histories_user_id_created_at_idx" ON "kyc_histories"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "user_devices_push_token_key" ON "user_devices"("push_token");

-- CreateIndex
CREATE UNIQUE INDEX "user_devices_user_id_device_id_key" ON "user_devices"("user_id", "device_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_sessions_session_token_hash_key" ON "user_sessions"("session_token_hash");

-- CreateIndex
CREATE INDEX "user_sessions_user_id_status_idx" ON "user_sessions"("user_id", "status");

-- CreateIndex
CREATE INDEX "user_sessions_device_id_idx" ON "user_sessions"("device_id");

-- CreateIndex
CREATE INDEX "user_audit_logs_user_id_created_at_idx" ON "user_audit_logs"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "user_audit_logs_action_created_at_idx" ON "user_audit_logs"("action", "created_at");

-- CreateIndex
CREATE INDEX "user_audit_logs_session_id_idx" ON "user_audit_logs"("session_id");

-- CreateIndex
CREATE INDEX "user_audit_logs_device_id_idx" ON "user_audit_logs"("device_id");

-- CreateIndex
CREATE INDEX "otps_user_id_purpose_idx" ON "otps"("user_id", "purpose");

-- CreateIndex
CREATE INDEX "crypto_wallets_wallet_id_idx" ON "crypto_wallets"("wallet_id");

-- CreateIndex
CREATE UNIQUE INDEX "crypto_wallets_user_id_chain_key" ON "crypto_wallets"("user_id", "chain");

-- CreateIndex
CREATE INDEX "crypto_wallet_balances_user_id_idx" ON "crypto_wallet_balances"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "crypto_wallet_balances_crypto_wallet_id_token_symbol_chain_key" ON "crypto_wallet_balances"("crypto_wallet_id", "token_symbol", "chain");

-- CreateIndex
CREATE INDEX "virtual_accounts_user_id_status_idx" ON "virtual_accounts"("user_id", "status");

-- CreateIndex
CREATE INDEX "virtual_accounts_account_number_idx" ON "virtual_accounts"("account_number");

-- CreateIndex
CREATE INDEX "payout_accounts_user_id_status_idx" ON "payout_accounts"("user_id", "status");

-- CreateIndex
CREATE INDEX "payout_accounts_payment_method_id_idx" ON "payout_accounts"("payment_method_id");

-- CreateIndex
CREATE INDEX "beneficiaries_user_id_created_at_idx" ON "beneficiaries"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "beneficiaries_tcx_user_id_idx" ON "beneficiaries"("tcx_user_id");

-- CreateIndex
CREATE INDEX "address_book_user_id_idx" ON "address_book"("user_id");

-- CreateIndex
CREATE INDEX "address_book_beneficiary_id_idx" ON "address_book"("beneficiary_id");

-- CreateIndex
CREATE INDEX "fiat_currency_configs_country_code_idx" ON "fiat_currency_configs"("country_code");

-- CreateIndex
CREATE INDEX "fiat_currency_configs_currency_code_idx" ON "fiat_currency_configs"("currency_code");

-- CreateIndex
CREATE UNIQUE INDEX "kyc_tiers_fiat_currency_config_id_level_key" ON "kyc_tiers"("fiat_currency_config_id", "level");

-- CreateIndex
CREATE UNIQUE INDEX "kyc_document_types_fiat_currency_config_id_type_key" ON "kyc_document_types"("fiat_currency_config_id", "type");

-- CreateIndex
CREATE UNIQUE INDEX "crypto_transactions_reference_key" ON "crypto_transactions"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "crypto_transactions_provider_transaction_id_key" ON "crypto_transactions"("provider_transaction_id");

-- CreateIndex
CREATE INDEX "crypto_transactions_user_id_created_at_idx" ON "crypto_transactions"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "crypto_transactions_crypto_wallet_id_type_status_idx" ON "crypto_transactions"("crypto_wallet_id", "type", "status");

-- CreateIndex
CREATE INDEX "crypto_transactions_hash_idx" ON "crypto_transactions"("hash");

-- CreateIndex
CREATE INDEX "crypto_transactions_type_created_at_idx" ON "crypto_transactions"("type", "created_at");

-- CreateIndex
CREATE INDEX "crypto_transactions_created_at_idx" ON "crypto_transactions"("created_at");

-- CreateIndex
CREATE INDEX "crypto_transactions_type_status_needs_review_next_reconcile_idx" ON "crypto_transactions"("type", "status", "needs_review", "next_reconcile_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "crypto_transactions_user_id_idempotency_key_key" ON "crypto_transactions"("user_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "fiat_transactions_reference_key" ON "fiat_transactions"("reference");

-- CreateIndex
CREATE INDEX "fiat_transactions_user_id_created_at_idx" ON "fiat_transactions"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "fiat_transactions_counterparty_id_idx" ON "fiat_transactions"("counterparty_id");

-- CreateIndex
CREATE INDEX "fiat_transactions_payout_account_id_idx" ON "fiat_transactions"("payout_account_id");

-- CreateIndex
CREATE INDEX "fiat_transactions_approver_id_idx" ON "fiat_transactions"("approver_id");

-- CreateIndex
CREATE INDEX "fiat_transactions_transaction_group_id_idx" ON "fiat_transactions"("transaction_group_id");

-- CreateIndex
CREATE INDEX "fiat_transactions_provider_provider_transaction_id_idx" ON "fiat_transactions"("provider", "provider_transaction_id");

-- CreateIndex
CREATE INDEX "fiat_transactions_type_created_at_idx" ON "fiat_transactions"("type", "created_at");

-- CreateIndex
CREATE INDEX "fiat_transactions_status_created_at_idx" ON "fiat_transactions"("status", "created_at");

-- CreateIndex
CREATE INDEX "fiat_transactions_created_at_idx" ON "fiat_transactions"("created_at");

-- CreateIndex
CREATE INDEX "fiat_transactions_type_status_needs_review_next_reconcile_a_idx" ON "fiat_transactions"("type", "status", "needs_review", "next_reconcile_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "fiat_transactions_user_id_idempotency_key_key" ON "fiat_transactions"("user_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "fiat_balance_histories_transaction_id_idx" ON "fiat_balance_histories"("transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "fiat_balance_histories_user_id_currency_sequence_key" ON "fiat_balance_histories"("user_id", "currency", "sequence");

-- CreateIndex
CREATE INDEX "unmatched_deposits_status_created_at_idx" ON "unmatched_deposits"("status", "created_at");

-- CreateIndex
CREATE INDEX "unmatched_deposits_user_id_idx" ON "unmatched_deposits"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "unmatched_deposits_provider_provider_transaction_id_key" ON "unmatched_deposits"("provider", "provider_transaction_id");

-- CreateIndex
CREATE INDEX "pending_charges_status_next_reconcile_at_id_idx" ON "pending_charges"("status", "next_reconcile_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "pending_charges_provider_provider_transaction_id_key" ON "pending_charges"("provider", "provider_transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_receipts_provider_event_subject_id_key" ON "webhook_receipts"("provider", "event", "subject_id");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_dedupe_key_key" ON "notifications"("dedupe_key");

-- CreateIndex
CREATE INDEX "notifications_user_id_created_at_idx" ON "notifications"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "markets_created_at_idx" ON "markets"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "platform_settings_key_key" ON "platform_settings"("key");

-- CreateIndex
CREATE UNIQUE INDEX "admin_roles_name_key" ON "admin_roles"("name");

-- CreateIndex
CREATE UNIQUE INDEX "admin_users_email_key" ON "admin_users"("email");

-- CreateIndex
CREATE INDEX "admin_users_role_id_idx" ON "admin_users"("role_id");

-- CreateIndex
CREATE INDEX "admin_users_invited_by_id_idx" ON "admin_users"("invited_by_id");

-- CreateIndex
CREATE INDEX "admin_audit_logs_admin_id_created_at_idx" ON "admin_audit_logs"("admin_id", "created_at");

-- CreateIndex
CREATE INDEX "admin_audit_logs_action_created_at_idx" ON "admin_audit_logs"("action", "created_at");

-- CreateIndex
CREATE INDEX "admin_audit_logs_created_at_idx" ON "admin_audit_logs"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "tradeable_assets_symbol_key" ON "tradeable_assets"("symbol");

-- CreateIndex
CREATE INDEX "tradeable_assets_sort_order_idx" ON "tradeable_assets"("sort_order");

-- CreateIndex
CREATE UNIQUE INDEX "tradeable_asset_blockchains_tradeable_asset_id_blockchain_key" ON "tradeable_asset_blockchains"("tradeable_asset_id", "blockchain");

-- CreateIndex
CREATE UNIQUE INDEX "exchange_rates_currency_key" ON "exchange_rates"("currency");

-- CreateIndex
CREATE UNIQUE INDEX "crypto_trade_transactions_reference_key" ON "crypto_trade_transactions"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "crypto_trade_transactions_transaction_group_reference_key" ON "crypto_trade_transactions"("transaction_group_reference");

-- CreateIndex
CREATE INDEX "crypto_trade_transactions_user_id_created_at_idx" ON "crypto_trade_transactions"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "crypto_trade_transactions_type_created_at_idx" ON "crypto_trade_transactions"("type", "created_at");

-- CreateIndex
CREATE INDEX "crypto_trade_transactions_status_created_at_idx" ON "crypto_trade_transactions"("status", "created_at");

-- CreateIndex
CREATE INDEX "crypto_trade_transactions_created_at_idx" ON "crypto_trade_transactions"("created_at");

-- CreateIndex
CREATE INDEX "crypto_trade_transactions_type_status_needs_review_next_rec_idx" ON "crypto_trade_transactions"("type", "status", "needs_review", "next_reconcile_at", "id");

-- CreateIndex
CREATE INDEX "crypto_trade_transactions_payout_account_id_idx" ON "crypto_trade_transactions"("payout_account_id");

-- CreateIndex
CREATE UNIQUE INDEX "crypto_trade_transactions_crypto_transaction_id_key" ON "crypto_trade_transactions"("crypto_transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "crypto_trade_transactions_sequence_id_key" ON "crypto_trade_transactions"("sequence_id");

-- CreateIndex
CREATE UNIQUE INDEX "trade_routes_country_code_direction_payment_method_key" ON "trade_routes"("country_code", "direction", "payment_method");

-- CreateIndex
CREATE INDEX "provider_channels_provider_country_code_direction_payment_m_idx" ON "provider_channels"("provider", "country_code", "direction", "payment_method");

-- CreateIndex
CREATE UNIQUE INDEX "provider_channels_provider_provider_id_key" ON "provider_channels"("provider", "provider_id");

-- CreateIndex
CREATE INDEX "provider_networks_provider_country_code_idx" ON "provider_networks"("provider", "country_code");

-- CreateIndex
CREATE UNIQUE INDEX "provider_networks_provider_provider_id_key" ON "provider_networks"("provider", "provider_id");

-- CreateIndex
CREATE UNIQUE INDEX "provider_assets_provider_coin_network_key" ON "provider_assets"("provider", "coin", "network");

-- CreateIndex
CREATE INDEX "country_launch_checks_country_code_recorded_at_idx" ON "country_launch_checks"("country_code", "recorded_at");

-- CreateIndex
CREATE UNIQUE INDEX "quidax_ramp_quotes_merchant_reference_key" ON "quidax_ramp_quotes"("merchant_reference");

-- CreateIndex
CREATE INDEX "quidax_ramp_quotes_user_id_action_token_network_currency_am_idx" ON "quidax_ramp_quotes"("user_id", "action", "token", "network", "currency", "amount", "created_at");

-- AddForeignKey
ALTER TABLE "username_holds" ADD CONSTRAINT "username_holds_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "withdrawal_rate_limits" ADD CONSTRAINT "withdrawal_rate_limits_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_profiles" ADD CONSTRAINT "user_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_profiles" ADD CONSTRAINT "user_profiles_kyc_tier_id_fkey" FOREIGN KEY ("kyc_tier_id") REFERENCES "kyc_tiers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_profiles" ADD CONSTRAINT "user_profiles_fiat_currency_config_id_fkey" FOREIGN KEY ("fiat_currency_config_id") REFERENCES "fiat_currency_configs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_profiles" ADD CONSTRAINT "user_profiles_virtual_account_id_fkey" FOREIGN KEY ("virtual_account_id") REFERENCES "virtual_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kyc_histories" ADD CONSTRAINT "kyc_histories_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_devices" ADD CONSTRAINT "user_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "user_devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_audit_logs" ADD CONSTRAINT "user_audit_logs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_audit_logs" ADD CONSTRAINT "user_audit_logs_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "user_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_audit_logs" ADD CONSTRAINT "user_audit_logs_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "user_devices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "otps" ADD CONSTRAINT "otps_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crypto_wallets" ADD CONSTRAINT "crypto_wallets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crypto_wallet_balances" ADD CONSTRAINT "crypto_wallet_balances_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crypto_wallet_balances" ADD CONSTRAINT "crypto_wallet_balances_crypto_wallet_id_fkey" FOREIGN KEY ("crypto_wallet_id") REFERENCES "crypto_wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "virtual_accounts" ADD CONSTRAINT "virtual_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payout_accounts" ADD CONSTRAINT "payout_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payout_accounts" ADD CONSTRAINT "payout_accounts_payment_method_id_fkey" FOREIGN KEY ("payment_method_id") REFERENCES "payment_methods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "beneficiaries" ADD CONSTRAINT "beneficiaries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "beneficiaries" ADD CONSTRAINT "beneficiaries_tcx_user_id_fkey" FOREIGN KEY ("tcx_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "address_book" ADD CONSTRAINT "address_book_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "address_book" ADD CONSTRAINT "address_book_beneficiary_id_fkey" FOREIGN KEY ("beneficiary_id") REFERENCES "beneficiaries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kyc_tiers" ADD CONSTRAINT "kyc_tiers_fiat_currency_config_id_fkey" FOREIGN KEY ("fiat_currency_config_id") REFERENCES "fiat_currency_configs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kyc_document_types" ADD CONSTRAINT "kyc_document_types_fiat_currency_config_id_fkey" FOREIGN KEY ("fiat_currency_config_id") REFERENCES "fiat_currency_configs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crypto_transactions" ADD CONSTRAINT "crypto_transactions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crypto_transactions" ADD CONSTRAINT "crypto_transactions_crypto_wallet_id_fkey" FOREIGN KEY ("crypto_wallet_id") REFERENCES "crypto_wallets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fiat_transactions" ADD CONSTRAINT "fiat_transactions_approver_id_fkey" FOREIGN KEY ("approver_id") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fiat_transactions" ADD CONSTRAINT "fiat_transactions_counterparty_id_fkey" FOREIGN KEY ("counterparty_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fiat_transactions" ADD CONSTRAINT "fiat_transactions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fiat_transactions" ADD CONSTRAINT "fiat_transactions_payout_account_id_fkey" FOREIGN KEY ("payout_account_id") REFERENCES "payout_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fiat_balance_histories" ADD CONSTRAINT "fiat_balance_histories_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "fiat_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fiat_balance_histories" ADD CONSTRAINT "fiat_balance_histories_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "unmatched_deposits" ADD CONSTRAINT "unmatched_deposits_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_users" ADD CONSTRAINT "admin_users_invited_by_id_fkey" FOREIGN KEY ("invited_by_id") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_users" ADD CONSTRAINT "admin_users_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "admin_roles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_audit_logs" ADD CONSTRAINT "admin_audit_logs_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tradeable_asset_blockchains" ADD CONSTRAINT "tradeable_asset_blockchains_tradeable_asset_id_fkey" FOREIGN KEY ("tradeable_asset_id") REFERENCES "tradeable_assets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crypto_trade_transactions" ADD CONSTRAINT "crypto_trade_transactions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crypto_trade_transactions" ADD CONSTRAINT "crypto_trade_transactions_crypto_transaction_id_fkey" FOREIGN KEY ("crypto_transaction_id") REFERENCES "crypto_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crypto_trade_transactions" ADD CONSTRAINT "crypto_trade_transactions_payout_account_id_fkey" FOREIGN KEY ("payout_account_id") REFERENCES "payout_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quidax_ramp_quotes" ADD CONSTRAINT "quidax_ramp_quotes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Written by hand: Prisma cannot express check constraints. A wallet can never go below zero.
ALTER TABLE "fiat_balance_histories" ADD CONSTRAINT "fiat_balance_histories_after_balance_check" CHECK ("after_balance" >= 0);

-- Written by hand (L4): every fiat row satisfies amount + fee = total_amount (schema.prisma, FiatTransaction).
ALTER TABLE "fiat_transactions" ADD CONSTRAINT "fiat_transactions_amounts_add_up_check" CHECK ("amount" + "fee" = "total_amount");

-- Written by hand (B86, AML): one ID number verifies one account. Partial, so unverified attempts and rows without an ID
-- are unconstrained. Prisma ignores partial indexes it did not create, so this causes no drift (schema.prisma, UserProfile).
CREATE UNIQUE INDEX "user_profiles_verified_identity_key" ON "user_profiles" ("identity_type", "identity_number") WHERE "identity_verified";

-- Written by hand (M-2): balance lines are stored in canonical form, token symbol upper case and chain the wallet's
-- lower-case slug (crypto/lib/chains.ts), so the unique (crypto_wallet_id, token_symbol, chain) index cannot be dodged by
-- case or spaces (schema.prisma, CryptoWalletAsset).
ALTER TABLE "crypto_wallet_balances" ADD CONSTRAINT "crypto_wallet_balances_canonical_check" CHECK ("token_symbol" = upper(btrim("token_symbol")) AND "chain" = lower(btrim("chain")));

-- Written by hand (B74, M-2): a wallet's chain is stored lower case and trimmed, which the unique (user_id, chain) index
-- relies on to stop a second wallet for one chain (schema.prisma, CryptoWallet).
ALTER TABLE "crypto_wallets" ADD CONSTRAINT "crypto_wallets_chain_canonical_check" CHECK ("chain" = lower(btrim("chain")));

-- Written by hand (B26, D-011): a sale state exists exactly on sales, and a sale always names the crypto send and the
-- amount sent, which covers what Quidax must receive (schema.prisma, CryptoTradeTransaction; crypto-sale.ts).
ALTER TABLE "crypto_trade_transactions" ADD CONSTRAINT "crypto_trade_transactions_sale_shape_check" CHECK (
  ("type" = 'SELL_CRYPTO') = ("sale_state" IS NOT NULL)
  AND ("sale_state" IS NULL OR ("crypto_transaction_id" IS NOT NULL AND "crypto_send_amount" IS NOT NULL AND "crypto_send_amount" >= "crypto_amount"))
);

-- Written by hand (B26.2, N1, D-013): the verified (KYC) name is either absent, or its parts are set and the display
-- string is exactly concat_ws(' ', first, middle, last), so name matching never has to guess which word is which and the
-- display string can never drift from the parts (schema.prisma, UserProfile; utils/name-match.util.ts). Every comparison
-- is guarded by IS NOT NULL, because a CHECK that evaluates to NULL passes.
ALTER TABLE "user_profiles" ADD CONSTRAINT "user_profiles_verified_name_parts_check" CHECK (
  ("identity_verified_name" IS NULL AND "identity_verified_first_name" IS NULL AND "identity_verified_middle_name" IS NULL AND "identity_verified_last_name" IS NULL)
  OR ("identity_verified_name" IS NOT NULL AND "identity_verified_first_name" IS NOT NULL AND "identity_verified_last_name" IS NOT NULL
      AND btrim("identity_verified_first_name") <> '' AND btrim("identity_verified_last_name") <> ''
      AND ("identity_verified_middle_name" IS NULL OR btrim("identity_verified_middle_name") <> '')
      AND "identity_verified_name" = concat_ws(' ', "identity_verified_first_name", "identity_verified_middle_name", "identity_verified_last_name"))
);

-- Written by hand (D-013): the full name is stored canonical, trimmed with every run of whitespace one space and never
-- blank, which the sign-up validation produces (utils/user-name.util.ts normalizeFullName) and the app shows as is
-- (schema.prisma, User). A backstop only: the name rule itself is the app's (isValidFullName). What Postgres counts as
-- whitespace in "\s" and btrim depends on the database's encoding and ctype (NBSP, for one), so this CHECK can be looser
-- or stricter than the app's JS "\s" on some locales; the app normalises first, so every value it writes passes.
ALTER TABLE "users" ADD CONSTRAINT "users_full_name_canonical_check" CHECK (
  "full_name" <> '' AND "full_name" = btrim(regexp_replace("full_name", '\s+', ' ', 'g'))
);

-- Written by hand (D-013): an accepted agreement is a version and the time it was accepted, both or neither
-- (schema.prisma, User).
ALTER TABLE "users" ADD CONSTRAINT "users_agreements_check" CHECK (
  ("terms_version" IS NULL) = ("terms_accepted_at" IS NULL)
  AND ("privacy_version" IS NULL) = ("privacy_accepted_at" IS NULL)
);

-- Written by hand (B166): a phone is stored as E.164 digits without the "+" (utils/phone.util.ts e164Digits), so the
-- verified-phone index users_verified_phone_key cannot be dodged by "+", spaces or a trunk 0 (schema.prisma, User).
-- NULL passes.
ALTER TABLE "users" ADD CONSTRAINT "users_phone_e164_check" CHECK ("phone" ~ '^[1-9][0-9]{6,14}$');

-- Written by hand (B28.2 N2): one account per VERIFIED phone. Partial, so a number typed at sign-up (unverified) blocks
-- nobody: the account that confirms the SMS code takes it (ProfileService.verifyPhoneNumber), and of two confirming at
-- once this index lets one commit. Prisma ignores partial indexes it did not create, so this causes no drift
-- (schema.prisma, User).
CREATE UNIQUE INDEX "users_verified_phone_key" ON "users" ("phone") WHERE "phone_verified";

-- Written by hand (B28.2 N2): a verified phone is a phone (schema.prisma, User).
ALTER TABLE "users" ADD CONSTRAINT "users_phone_verified_check" CHECK (NOT "phone_verified" OR "phone" IS NOT NULL);

-- Written by hand (D-013, B28.1 F6): the agreement versions in force are what SignupDto accepts as a version, so an edit
-- in the admin can never set one that no sign-up could send (schema.prisma, PlatformSetting).
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_agreement_versions_check" CHECK (
  "terms_version" ~ '^[A-Za-z0-9][A-Za-z0-9._:+-]{0,31}$' AND "privacy_version" ~ '^[A-Za-z0-9][A-Za-z0-9._:+-]{0,31}$'
);

-- Written by hand (YC1): a route's country is stored as the profile's is looked up, two upper-case letters, so the unique
-- (country_code, direction, payment_method) index cannot be dodged by case or spaces and no route is silently unreachable
-- (schema.prisma, TradeRoute).
ALTER TABLE "trade_routes" ADD CONSTRAINT "trade_routes_country_code_check" CHECK ("country_code" ~ '^[A-Z]{2}$');

-- Written by hand (YC3, B214): a route's own limits are an amount range in one named currency, or absent altogether
-- (schema.prisma, TradeRoute; trading/trade-limits.ts).
ALTER TABLE "trade_routes" ADD CONSTRAINT "trade_routes_limits_check" CHECK (
  ("min_amount" IS NULL AND "max_amount" IS NULL AND "currency" IS NULL)
  OR ("min_amount" IS NOT NULL AND "max_amount" IS NOT NULL AND "currency" IS NOT NULL
      AND "min_amount" > 0 AND "min_amount" <= "max_amount" AND "currency" ~ '^[A-Z]{3}$')
);

-- Written by hand (YC3): a synced channel names a real country and currency, and a range that is not upside down; a max of
-- 0 is the provider's "no maximum" (schema.prisma, ProviderChannel).
ALTER TABLE "provider_channels" ADD CONSTRAINT "provider_channels_shape_check" CHECK (
  "country_code" ~ '^[A-Z]{2}$' AND "currency" ~ '^[A-Z]{3}$'
  AND ("min_amount" IS NULL OR "min_amount" >= 0)
  AND ("max_amount" IS NULL OR "max_amount" = 0 OR "max_amount" >= COALESCE("min_amount", 0))
);

-- Written by hand (YC3): a rate of zero or less is no rate: balances are divided by it (schema.prisma, ExchangeRate).
ALTER TABLE "exchange_rates" ADD CONSTRAINT "exchange_rates_positive_check" CHECK ("buy" > 0 AND "sell" > 0);

-- Written by hand (YC3): a person's confirmation says who and what proves it, and covers what its kind covers
-- (schema.prisma, CountryLaunchCheck).
ALTER TABLE "country_launch_checks" ADD CONSTRAINT "country_launch_checks_shape_check" CHECK (
  "country_code" ~ '^[A-Z]{2}$' AND btrim("evidence") <> '' AND btrim("recorded_by") <> ''
  AND CASE "check"
    WHEN 'SMS_DELIVERY' THEN "direction" IS NULL AND "payment_method" IS NULL
    WHEN 'IDENTITY_FLOW' THEN "direction" IS NULL AND "payment_method" IS NULL
    WHEN 'REFUND_ROUTE' THEN "direction" IS NOT NULL AND "direction" = 'BUY' AND "payment_method" IS NOT NULL
    WHEN 'LIVE_TRADE' THEN "direction" IS NOT NULL AND "payment_method" IS NOT NULL
    ELSE false
  END
);

-- Written by hand (YC1): the routes the app has always had. Inserted here, not by the app: a route someone later deletes or
-- turns off must stay off, and a first deploy must not refuse every trade until someone adds them.
INSERT INTO "trade_routes" ("id", "country_code", "direction", "payment_method", "provider", "enabled", "modified_by") VALUES
  (gen_random_uuid(), 'NG', 'BUY', 'BANK_TRANSFER', 'QUIDAX', true, 'SYSTEM'),
  (gen_random_uuid(), 'NG', 'SELL', 'BANK_TRANSFER', 'QUIDAX', true, 'SYSTEM');
