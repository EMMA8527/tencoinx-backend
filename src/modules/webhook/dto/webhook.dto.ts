import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { DojahWebhook } from '../../../services/dojah/dojah.types';

export type { DojahWebhook };

/**
 * Webhook bodies are parsed here, not by the global ValidationPipe: providers add fields without notice, and refusing an
 * unknown field would make them retry a genuine event until they give up. The signature guard has already checked the
 * raw bytes, so these parsers only pick out the few fields each handler relies on.
 */

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

export type FlutterWaveWebhook = {
  event: string | null;
  /** Flutterwave's id of the charge or transfer, used only to fetch the real record. */
  dataId: string | null;
  /** Who sent a bank transfer. Only in the body, so it is saved for support and never acted on. */
  metaData: Prisma.InputJsonObject | null;
};

export function parseFlutterWaveWebhook(body: unknown): FlutterWaveWebhook {
  const root = asRecord(body);
  if (!root) throw new BadRequestException('Invalid webhook payload');

  const event =
    typeof root.event === 'string' && root.event.trim()
      ? root.event.trim()
      : null;
  const id = asRecord(root.data)?.id;
  const dataId =
    (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ||
    (typeof id === 'string' && /^\d{1,20}$/.test(id.trim()))
      ? String(id).trim()
      : null;

  return {
    event,
    dataId,
    metaData:
      (asRecord(root.meta_data) as Prisma.InputJsonObject | null) ?? null,
  };
}

export type OpenXSwitchWebhook = {
  method: string;
  params: JsonRecord;
};

/** Payload is { requestId, method, params }; params is checked field by field in openxswitch-webhook.ts. */
export function parseOpenXSwitchWebhook(body: unknown): OpenXSwitchWebhook {
  const root = asRecord(body);
  const params = asRecord(root?.params);
  if (
    !root ||
    typeof root.method !== 'string' ||
    !root.method.trim() ||
    !params
  ) {
    throw new BadRequestException(
      'Invalid webhook payload — body must include method and params',
    );
  }
  return { method: root.method.trim(), params };
}

export function parseDojahWebhook(body: unknown): DojahWebhook {
  const root = asRecord(body);
  if (!root) throw new BadRequestException('Invalid Dojah webhook payload');

  const text = (value: unknown) =>
    typeof value === 'string' && value.trim() ? value.trim() : null;
  return {
    referenceId: text(root.reference_id) ?? text(root.referenceId),
    verificationUrl: text(root.verification_url),
  };
}

export type QuidaxWebhook = {
  /** e.g. buy_transaction.successful. */
  event: string;
  /** Which order the event is about. Used only to find our buy and to dedupe; the order itself is re-fetched. */
  publicId: string | null;
  merchantReference: string | null;
  /** Refund events carry no public_id, only these. */
  refundReference: string | null;
};

/** Ramp payload is { event, data }. Identifiers are bounded and plain, so a body cannot smuggle text into a query or log. */
export function parseQuidaxWebhook(body: unknown): QuidaxWebhook {
  const root = asRecord(body);
  const data = asRecord(root?.data);
  const event =
    typeof root?.event === 'string' &&
    /^[a-z_.]{1,100}$/.test(root.event.trim())
      ? root.event.trim()
      : null;
  if (!root || !event || !data) {
    throw new BadRequestException(
      'Invalid webhook payload: body must include event and data',
    );
  }
  const id = (value: unknown) =>
    typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value.trim())
      ? value.trim()
      : null;
  return {
    event,
    publicId: id(data.public_id),
    merchantReference: id(data.merchant_reference),
    refundReference: id(data.refund_reference),
  };
}
