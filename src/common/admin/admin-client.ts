import type { Request } from 'express';

/** Who called the admin API, as the admin's own server reported it. */
export type AdminClient = {
  /** Null when that server sent no usable address. */
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly requestId: string | null;
};

/**
 * Filled by the gate alone (admin-gate.ts), after the server key was checked. Outside the request object, so no header,
 * body or other middleware can pretend to have passed it.
 */
const clients = new WeakMap<object, AdminClient>();

export function rememberAdminClient(req: Request, client: AdminClient): void {
  clients.set(req, client);
}

/** Null: this request did not come through the gate. */
export function adminClientOf(req: object): AdminClient | null {
  return clients.get(req) ?? null;
}
