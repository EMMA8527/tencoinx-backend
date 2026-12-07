/** Runtime shape of PayoutAccount rows — avoids stale @prisma/client IDE types */
export type PayoutAccountRecord = {
  id: string;
  accountName: string;
  accountNumber: string;
  bankName: string;
  bankCode?: string | null;
  phonePrefix: string | null;
  methodType?: string;
  isDefault: boolean;
  isVerified?: boolean;
  status?: string;
  userId: string;
  paymentMethodId: string;
  createdAt: Date | null;
  updatedAt?: Date | null;
  paymentMethod?: { methodType?: string } | null;
};

export type PayoutAccountDelegate = {
  findMany(args?: Record<string, unknown>): Promise<PayoutAccountRecord[]>;
  findFirst(
    args: Record<string, unknown>,
  ): Promise<PayoutAccountRecord | null>;
  count(args?: Record<string, unknown>): Promise<number>;
  create(args: Record<string, unknown>): Promise<PayoutAccountRecord>;
  update(args: Record<string, unknown>): Promise<PayoutAccountRecord>;
  updateMany(args: Record<string, unknown>): Promise<{ count: number }>;
};

export type ProfileTransactionClient = {
  payoutAccount: PayoutAccountDelegate;
  paymentMethod: {
    findFirst(
      args: Record<string, unknown>,
    ): Promise<{ id: string; methodType?: string } | null>;
    create(args: { data: Record<string, unknown> }): Promise<{ id: string }>;
  };
  userProfile: {
    update(args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }): Promise<{ id: string }>;
  };
};

export function asProfileTransactionClient(
  tx: unknown,
): ProfileTransactionClient {
  return tx as ProfileTransactionClient;
}
