-- Proposals (docs-admin-design.md, section 6): what one admin asks for and another decides.
--
-- Safe on a live database: one new, empty table, which no customer request reads; admin_users is locked only for as long as
-- the two foreign keys take. If a lock cannot be had in 5 seconds the whole file rolls back: run
-- `prisma migrate resolve --rolled-back 20261221090000_admin_proposals`, then deploy again.
-- To undo: DROP TABLE "admin_proposals"; DROP FUNCTION admin_proposals_decided_once(); DROP TYPE "AdminProposalStatus";
-- What was decided stays in admin_audit_logs.
SET lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "AdminProposalStatus" AS ENUM ('OPEN', 'APPROVED', 'REFUSED', 'WITHDRAWN', 'STALE', 'EXPIRED');

-- CreateTable
CREATE TABLE "admin_proposals" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "status" "AdminProposalStatus" NOT NULL DEFAULT 'OPEN',
    "resource" TEXT NOT NULL,
    "resource_id" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "snapshot" JSONB NOT NULL,
    "summary" TEXT NOT NULL,
    "changes" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "proposed_by_id" UUID NOT NULL,
    "proposed_role_id" UUID NOT NULL,
    "proposed_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "decided_by_id" UUID,
    "decided_at" TIMESTAMPTZ,
    "decision_note" TEXT,

    CONSTRAINT "admin_proposals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "admin_proposals_proposed_at_id_idx" ON "admin_proposals"("proposed_at", "id");

-- CreateIndex
CREATE INDEX "admin_proposals_resource_resource_id_idx" ON "admin_proposals"("resource", "resource_id");

-- CreateIndex
CREATE INDEX "admin_proposals_proposed_by_id_idx" ON "admin_proposals"("proposed_by_id");

-- CreateIndex
CREATE INDEX "admin_proposals_decided_by_id_idx" ON "admin_proposals"("decided_by_id");

-- AddForeignKey
ALTER TABLE "admin_proposals" ADD CONSTRAINT "admin_proposals_proposed_by_id_fkey" FOREIGN KEY ("proposed_by_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_proposals" ADD CONSTRAINT "admin_proposals_decided_by_id_fkey" FOREIGN KEY ("decided_by_id") REFERENCES "admin_users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- One open proposal for a record and kind. A second one waits for the first to be decided.
CREATE UNIQUE INDEX "admin_proposals_one_open_key" ON "admin_proposals" ("kind", "resource", "resource_id") WHERE "status" = 'OPEN';

-- The rule of two people, held by the database as well as by the code: who decided is never who proposed, and an approval
-- or a refusal always has somebody who made it.
ALTER TABLE "admin_proposals" ADD CONSTRAINT "admin_proposals_two_people_check"
  CHECK ("decided_by_id" IS NULL OR "decided_by_id" <> "proposed_by_id");
ALTER TABLE "admin_proposals" ADD CONSTRAINT "admin_proposals_decider_check"
  CHECK (("status" IN ('APPROVED', 'REFUSED')) = ("decided_by_id" IS NOT NULL)
     AND ("status" = 'OPEN') = ("decided_at" IS NULL));

-- A proposal is decided once, and what was asked for never changes: an approver approves exactly what was proposed.
CREATE FUNCTION admin_proposals_decided_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'admin_proposals keeps every row' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status <> 'OPEN'
    OR (NEW.id, NEW.kind, NEW.resource, NEW.resource_id, NEW.input, NEW.snapshot, NEW.summary, NEW.changes, NEW.reason,
        NEW.proposed_by_id, NEW.proposed_role_id, NEW.proposed_at, NEW.expires_at)
    IS DISTINCT FROM
       (OLD.id, OLD.kind, OLD.resource, OLD.resource_id, OLD.input, OLD.snapshot, OLD.summary, OLD.changes, OLD.reason,
        OLD.proposed_by_id, OLD.proposed_role_id, OLD.proposed_at, OLD.expires_at)
  THEN
    RAISE EXCEPTION 'a proposal is decided once and never rewritten' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER admin_proposals_decided_once BEFORE UPDATE OR DELETE ON "admin_proposals"
  FOR EACH ROW EXECUTE FUNCTION admin_proposals_decided_once();
