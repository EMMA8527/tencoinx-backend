import { FiatCurrencyConfig, Prisma, UserProfile } from '@prisma/client';

/**
 * The country config a customer signed up with. Several countries share a currency (XOF, XAF, USD), so never look it up
 * by currency: the customer would get another country's limits. Profiles without a config fall back to their country.
 */
export async function findProfileFiatConfig(
  db: Pick<Prisma.TransactionClient, 'fiatCurrencyConfig'>,
  profile: Pick<UserProfile, 'fiatCurrencyConfigId' | 'countryCode'>,
): Promise<FiatCurrencyConfig | null> {
  if (profile.fiatCurrencyConfigId) {
    return db.fiatCurrencyConfig.findUnique({
      where: { id: profile.fiatCurrencyConfigId },
    });
  }
  return db.fiatCurrencyConfig.findFirst({
    where: { countryCode: profile.countryCode, isActive: true },
    orderBy: { id: 'asc' },
  });
}
