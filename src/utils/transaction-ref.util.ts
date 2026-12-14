import type { Prisma, TransactionKind } from '@prisma/client';

type Reader = Pick<
  Prisma.TransactionClient,
  'fiatTransaction' | 'cryptoTransaction' | 'cryptoTradeTransaction'
>;

/** Whose a transaction is and what it is called, whichever of the three tables it is in. Null: there is none. */
export function findTransactionRef(
  db: Reader,
  { kind, id }: { kind: TransactionKind; id: string },
): Promise<{ userId: string; reference: string } | null> {
  const query = {
    where: { id },
    select: { userId: true, reference: true },
  } as const;
  switch (kind) {
    case 'FIAT':
      return db.fiatTransaction.findUnique(query);
    case 'CRYPTO':
      return db.cryptoTransaction.findUnique(query);
    case 'TRADE':
      return db.cryptoTradeTransaction.findUnique(query);
  }
}
