-- Quidax's Ghana ramp (D-026, D-027): the payment of a mobile money buy, what a person confirmed before Ghana opens, and
-- Ghana's three routes, switched off. Additive only: nothing existing is altered, dropped or rewritten.

-- CreateEnum
CREATE TYPE "RouteConfirmation" AS ENUM ('ACCOUNT_ENABLED', 'COST_AGREED', 'LICENCE_CONFIRMED');

-- CreateEnum
CREATE TYPE "MobileMoneyOperator" AS ENUM ('MTN', 'AIRTEL', 'VODAFONE');

-- CreateEnum
CREATE TYPE "MobileMoneyChargeState" AS ENUM ('READY', 'STARTING', 'AWAITING_APPROVAL', 'NEEDS_OTP', 'CHECKING_OTP', 'CONFIRMING', 'PAID', 'REFUSED', 'CLOSED');

-- CreateTable
CREATE TABLE "mobile_money_charges" (
    "id" UUID NOT NULL,
    "trade_id" UUID NOT NULL,
    "state" "MobileMoneyChargeState" NOT NULL DEFAULT 'READY',
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "operator" "MobileMoneyOperator",
    "phone_last_four" TEXT,
    "started_at" TIMESTAMPTZ,
    "note" TEXT,
    "otp_attempts" INTEGER NOT NULL DEFAULT 0,
    "otp_sent_at" TIMESTAMPTZ,
    "fee" DECIMAL(24,8),
    "deposit_id" TEXT,
    "earlier_deposit_id" TEXT,
    "checked_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "mobile_money_charges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trade_route_confirmations" (
    "id" UUID NOT NULL,
    "country_code" TEXT NOT NULL,
    "provider" "TradeProviderId" NOT NULL,
    "confirmation" "RouteConfirmation" NOT NULL,
    "passed" BOOLEAN NOT NULL,
    "evidence" TEXT NOT NULL,
    "recorded_by" TEXT NOT NULL,
    "recorded_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trade_route_confirmations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mobile_money_charges_trade_id_key" ON "mobile_money_charges"("trade_id");

-- CreateIndex
CREATE INDEX "trade_route_confirmations_country_code_provider_recorded_at_idx" ON "trade_route_confirmations"("country_code", "provider", "recorded_at");

-- AddForeignKey
ALTER TABLE "mobile_money_charges" ADD CONSTRAINT "mobile_money_charges_trade_id_fkey" FOREIGN KEY ("trade_id") REFERENCES "crypto_trade_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Written by hand: only a hint of the phone number is kept, an attempt is bounded, and anything but a charge that was never
-- asked for (or expired that way) says when, with which operator and for which number it was asked
-- (schema.prisma, MobileMoneyCharge; modules/crypto/lib/mobile-money-charge.ts).
ALTER TABLE "mobile_money_charges" ADD CONSTRAINT "mobile_money_charges_shape_check" CHECK (
  "attempt" BETWEEN 0 AND 5 AND "otp_attempts" BETWEEN 0 AND 5
  AND ("phone_last_four" IS NULL OR "phone_last_four" ~ '^[0-9]{4}$')
  AND ("fee" IS NULL OR "fee" >= 0)
  AND CASE WHEN "attempt" = 0
    THEN "state" IN ('READY', 'CLOSED')
    ELSE "state" <> 'READY' AND "operator" IS NOT NULL AND "phone_last_four" IS NOT NULL AND "started_at" IS NOT NULL
  END
);

-- Written by hand: a confirmation says who and what proves it (schema.prisma, TradeRouteConfirmation).
ALTER TABLE "trade_route_confirmations" ADD CONSTRAINT "trade_route_confirmations_shape_check" CHECK (
  "country_code" ~ '^[A-Z]{2}$' AND btrim("evidence") <> '' AND btrim("recorded_by") <> ''
);

-- Written by hand: Ghana's routes, OFF. Turned on only by scripts/quidax-ghana-routes.js, and refused even then while a
-- confirmation is missing (modules/crypto/trading/quidax-route-readiness.ts).
INSERT INTO "trade_routes" ("id", "country_code", "direction", "payment_method", "provider", "enabled", "modified_by") VALUES
  (gen_random_uuid(), 'GH', 'BUY', 'MOBILE_MONEY', 'QUIDAX', false, 'SYSTEM'),
  (gen_random_uuid(), 'GH', 'SELL', 'MOBILE_MONEY', 'QUIDAX', false, 'SYSTEM'),
  (gen_random_uuid(), 'GH', 'SELL', 'BANK_TRANSFER', 'QUIDAX', false, 'SYSTEM')
ON CONFLICT ("country_code", "direction", "payment_method") DO NOTHING;
