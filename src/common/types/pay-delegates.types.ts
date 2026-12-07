
export type WalletTransactionRecord = {
  id: string;
  reference: string;
  type: string;
  status: string;
  method: string;
  amount: string;
  fee: string;
  totalAmount: string;
  currency: string;
  description?: string | null;
  metaData?: unknown;
  counterpartyId?: string | null;
  counterpartyLabel?: string | null;
  payoutAccountId?: string | null;
  userId: string;
  createdAt: Date;
  completedAt?: Date | null;
};

export type MoneyRequestRecord = {
  id: string;
  reference: string;
  amount: string;
  currency: string;
  note?: string | null;
  status: string;
  requestMethod: string;
  shareLink?: string | null;
  expiresAt?: Date | null;
  createdAt: Date;
  respondedAt?: Date | null;
  requesterId: string;
  recipientId: string;
  requester?: {
    id: string;
    username: string | null;
    firstName: string;
    lastName: string;
    otherName: string | null;
    profile?: { currencyCode: string | null } | null;
  };
  recipient?: {
    id: string;
    username: string | null;
    firstName: string;
    lastName: string;
    otherName: string | null;
  };
};

export type WalletTransactionDelegate = {
  create(args: { data: Record<string, unknown> }): Promise<WalletTransactionRecord>;
  findMany(args?: Record<string, unknown>): Promise<WalletTransactionRecord[]>;
  findFirst(args: Record<string, unknown>): Promise<WalletTransactionRecord | null>;
  update(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<WalletTransactionRecord>;
};

export type MoneyRequestDelegate = {
  create(args: { data: Record<string, unknown> }): Promise<MoneyRequestRecord>;
  findMany(args?: Record<string, unknown>): Promise<MoneyRequestRecord[]>;
  findFirst(args: Record<string, unknown>): Promise<MoneyRequestRecord | null>;
  update(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<MoneyRequestRecord>;
};

