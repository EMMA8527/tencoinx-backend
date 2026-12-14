-- Undoes migration 20261223090100_support_and_compliance, after deploying the version before it. Refuses while a ticket, a
-- case, or a deposit closed by staff exists: they are records somebody needs. The enum values of 20261223090000 stay
-- (Postgres cannot remove one); nothing has them then.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM support_tickets) OR EXISTS (SELECT 1 FROM compliance_cases) THEN
    RAISE EXCEPTION 'there are support tickets or compliance cases: export them first';
  END IF;
  IF EXISTS (SELECT 1 FROM unmatched_deposits WHERE status::text = 'CLOSED_BY_STAFF')
    OR EXISTS (SELECT 1 FROM missing_wallet_deposits WHERE status::text = 'CLOSED_BY_STAFF') THEN
    RAISE EXCEPTION 'there are deposits closed by staff, which the version before cannot read';
  END IF;
END $$;
DROP TABLE support_messages, support_notes, support_tickets;
DROP TABLE compliance_case_notes, compliance_case_links, compliance_cases;
DROP FUNCTION compliance_cases_keep();
ALTER TABLE admin_proposals DROP COLUMN customer_id;
DROP TYPE "TransactionKind", "SupportTicketStatus", "SupportTicketPriority", "SupportTicketCategory", "ComplianceCaseType",
  "ComplianceCaseSeverity", "ComplianceCaseStatus", "ComplianceCaseSource", "ComplianceCaseOutcome", "ComplianceLinkKind";
DELETE FROM _prisma_migrations WHERE migration_name = '20261223090100_support_and_compliance';
COMMIT;
