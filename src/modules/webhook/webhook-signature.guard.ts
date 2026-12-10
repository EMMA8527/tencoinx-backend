import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  type RawBodyRequest,
  ServiceUnavailableException,
  SetMetadata,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import {
  ApiKeyService,
  type WebhookProvider,
} from '../../services/api-key/api-key.service';
import { cleanJson } from '../../utils/text.util';

const WEBHOOK_PROVIDER_KEY = 'webhook_provider';

type SignatureScheme = {
  header: string;
  /** What the header must contain, given the exact bytes received. */
  expected: (rawBody: Buffer, secret: string) => string;
  /** The header is a hex digest whose letters may come in either case: compared as decoded bytes (hexDigestEqual). */
  hexAnyCase?: true;
};

const hmacSha256Hex = (rawBody: Buffer, secret: string) =>
  createHmac('sha256', secret).update(rawBody).digest('hex');

const SCHEMES: Record<WebhookProvider, SignatureScheme> = {
  // Flutterwave sends back the secret hash set in its dashboard and does not sign the body, so a valid header says nothing
  // about the contents: the handlers must fetch every fact from its API.
  flutterWave: { header: 'verif-hash', expected: (_rawBody, secret) => secret },
  openxswitch: { header: 'x-webhook-signature', expected: hmacSha256Hex },
  // Not x-dojah-signature-v2: that is a fixed hash of the API key, the same for every body.
  dojah: { header: 'x-dojah-signature', expected: hmacSha256Hex },
  // Quidax Ramp: hex HMAC-SHA256 of the exact raw body with the webhook secret (docs.quidax.io/docs/ramp-introduction).
  // Node lower-cases header names, so this matches X-Ramp-Signature.
  // Hex case is not documented, so upper and lower case are both accepted, compared as bytes.
  quidax: {
    header: 'x-ramp-signature',
    expected: hmacSha256Hex,
    hexAnyCase: true,
  },
};

/** Compares in constant time; hashing first hides the length as well. */
function safeEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

const SHA256_HEX = /^[0-9a-fA-F]{64}$/;

/**
 * A hex SHA-256 digest in either letter case, compared as the 32 bytes it encodes, in constant time. Anything that is not
 * exactly 64 hex digits fails before comparing, which reveals only that the header is malformed, nothing about the secret.
 */
export function hexDigestEqual(received: string, expectedHex: string): boolean {
  if (!SHA256_HEX.test(received) || !SHA256_HEX.test(expectedHex)) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(received, 'hex'),
    Buffer.from(expectedHex, 'hex'),
  );
}

function signatureMatches(
  scheme: SignatureScheme,
  signature: string,
  rawBody: Buffer,
  secret: string,
): boolean {
  const wanted = scheme.expected(rawBody, secret);
  return scheme.hexAnyCase
    ? hexDigestEqual(signature, wanted)
    : safeEqual(signature, wanted);
}

/**
 * Lets a webhook through only when it carries the provider's signature. Fails closed: without a configured secret every
 * request is refused. The 503 makes the provider retry, so events are not lost while the secret is being set.
 */
@Injectable()
export class WebhookSignatureGuard implements CanActivate {
  private readonly logger = new Logger(WebhookSignatureGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly apiKeys: ApiKeyService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const provider = this.reflector.get<WebhookProvider>(
      WEBHOOK_PROVIDER_KEY,
      context.getHandler(),
    );
    const scheme = SCHEMES[provider];
    const { header } = scheme;
    const request = context
      .switchToHttp()
      .getRequest<RawBodyRequest<Request>>();

    const secret = await this.apiKeys.getWebhookSecret(provider);
    if (!secret) {
      this.logger.error(
        `${provider} webhook refused: no webhook secret is configured`,
      );
      throw new ServiceUnavailableException('Webhook is not configured');
    }

    const signature = request.headers[header];
    if (
      typeof signature !== 'string' ||
      !request.rawBody ||
      !signatureMatches(scheme, signature, request.rawBody, secret)
    ) {
      this.logger.warn(
        `${provider} webhook refused: missing or wrong ${header}`,
      );
      throw new UnauthorizedException('Invalid webhook signature');
    }

    // Only after checking the raw bytes: a stray NUL in a bank name must not block a real deposit.
    request.body = cleanJson<unknown>(request.body);
    return true;
  }
}

export const SignedWebhook = (provider: WebhookProvider) =>
  applyDecorators(
    SetMetadata(WEBHOOK_PROVIDER_KEY, provider),
    UseGuards(WebhookSignatureGuard),
  );
