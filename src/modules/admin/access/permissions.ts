/**
 * D-034, docs-admin-design.md section 3: everything an admin can be allowed to do. One list: the API's types, what a role may
 * hold, what endpoints ask for and what GET /permissions shows all come from it.
 */
export const PERMISSIONS = {
  'customers:view': [
    'Customers',
    'See customers',
    'Customer list and details, with email, phone and account numbers masked.',
  ],
  'customers:view_private': [
    'Customers',
    'See full contact details',
    "A customer's full email and phone. Every look is logged.",
  ],
  'customers:manage': [
    'Customers',
    'Manage customers',
    'Freeze, suspend and reactivate accounts, and sign customers out.',
  ],
  'kyc:view': [
    'Identity checks',
    'See identity checks',
    'Identity check status and history.',
  ],
  'kyc:manage': [
    'Identity checks',
    'Decide identity checks',
    'Approve or refuse identity checks held for review.',
  ],
  'transactions:view': [
    'Transactions',
    'See transactions',
    'Every wallet, crypto and trade transaction.',
  ],
  'reviews:view': [
    'Reviews',
    'See the review queue',
    'Items the system set aside for a person.',
  ],
  'reviews:manage': [
    'Reviews',
    'Work the review queue',
    'Propose how an item in the review queue is settled.',
  ],
  'settings:view': [
    'Controls',
    'See app controls',
    'Feature switches, limits and fees.',
  ],
  'settings:manage': [
    'Controls',
    'Change app controls',
    'Propose changes to switches, limits and fees.',
  ],
  'rates:view': [
    'Controls',
    'See exchange rates',
    'Exchange rates and where they come from.',
  ],
  'rates:manage': [
    'Controls',
    'Change exchange rates',
    'Propose exchange rate changes.',
  ],
  'countries:view': [
    'Controls',
    'See countries',
    'Countries, currencies and trade routes.',
  ],
  'countries:manage': [
    'Controls',
    'Change countries',
    'Propose changes to countries, currencies and trade routes.',
  ],
  'assets:view': [
    'Controls',
    'See crypto assets',
    'Crypto assets and networks.',
  ],
  'assets:manage': [
    'Controls',
    'Change crypto assets',
    'Propose changes to crypto assets and networks.',
  ],
  'approvals:decide': [
    'Approvals',
    'Approve changes',
    'Approve or refuse what another admin proposed.',
  ],
  'support:view': [
    'Support',
    'See support tickets',
    'What customers ask, what was answered, and the notes of staff.',
  ],
  'support:manage': [
    'Support',
    'Answer support tickets',
    'Reply, write notes, assign and resolve tickets, and refer them to compliance.',
  ],
  'compliance:view': [
    'Compliance',
    'See compliance cases',
    'Compliance cases and their notes.',
  ],
  'compliance:manage': [
    'Compliance',
    'Work compliance cases',
    'Open, assign, change and close cases, and decide the closing of one that needs two people.',
  ],
  'compliance:reports': [
    'Compliance',
    'Work confidential cases',
    'Cases that only named people may see, and what was reported.',
  ],
  'integrations:view': [
    'System',
    'See integrations',
    'Whether each provider is set up and answering. Never its keys.',
  ],
  'reports:view': ['Reports', 'See reports', 'Revenue, analytics and exports.'],
  'team:view': [
    'Team',
    'See staff and roles',
    'Who works here and what their roles allow.',
  ],
  'team:invite': [
    'Team',
    'Invite staff',
    'Invite someone to a role whose every permission you hold yourself.',
  ],
  'team:manage': [
    'Team',
    'Manage staff and roles',
    "Change roles, and disable staff whose role's every permission you hold yourself.",
  ],
  'audit:view': [
    'Team',
    'See the audit log',
    'Every sign-in, change and refusal by staff.',
  ],
  'system:view': ['System', 'See system health', 'Jobs, queues and errors.'],
} as const satisfies Record<
  string,
  readonly [group: string, label: string, description: string]
>;

export type Permission = keyof typeof PERMISSIONS;
/** As people know it: "Approve changes", not "approvals:decide". */
export const permissionLabel = (key: Permission): string => PERMISSIONS[key][1];
export const PERMISSION_KEYS = Object.keys(PERMISSIONS) as Permission[];

/** Holds everything, whatever is added later. Only the Super Admin system role has it; no role made by an admin can. */
export const EVERYTHING = '*';

export function isPermission(text: string): text is Permission {
  return Object.hasOwn(PERMISSIONS, text);
}

/** Whether `held`, a role's stored permissions, allows `wanted`. O(held). */
export function holds(held: readonly string[], wanted: string): boolean {
  return held.includes(EVERYTHING) || held.includes(wanted);
}

/**
 * Whether someone who holds `held` may grant, or manage somebody who has, `wanted`: every one of them, "*" included, must be
 * held. "*" itself is held only by "*": all the named ones together are not the same thing. O(held + wanted).
 */
export function holdsAll(
  held: readonly string[],
  wanted: readonly string[],
): boolean {
  const set = new Set(held);
  return set.has(EVERYTHING) || wanted.every((one) => set.has(one));
}
