-- Support tickets and compliance cases (D-035; docs-admin-design.md, section 8), and whom a proposal is about (B330).
--
-- Existing rows: none is changed. Six new, empty tables and one nullable column on admin_proposals. The version of the
-- backend before this one ignores all of it.
--
-- Locks: the foreign keys stop writes to users and admin_users for as long as this file runs, a moment: the new tables are
-- empty and admin_proposals is small. BEGIN is written out because Prisma does not promise one transaction for a file: if
-- anything fails, such as a lock that cannot be had in 5 seconds, nothing is kept. Then run
-- `prisma migrate resolve --rolled-back 20261223090100_support_and_compliance`, and deploy again.
--
-- Going back: deploy the version before this one and leave the tables. scripts/rollback/20261223090100_support_and_compliance.sql
-- removes them, and refuses while they hold anything.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "TransactionKind" AS ENUM ('FIAT', 'CRYPTO', 'TRADE');

-- CreateEnum
CREATE TYPE "SupportTicketStatus" AS ENUM ('OPEN', 'WAITING_CUSTOMER', 'RESOLVED', 'CLOSED');

-- CreateEnum
CREATE TYPE "SupportTicketPriority" AS ENUM ('LOW', 'NORMAL', 'HIGH', 'URGENT');

-- CreateEnum
CREATE TYPE "SupportTicketCategory" AS ENUM ('DEPOSIT', 'WITHDRAWAL', 'CRYPTO', 'TRADE', 'IDENTITY', 'ACCOUNT', 'FEES', 'OTHER');

-- CreateEnum
CREATE TYPE "ComplianceCaseType" AS ENUM ('SUSPICIOUS_ACTIVITY', 'SANCTIONS', 'POLICY', 'COMPLAINT', 'REGULATORY', 'OTHER');

-- CreateEnum
CREATE TYPE "ComplianceCaseSeverity" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');

-- CreateEnum
CREATE TYPE "ComplianceCaseStatus" AS ENUM ('OPEN', 'IN_REVIEW', 'AWAITING_INFO', 'CLOSED');

-- CreateEnum
CREATE TYPE "ComplianceCaseSource" AS ENUM ('MANUAL', 'SUPPORT', 'REGULATOR', 'IDENTITY_CHECK');

-- CreateEnum
CREATE TYPE "ComplianceCaseOutcome" AS ENUM ('NO_ACTION', 'REPORTED', 'ACCOUNT_RESTRICTED', 'RESOLVED_WITH_CUSTOMER', 'OTHER');

-- CreateEnum
CREATE TYPE "ComplianceLinkKind" AS ENUM ('TRANSACTION', 'IDENTITY_CHECK', 'TICKET', 'CASE');

-- AlterTable
ALTER TABLE "admin_proposals" ADD COLUMN     "customer_id" UUID;

-- CreateTable
CREATE TABLE "support_tickets" (
    "id" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "category" "SupportTicketCategory" NOT NULL,
    "status" "SupportTicketStatus" NOT NULL DEFAULT 'OPEN',
    "priority" "SupportTicketPriority" NOT NULL DEFAULT 'NORMAL',
    "customer_id" UUID NOT NULL,
    "assignee_id" UUID,
    "transaction_kind" "TransactionKind",
    "transaction_id" UUID,
    "message_count" INTEGER NOT NULL DEFAULT 0,
    "last_message_at" TIMESTAMPTZ NOT NULL,
    "waiting_since" TIMESTAMPTZ,
    "last_staff_message_at" TIMESTAMPTZ,
    "customer_read_at" TIMESTAMPTZ,
    "first_reply_at" TIMESTAMPTZ,
    "resolved_at" TIMESTAMPTZ,
    "closed_at" TIMESTAMPTZ,
    "closed_by_customer" BOOLEAN NOT NULL DEFAULT false,
    "referred_at" TIMESTAMPTZ,
    "request_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_messages" (
    "id" UUID NOT NULL,
    "ticket_id" UUID NOT NULL,
    "sequence" INTEGER NOT NULL,
    "admin_id" UUID,
    "body" TEXT NOT NULL,
    "request_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_notes" (
    "id" UUID NOT NULL,
    "ticket_id" UUID NOT NULL,
    "admin_id" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "request_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "compliance_cases" (
    "id" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "type" "ComplianceCaseType" NOT NULL,
    "severity" "ComplianceCaseSeverity" NOT NULL,
    "status" "ComplianceCaseStatus" NOT NULL DEFAULT 'OPEN',
    "source" "ComplianceCaseSource" NOT NULL,
    "title" TEXT NOT NULL,
    "details" TEXT NOT NULL,
    "restricted" BOOLEAN NOT NULL DEFAULT false,
    "two_person_close" BOOLEAN NOT NULL DEFAULT false,
    "customer_id" UUID,
    "assignee_id" UUID,
    "created_by_id" UUID NOT NULL,
    "due_at" TIMESTAMPTZ,
    "report_authority" TEXT,
    "report_reference" TEXT,
    "reported_at" TIMESTAMPTZ,
    "recorded_by_id" UUID,
    "recorded_at" TIMESTAMPTZ,
    "outcome" "ComplianceCaseOutcome",
    "close_reason" TEXT,
    "closed_by_id" UUID,
    "closed_at" TIMESTAMPTZ,
    "request_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ,

    CONSTRAINT "compliance_cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "compliance_case_notes" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "admin_id" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "request_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "compliance_case_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "compliance_case_links" (
    "id" UUID NOT NULL,
    "case_id" UUID NOT NULL,
    "kind" "ComplianceLinkKind" NOT NULL,
    "record_id" UUID NOT NULL,
    "transaction_kind" "TransactionKind",
    "added_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "compliance_case_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "support_tickets_number_key" ON "support_tickets"("number");

-- CreateIndex
CREATE UNIQUE INDEX "support_tickets_request_key_key" ON "support_tickets"("request_key");

-- CreateIndex
CREATE INDEX "support_tickets_customer_id_last_message_at_id_idx" ON "support_tickets"("customer_id", "last_message_at", "id");

-- CreateIndex
CREATE INDEX "support_tickets_status_last_message_at_id_idx" ON "support_tickets"("status", "last_message_at", "id");

-- CreateIndex
CREATE INDEX "support_tickets_assignee_id_last_message_at_id_idx" ON "support_tickets"("assignee_id", "last_message_at", "id");

-- CreateIndex
CREATE INDEX "support_tickets_transaction_id_idx" ON "support_tickets"("transaction_id");

-- CreateIndex
CREATE INDEX "support_tickets_subject_idx" ON "support_tickets" USING GIN ("subject" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "support_messages_request_key_key" ON "support_messages"("request_key");

-- CreateIndex
CREATE INDEX "support_messages_admin_id_idx" ON "support_messages"("admin_id");

-- CreateIndex
CREATE UNIQUE INDEX "support_messages_ticket_id_sequence_key" ON "support_messages"("ticket_id", "sequence");

-- CreateIndex
CREATE UNIQUE INDEX "support_notes_request_key_key" ON "support_notes"("request_key");

-- CreateIndex
CREATE INDEX "support_notes_ticket_id_created_at_id_idx" ON "support_notes"("ticket_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "support_notes_admin_id_idx" ON "support_notes"("admin_id");

-- CreateIndex
CREATE UNIQUE INDEX "compliance_cases_number_key" ON "compliance_cases"("number");

-- CreateIndex
CREATE UNIQUE INDEX "compliance_cases_request_key_key" ON "compliance_cases"("request_key");

-- CreateIndex
CREATE INDEX "compliance_cases_created_at_id_idx" ON "compliance_cases"("created_at", "id");

-- CreateIndex
CREATE INDEX "compliance_cases_status_created_at_id_idx" ON "compliance_cases"("status", "created_at", "id");

-- CreateIndex
CREATE INDEX "compliance_cases_customer_id_created_at_id_idx" ON "compliance_cases"("customer_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "compliance_cases_assignee_id_created_at_id_idx" ON "compliance_cases"("assignee_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "compliance_cases_created_by_id_idx" ON "compliance_cases"("created_by_id");

-- CreateIndex
CREATE INDEX "compliance_cases_closed_by_id_idx" ON "compliance_cases"("closed_by_id");

-- CreateIndex
CREATE INDEX "compliance_cases_recorded_by_id_idx" ON "compliance_cases"("recorded_by_id");

-- CreateIndex
CREATE INDEX "compliance_cases_title_idx" ON "compliance_cases" USING GIN ("title" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "compliance_case_notes_request_key_key" ON "compliance_case_notes"("request_key");

-- CreateIndex
CREATE INDEX "compliance_case_notes_case_id_created_at_id_idx" ON "compliance_case_notes"("case_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "compliance_case_notes_admin_id_idx" ON "compliance_case_notes"("admin_id");

-- CreateIndex
CREATE INDEX "compliance_case_links_record_id_kind_idx" ON "compliance_case_links"("record_id", "kind");

-- CreateIndex
CREATE INDEX "compliance_case_links_added_by_id_idx" ON "compliance_case_links"("added_by_id");

-- CreateIndex
CREATE UNIQUE INDEX "compliance_case_links_case_id_kind_record_id_key" ON "compliance_case_links"("case_id", "kind", "record_id");

-- CreateIndex
CREATE INDEX "admin_proposals_customer_id_idx" ON "admin_proposals"("customer_id");

-- AddForeignKey
ALTER TABLE "admin_proposals" ADD CONSTRAINT "admin_proposals_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_assignee_id_fkey" FOREIGN KEY ("assignee_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_notes" ADD CONSTRAINT "support_notes_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_notes" ADD CONSTRAINT "support_notes_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_cases" ADD CONSTRAINT "compliance_cases_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_cases" ADD CONSTRAINT "compliance_cases_assignee_id_fkey" FOREIGN KEY ("assignee_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_cases" ADD CONSTRAINT "compliance_cases_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_cases" ADD CONSTRAINT "compliance_cases_recorded_by_id_fkey" FOREIGN KEY ("recorded_by_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_cases" ADD CONSTRAINT "compliance_cases_closed_by_id_fkey" FOREIGN KEY ("closed_by_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_case_notes" ADD CONSTRAINT "compliance_case_notes_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "compliance_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_case_notes" ADD CONSTRAINT "compliance_case_notes_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_case_links" ADD CONSTRAINT "compliance_case_links_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "compliance_cases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "compliance_case_links" ADD CONSTRAINT "compliance_case_links_added_by_id_fkey" FOREIGN KEY ("added_by_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------------------------------------------------
-- What Prisma cannot express
-- ---------------------------------------------------------------------------------------------------------------------

-- The staff's queue: what waits for us, the most urgent first, then the longest wait. Then everything else, newest first.
CREATE INDEX "support_tickets_queue_idx" ON "support_tickets" ("priority", "waiting_since", "id") WHERE "status" = 'OPEN';
CREATE INDEX "support_tickets_answered_idx" ON "support_tickets" ("last_message_at", "id") WHERE "status" <> 'OPEN';
-- What closes by itself.
CREATE INDEX "support_tickets_resolved_idx" ON "support_tickets" ("resolved_at") WHERE "status" = 'RESOLVED';

-- The times follow the status, so that none can be forgotten in a queue or closed without a time.
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_times_check" CHECK (
  ("status" = 'OPEN') = ("waiting_since" IS NOT NULL)
  AND ("status" = 'CLOSED') = ("closed_at" IS NOT NULL)
  AND ("status" <> 'RESOLVED' OR "resolved_at" IS NOT NULL)
  AND ("status" = 'CLOSED' OR NOT "closed_by_customer")
);
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_transaction_check"
  CHECK (("transaction_kind" IS NULL) = ("transaction_id" IS NULL));

ALTER TABLE "compliance_cases" ADD CONSTRAINT "compliance_cases_closed_check" CHECK (
  ("status" = 'CLOSED') = ("closed_at" IS NOT NULL)
  AND ("status" = 'CLOSED') = ("outcome" IS NOT NULL)
  AND ("status" = 'CLOSED') = ("closed_by_id" IS NOT NULL)
  AND ("status" = 'CLOSED') = ("close_reason" IS NOT NULL)
);
ALTER TABLE "compliance_cases" ADD CONSTRAINT "compliance_cases_type_check" CHECK (
  ("type" <> 'SUSPICIOUS_ACTIVITY' OR "restricted")
  AND ("type" <> 'SANCTIONS' OR "two_person_close")
  AND (NOT "restricted" OR "two_person_close")
);
ALTER TABLE "compliance_cases" ADD CONSTRAINT "compliance_cases_report_check" CHECK (
  ("reported_at" IS NULL) = ("report_authority" IS NULL) AND ("reported_at" IS NULL) = ("report_reference" IS NULL)
  AND ("reported_at" IS NULL) = ("recorded_by_id" IS NULL) AND ("reported_at" IS NULL) = ("recorded_at" IS NULL)
);
ALTER TABLE "compliance_case_links" ADD CONSTRAINT "compliance_case_links_kind_check"
  CHECK (("kind" = 'TRANSACTION') = ("transaction_kind" IS NOT NULL));

-- A case is never deleted, never opened again, and never loses what keeps it confidential or asks for two people.
CREATE FUNCTION compliance_cases_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'compliance_cases keeps every row' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- But for the time that says a note was written on it.
  IF OLD.status = 'CLOSED' AND to_jsonb(NEW) - 'updated_at' <> to_jsonb(OLD) - 'updated_at' THEN
    RAISE EXCEPTION 'a closed case does not change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (OLD.restricted AND NOT NEW.restricted) OR (OLD.two_person_close AND NOT NEW.two_person_close) THEN
    RAISE EXCEPTION 'a case does not become less confidential' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER compliance_cases_keep BEFORE UPDATE OR DELETE ON "compliance_cases"
  FOR EACH ROW EXECUTE FUNCTION compliance_cases_keep();

COMMIT;
