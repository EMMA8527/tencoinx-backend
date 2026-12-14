import type { Request } from 'express';
import { UAParser } from 'ua-parser-js';

export type ClientContext = {
  ipAddress?: string;
  userAgent?: string;
  deviceId?: string;
  deviceName?: string;
  platform?: string;
  metaData?: Record<string, unknown>;
};

export function clientContextFromRequest(req: Request): ClientContext {
  const userAgent = req.headers['user-agent'];
  const metaData = UAParser(userAgent);
  const { device, os, ua } = metaData;

  return {
    ipAddress: resolveIp(req),
    userAgent: ua,
    deviceId: JSON.stringify(ua),
    deviceName: device.model,
    platform: os.name,
    metaData: { ...metaData },
  };
}

/**
 * The client address for audit logs (B49): `req.ip`, which Express derives from X-Forwarded-For only through the
 * TRUST_PROXY hops configured in app.setup.ts, exactly as the rate limiter does. Reading X-Forwarded-For directly would
 * let any client write whatever address it likes into the audit log.
 */
function resolveIp(req: Request): string | undefined {
  return req.ip || undefined;
}

/** The session token of an `Authorization: Bearer <token>` header; null when there is none. */
export function bearerToken(header: string | undefined): string | null {
  if (!header?.startsWith('Bearer ')) return null;
  return header.slice(7).trim() || null;
}
