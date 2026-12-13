import { createHash, createHmac } from 'node:crypto';

/**
 * Yellow Card's request signature, YcHmacV1 (docs.yellowcard.engineering/docs/authentication-api):
 * base64(HMAC-SHA256(secret, timestamp + path + METHOD [+ base64(SHA256(body))])).
 *
 * - `path` is the full path including /business, without the query string (signing the query string is a documented 401).
 * - `body` is the exact bytes that are sent, or null when the request has none. The caller sends this same buffer.
 * - `timestamp` must be the very string sent as X-YC-Timestamp, within 5 minutes of Yellow Card's clock.
 *
 * Pure; O(body length).
 */
export function yellowCardHeaders(input: {
  apiKey: string;
  secretKey: string;
  timestamp: string;
  method: 'GET' | 'POST';
  path: string;
  body: Buffer | null;
}): { 'X-YC-Timestamp': string; Authorization: string } {
  const { apiKey, secretKey, timestamp, method, body } = input;
  const path = input.path.split('?', 1)[0];
  const hmac = createHmac('sha256', secretKey).update(
    `${timestamp}${path}${method}`,
  );
  if (body) hmac.update(createHash('sha256').update(body).digest('base64'));
  return {
    'X-YC-Timestamp': timestamp,
    Authorization: `YcHmacV1 ${apiKey}:${hmac.digest('base64')}`,
  };
}
