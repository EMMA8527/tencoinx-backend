import { AuthRequest } from 'src/common/types/guards.types';
import { UAParser } from 'ua-parser-js';

export type ClientContext = {
  ipAddress?: string;
  userAgent?: string;
  deviceId?: string;
  deviceName?: string;
  platform?: string;
  metaData?: Record<string, any>;
};

export function clientContextFromRequest(req: AuthRequest): ClientContext {

  const metaData = UAParser(req.headers['user-agent']);

  const { device, os, ua } = metaData;

  return {
    ipAddress: resolveIp(req),
    userAgent: ua,
    deviceId: JSON.stringify(ua),
    deviceName: device.model,
    platform: os.name,
    metaData
  };
}

function resolveIp(req: AuthRequest): string | undefined {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }

  return (req as any)?.ip || (req as any)?.socket?.remoteAddress || undefined;
}
