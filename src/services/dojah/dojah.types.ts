/** The fields of a signed Dojah webhook the handler uses; see modules/webhook/dto/webhook.dto.ts. */
export type DojahWebhook = {
  referenceId: string | null;
  verificationUrl: string | null;
};

/**
 * A verification record as Dojah's `GET /api/v1/kyc/verification` returns it. Kept unknown on purpose: Dojah documents
 * only part of it, so every field is read defensively in dojah-verification.ts, where an unexpected shape can only send
 * the customer to review.
 */
export type DojahVerificationRecord = Record<string, unknown>;
