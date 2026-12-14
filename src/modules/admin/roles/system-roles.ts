import {
  EVERYTHING,
  PERMISSION_KEYS,
  type Permission,
} from '../access/permissions';

export const SUPER_ADMIN = 'super-admin';

export type SystemRole = {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly permissions: readonly (Permission | typeof EVERYTHING)[];
};

/** The roles the server defines. Nobody can edit them; AdminRolesSeed brings the database in line when the app starts. */
export const SYSTEM_ROLES: readonly SystemRole[] = [
  {
    key: SUPER_ADMIN,
    name: 'Super Admin',
    description: 'Everything, including what is added later.',
    permissions: [EVERYTHING],
  },
  {
    key: 'compliance',
    name: 'Compliance',
    description:
      'Identity checks, compliance cases, restricted accounts and the review queue.',
    permissions: [
      'customers:view',
      'customers:view_private',
      'customers:manage',
      'kyc:view',
      'kyc:manage',
      'transactions:view',
      'reviews:view',
      'reviews:manage',
      'support:view',
      'compliance:view',
      'compliance:manage',
      'compliance:reports',
      'audit:view',
      'reports:view',
    ],
  },
  {
    key: 'finance',
    name: 'Finance',
    description: 'Transactions, reviews, fees, limits and rates.',
    permissions: [
      'customers:view',
      'transactions:view',
      'reviews:view',
      'reviews:manage',
      'settings:view',
      'settings:manage',
      'rates:view',
      'rates:manage',
      'countries:view',
      'assets:view',
      'approvals:decide',
      'reports:view',
    ],
  },
  {
    key: 'support',
    name: 'Support',
    description:
      'Answers support tickets: sees accounts and transactions, with contact details masked.',
    permissions: [
      'customers:view',
      'kyc:view',
      'transactions:view',
      'support:view',
      'support:manage',
    ],
  },
  {
    key: 'auditor',
    name: 'Auditor',
    description:
      'Sees everything but private contact details and suspicious-activity cases. Changes nothing.',
    permissions: PERMISSION_KEYS.filter((key) => key.endsWith(':view')),
  },
];
