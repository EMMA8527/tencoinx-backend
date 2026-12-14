import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import { rememberAdminClient } from './admin-client';

export const ADMIN_API_PATH = '/api/admin';

const REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;
const MAX_USER_AGENT = 256;

const digest = (text: string) => createHash('sha256').update(text).digest();

/** An address header as stored: null unless it is exactly one IP address. An IPv4 one written as IPv6 is turned back. */
export function readAddress(
  header: string | string[] | undefined,
): string | null {
  if (typeof header !== 'string') return null;
  const address = header.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  // A zone id ("fe80::1%eth0") names an interface, not a caller.
  return isIP(address) && !address.includes('%') ? address.toLowerCase() : null;
}

/**
 * The first thing every request to the admin API meets, before its body is read: it must carry the key only the admin's
 * server knows, or it is told, as for any address that does not exist, 404. So a stolen admin session is of no use
 * anywhere else, and the admin API cannot be found from outside.
 *
 * Digests are compared, so the time taken says nothing about the key or its length. The address in X-Admin-Client-Ip is
 * read only after that; X-Forwarded-For never is (it names the admin's server, or whatever the caller wrote).
 */
export function adminGate(serverKey: string | null) {
  const expected = serverKey === null ? null : digest(serverKey);
  return (req: Request, res: Response, next: NextFunction): void => {
    const given = req.headers['x-admin-server-key'];
    const trusted =
      expected !== null &&
      typeof given === 'string' &&
      timingSafeEqual(digest(given), expected);
    // Never reaches a log or an error report from here on.
    delete req.headers['x-admin-server-key'];
    if (!trusted) {
      const path = req.originalUrl.split('?')[0];
      res.status(404).json({
        statusCode: 404,
        timestamp: new Date().toISOString(),
        path,
        message: `Cannot ${req.method} ${path}`,
      });
      return;
    }
    const requestId = req.headers['x-request-id'];
    rememberAdminClient(req, {
      ipAddress: readAddress(req.headers['x-admin-client-ip']),
      userAgent: req.headers['user-agent']?.slice(0, MAX_USER_AGENT) ?? null,
      requestId:
        typeof requestId === 'string' && REQUEST_ID.test(requestId)
          ? requestId
          : null,
    });
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
}
