import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Credential } from 'firebase-admin/app';
import { firebaseIosBundleId } from '../../config/env.config';
import { settleWithin } from '../../utils/timeout.util';
import { HttpClient } from '../http-client';
import { firebaseApp } from './firebase-app';

const INSTANCE_ID_BASE_URL = 'https://iid.googleapis.com';

/** Each of the two calls (Google's access token, then the import). The app is waiting, and retries at its next launch. */
const CALL_TIMEOUT_MS = 10_000;

/** Apple: hexadecimal bytes of no fixed length ("do not hard-code this size"); 32 bytes today. */
const APNS_TOKEN = /^(?:[0-9a-f]{2}){16,200}$/i;

/** An FCM token is opaque text; what is stored must be one printable word, within what the endpoint takes from Android. */
const FCM_TOKEN = /^[\x21-\x7e]{1,512}$/;

const UNAVAILABLE =
  'Push notifications cannot be turned on right now. Please try again later.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The FCM token in a batchImport answer for the one APNs token asked about:
 * `{ results: [{ apns_token, status: "OK", registration_token }] }`. Null for anything else, a token other than ours
 * included: storing it would send this customer's notifications to another phone. Pure.
 */
export function readImportedToken(
  answer: unknown,
  apnsToken: string,
): string | null {
  if (!isRecord(answer) || !Array.isArray(answer.results)) return null;
  const results: unknown[] = answer.results;
  const [result] = results;
  if (results.length !== 1 || !isRecord(result)) return null;
  const { apns_token, status, registration_token } = result;
  return status === 'OK' &&
    typeof apns_token === 'string' &&
    apns_token.toLowerCase() === apnsToken.toLowerCase() &&
    typeof registration_token === 'string' &&
    FCM_TOKEN.test(registration_token)
    ? registration_token
    : null;
}

/**
 * Turns an iPhone's APNs token into the FCM token firebase-admin can send to (D-030), with Google's Instance ID
 * `iid/v1:batchImport` (developers.google.com/instance-id/reference/server).
 *
 * GOOGLE REMOVES THIS API ON 2027-09-29. Before then the iPhone app must register with the FCM iOS SDK and send its
 * token as tokenType FCM; this service is then deleted.
 *
 * No token, Apple's or Google's, is ever logged.
 */
@Injectable()
export class ApnsTokenService implements OnModuleInit {
  private readonly logger = new Logger(ApnsTokenService.name);
  /** The seams the e2e check replaces: Google's access token, and the HTTP client. */
  credential: Pick<Credential, 'getAccessToken'> | null = null;
  http: Pick<HttpClient, 'post'> = new HttpClient({
    baseURL: INSTANCE_ID_BASE_URL,
  });

  onModuleInit(): void {
    this.credential = firebaseApp()?.options.credential ?? null;
    if (this.credential && !firebaseIosBundleId()) {
      this.logger.warn(
        'iPhones cannot register for push: FIREBASE_IOS_BUNDLE_ID is not set',
      );
    }
  }

  /**
   * The FCM token for `apnsToken`. 400 when it is not an APNs token; 503 when Firebase is not configured or Google does
   * not give one. `sandbox`: the token is from a development build. Makes network calls: never inside a transaction.
   */
  async toFcmToken(apnsToken: string, sandbox: boolean): Promise<string> {
    if (!APNS_TOKEN.test(apnsToken)) {
      throw new BadRequestException(
        'token must be an APNs device token in hexadecimal',
      );
    }
    const { credential } = this;
    const application = firebaseIosBundleId();
    if (!credential || !application) {
      this.logger.warn(
        'iPhone push token refused: Firebase or FIREBASE_IOS_BUNDLE_ID is not configured',
      );
      throw new ServiceUnavailableException(UNAVAILABLE);
    }

    const accessToken = await this.accessToken(credential);
    let answer: unknown;
    try {
      answer = await this.http.post<unknown>(
        '/iid/v1:batchImport',
        { application, sandbox, apns_tokens: [apnsToken] },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            access_token_auth: 'true',
          },
          timeout: CALL_TIMEOUT_MS,
          // Google may quote the token back in an error.
          secretBody: true,
        },
      );
    } catch {
      // HttpClient has logged the status; the error's own body is not logged, for the reason above.
      throw new ServiceUnavailableException(UNAVAILABLE);
    }

    const fcmToken = readImportedToken(answer, apnsToken);
    if (!fcmToken) {
      this.logger.error(
        `Google gave no usable FCM token for an iPhone (sandbox=${sandbox}): check the APNs key in Firebase and FIREBASE_IOS_BUNDLE_ID`,
      );
      throw new ServiceUnavailableException(UNAVAILABLE);
    }
    return fcmToken;
  }

  /** A short-lived OAuth token of the service account. google-auth-library keeps it until it is about to expire. */
  private async accessToken(
    credential: Pick<Credential, 'getAccessToken'>,
  ): Promise<string> {
    try {
      const result = await settleWithin(
        credential.getAccessToken(),
        CALL_TIMEOUT_MS,
      );
      if (result.settled) return result.value.access_token;
      // Nobody waits for it any more; without a handler its rejection would end the process.
      result.late.catch(() => undefined);
      this.logger.error('Google access token for push: no answer in time');
    } catch (error) {
      // The name only: the error can carry the signed request.
      this.logger.error(
        `Google access token for push refused: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
    }
    throw new ServiceUnavailableException(UNAVAILABLE);
  }
}
