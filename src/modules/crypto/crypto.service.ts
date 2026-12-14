import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { lockFiatWallets } from '../pay/ledger/fiat-ledger';
import { assertWithinKycLimits } from '../pay/limits/kyc-limits';
import { GetAssetsDto, GetTokensDto, GetWalletsDto } from './dto/wallets.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  EstimateWithdrawFeeDto,
  GetWithdrawAssetsDto,
} from './dto/withdraw.dto';
import {
  BuyCryptoDto,
  SellCryptoDto,
  GetTradeQuoteDto,
  GetTradeRatesDto,
  RetryMobileMoneyDto,
  SubmitMobileMoneyOtpDto,
} from './dto/crypto-trade.dto';
import { CryptoTransactionHistoryQueryDto } from './dto/crypto-transaction.dto';
import { formatCryptoTransactionHistoryItem } from './utils/crypto-transaction-history.util';
import { applyBuyFeeToRate } from './utils/trade-rate.util';
import {
  BUY_DESTINATION_NOT_OWN,
  BUY_MEMO_WALLET_UNSUPPORTED,
  BUY_NETWORK_UNAVAILABLE,
  type BuyDestination,
  isOwnWalletAddress,
} from './lib/buy-destination';
import {
  CryptoSaleState,
  CryptoTradeTransaction,
  CryptoTransaction,
  CryptoWallet,
  GenericStatus,
  PaymentMethodType,
  PayoutAccount,
  Prisma,
  TradeDirection,
  TradeProviderId,
  TransactionStatus,
  TransactionType,
  User,
} from '@prisma/client';
import { AuthRequest } from 'src/common/types/guards.types';
import { TradeableAssetService } from 'src/services/tradeable-asset/tradeable-asset.service';
import { logUserActivity, USER_ACTIVITY } from 'src/utils/user-activity.util';
import { ExchangeRateService } from 'src/services/exchange-rate/exchange-rate.service';
import { NotificationService } from 'src/services/notification/notification.service';
import { MobileMoneyBuys } from './trading/mobile-money-buys.service';
import {
  quidaxCurrencyOfCountry,
  quidaxMethods,
} from 'src/services/quidax/quidax-currencies';
import {
  isMobileMoneyBuy,
  paymentView,
  type PaymentView,
} from './lib/mobile-money-charge';
import type {
  PlacedBuy,
  PlacedSell,
  SellQuoteInput,
  TradeCustomer,
  TradeProvider,
} from './trading/trade-provider';
import { TradeProviders } from './trading/trade-providers.service';
import {
  type NewTradeRoute,
  TradeRoutes,
} from './trading/trade-routes.service';
import {
  freshBuyMerchantReference,
  freshSaleMerchantReference,
  merchantReference,
} from './lib/merchant-reference';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from 'src/redis/redis.constants';
import { acquireLease } from 'src/redis/redis-lock';
import { findActiveWallet } from './lib/active-wallet';
import { canonicalChain, canonicalTokenSymbol } from './lib/chains';
import { walletIdempotencyKey } from './lib/wallet-provider-keys';
import { PRICE_FEED, type PriceFeed } from './wallets/price-feed';
import {
  assertRecipientPays,
  type SendResult,
  type WalletProvider,
} from './wallets/wallet-provider';
import { WalletProviders } from './wallets/wallet-providers.service';
import { nothingDone, nothingDoneOn503 } from 'src/common/errors/nothing-done';
import {
  withdrawalReplayFailed,
  withdrawalReplayGone,
} from 'src/common/errors/withdrawal-replay-gone';
import {
  type ChainDirectory,
  lookupStoredChain,
  companyChain,
  type ChainIdentity,
  type ChainIndex,
  type ChainLookup,
  resolveTradeChain,
} from './wallets/chain-index';
import {
  decimalString,
  exactMinus,
  exactTimes,
  parseDecimal,
} from 'src/utils/decimal.util';
import { containsIgnoreCase, equalsIgnoreCase } from 'src/utils/query.util';
import { bestEffort } from 'src/utils/best-effort.util';
import {
  assertAccountActive,
  assertFundsMovable,
  assertFundsNotLocked,
} from '../../utils/row-locks.util';
import { limitPriceMaxAgeMs } from '../../config/env.config';
import { portfolioHoldings, withdrawableLines } from './lib/spendable-balances';
import { generateReference } from 'src/utils/money.util';
import { redactForLog } from 'src/utils/text.util';
import { CRYPTO_TX_STATUS, lockCryptoWallet } from './lib/crypto-wallet-lock';
import {
  applySaleSendOutcome,
  grossUpForNetworkFee,
  maskAccountNumber,
  namesMatch,
  notifySaleSendOutcome,
  saleNameMismatch,
} from './lib/crypto-sale';
import {
  readStoredVerifiedName,
  STORED_VERIFIED_NAME_SELECT,
  type VerifiedName,
} from 'src/utils/name-match.util';
import {
  requireVerifiedIdentity,
  requireVerifiedName,
  VERIFY_BEFORE,
} from 'src/utils/verified-name.util';

export interface CryptoPortfolioAsset {
  tokenName: string;
  tokenSymbol: string;
  /** Everything held, on every wallet, what pending withdrawals are about to take included. */
  balance: string;
  /** B298 (additive): what can be sent or sold now (lib/spendable-balances.ts). Never more than `balance`. */
  available: string;
  /** Plain decimal, never an exponent (B24): "0.00000001", not "1e-8". 0 when `hasPrice` is false. */
  balanceInUsd: string;
  /** B326 (additive): false when we have no price for the coin, so its 0 is not a value and the total leaves it out. */
  hasPrice: boolean;
}

export interface CryptoPortfolio {
  assets: CryptoPortfolioAsset[];
  /** Kept a number for the app (B31): the exact total rounded to cents once, at the boundary. */
  totalInUsd: number;
  /** The exact total as a plain decimal string (additive). */
  totalInUsdExact: string;
}

/** USD values are shown to 8 places: enough for a satoshi's worth, and never an exponent. */
const USD_DISPLAY_PLACES = 8;

function usdString(value: Prisma.Decimal): string {
  return decimalString(
    value.toDecimalPlaces(USD_DISPLAY_PLACES, Prisma.Decimal.ROUND_HALF_UP),
  );
}

/** Stablecoins priced at 1 USD when the price feed has no entry for them. */
const USD_PEGGED: ReadonlySet<string> = new Set(['USDT', 'USDC', 'USD']);

/** B74: how long one request may hold the right to create a customer's wallet on a chain, and how long others wait. */
const WALLET_CREATE_LEASE_MS = 45_000;
const WALLET_CREATE_WAIT_MS = 40_000;
const WALLET_CREATE_POLL_MS = 150;

const limitText = (limit: Prisma.Decimal | number): string =>
  typeof limit === 'number' ? limit.toLocaleString() : decimalString(limit);

const isTransactionType = (value: string): value is TransactionType =>
  Object.hasOwn(TransactionType, value);

/** Digits, optionally a point and more digits. No sign, exponent, hex (0x), binary (0b) or octal (0o): Decimal accepts all of those. */
const PLAIN_DECIMAL = /^\d{1,40}(?:\.\d{1,40})?$/;

/** A crypto amount as typed by the customer (B42): a plain decimal string, or null. */
export function parsePlainCryptoAmount(value: string): Prisma.Decimal | null {
  return PLAIN_DECIMAL.test(value) ? parseDecimal(value) : null;
}

/**
 * M-1: what a customer's crypto history shows. A deposit flagged for review (its chain did not match its wallet, say) is
 * not settled money, so it is left out of the list, the count, the totals and the lookup by reference until a person
 * settles it. A withdrawal under review stays visible: the customer started it and its amount is still held.
 */
export const CUSTOMER_VISIBLE_CRYPTO = {
  NOT: [{ needsReview: true, type: TransactionType.DEPOSIT }],
} satisfies Prisma.CryptoTransactionWhereInput;

/**
 * D-030: whether a read may show this customer their own wallet address, which anyone can send crypto to. History never
 * fails for an unverified identity; it leaves that address out. O(1).
 */
const mayReceiveCrypto = (user: AuthRequest['user']): boolean =>
  user.profile?.identityVerified === true;

@Injectable()
export class CryptoService {
  private readonly logger = new Logger(CryptoService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly walletProviders: WalletProviders,
    @Inject(PRICE_FEED) private readonly priceFeed: PriceFeed,
    private readonly tradeRoutes: TradeRoutes,
    private readonly mobileMoneyBuys: MobileMoneyBuys,
    private readonly tradeProviders: TradeProviders,
    private readonly tradeableAssetService: TradeableAssetService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly notifications: NotificationService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /**
   * The chains we offer: those of the company new wallets are made at. The app picks from this list, so what it sends is
   * read against it. A wallet's own company is asked with that company's own name for the wallet's chain (walletChain).
   */
  private async offeredChains(): Promise<ChainDirectory> {
    return (await this.walletProviders.forNewWallets()).chains;
  }

  /**
   * B83/L3: the canonical chain for whatever the app sent (a chain's name or slug, any case), from the offered list.
   * A chain that is not listed is a 400, before anything is created or sent. L-3: so is a text more than one chain
   * answers to (a display name equal to another chain's slug, say); the chain's exact slug always resolves.
   */
  private async requireChain(
    requested: string,
    chains?: ChainDirectory,
  ): Promise<ChainIdentity> {
    const found = await (chains ?? (await this.offeredChains())).resolve(
      requested,
    );
    switch (found.kind) {
      case 'found':
        return found.chain;
      case 'ambiguous':
        throw new BadRequestException(
          `Chain "${requested}" matches more than one network. Send the network's slug instead.`,
        );
      case 'unknown':
        throw new BadRequestException(`Unsupported chain: ${requested}`);
      default: {
        const unreachable: never = found;
        throw new Error(
          `Unhandled chain lookup ${JSON.stringify(unreachable)}`,
        );
      }
    }
  }

  /**
   * M-2 / B88: the stored chain key (the canonical slug) a read filter means. A filter is never a reason to fail: a text
   * the list does not resolve, or a list that is unavailable, filters by the text as given (canonical form), which is
   * what rows written before B83 hold. O(1) after the list is cached.
   */
  private async chainFilterKey(requested: string): Promise<string> {
    const found = await this.offeredChains()
      .then((chains) => chains.resolve(requested))
      .catch((): ChainLookup => ({ kind: 'unknown' }));
    return found.kind === 'found'
      ? found.chain.chain
      : canonicalChain(requested);
  }

  async getAssets(req: AuthRequest, query: GetAssetsDto) {
    return {
      data: await this.getPortfolio(req.user.id, query),
    };
  }

  /**
   * Crypto holdings grouped by token, valued at live USD prices, in exact Decimal (B24, B31): a balance and a price are
   * multiplied once, summed exactly, and rounded only for display. `balance` and the totals are what the customer owns;
   * `available` is what they can send (B298). Optional token and chain filters (the app's API client
   * sends them as query parameters). One grouped query plus one price call; O(tokens).
   */
  async getPortfolio(
    userId: string,
    filter: GetAssetsDto = {},
  ): Promise<CryptoPortfolio> {
    const holdings = await portfolioHoldings(this.prisma, userId, {
      token: filter.token || null,
      chain: filter.chain ? await this.chainFilterKey(filter.chain) : null,
    });

    const prices = await this.usdPrices();
    let total = new Prisma.Decimal(0);
    const assets: CryptoPortfolioAsset[] = holdings.map((holding) => {
      const { balance } = holding;
      // No price (feed down, or a token it does not list): valued at 0, never guessed, and said so (hasPrice).
      const price = prices.get(holding.tokenSymbol.toUpperCase());
      const value = balance.times(price ?? 0);
      total = total.plus(value);
      return {
        tokenName: holding.tokenName,
        tokenSymbol: holding.tokenSymbol,
        balance: decimalString(balance),
        available: decimalString(holding.available),
        balanceInUsd: usdString(value),
        hasPrice: price !== undefined,
      };
    });

    return {
      assets,
      totalInUsd: total
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
        .toNumber(),
      totalInUsdExact: usdString(total),
    };
  }

  /**
   * USD price per token from the price feed, as exact Decimals; stablecoins fall back to 1. A price that is not a positive
   * plain number is dropped. Empty (stablecoins only) when the feed is down, or has only prices older than `maxAgeMs`.
   * O(tokens).
   */
  private async usdPrices(
    coins?: string,
    maxAgeMs?: number,
  ): Promise<Map<string, Prisma.Decimal>> {
    const response = await this.priceFeed
      .getFiatPrices(
        { baseCurrency: 'USD', ...(coins ? { coins } : {}) },
        { maxAgeMs },
      )
      .catch((error: unknown) => {
        this.logger.warn(`USD price feed unavailable: ${redactForLog(error)}`);
        return null;
      });
    const prices = new Map<string, Prisma.Decimal>();
    for (const symbol of USD_PEGGED) prices.set(symbol, new Prisma.Decimal(1));
    const data: unknown = response?.data;
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const [symbol, raw] of Object.entries(data)) {
        const price = parseDecimal(raw);
        if (price?.greaterThan(0)) prices.set(symbol.toUpperCase(), price);
      }
    }
    return prices;
  }

  /**
   * Holds an amount of a token to limits in USD, at a recent price (B325), compared exactly. No price means no check, so a
   * refusal (503): never priced at a guess. Returns the price used. For a new send or sale only, after its replay lookup
   * and before anything is held or placed: the refusal says nothing was done.
   */
  private async assertWithinUsdLimit(
    amount: Prisma.Decimal,
    token: string,
    min: number,
    max: number,
  ): Promise<Prisma.Decimal> {
    const price = (await this.usdPrices(token, limitPriceMaxAgeMs())).get(
      token,
    );
    if (!price) {
      throw nothingDone(
        `We cannot price ${token} right now. Please try again shortly.`,
      );
    }
    this.assertWithinLimit(exactTimes(amount, price), min, max, 'USD');
    return price;
  }

  /** D-030: an address to receive crypto is given out, and a wallet made, only for a verified identity. */
  async getWallets(req: AuthRequest, payload: GetWalletsDto) {
    this.requireIdentity(req.user, VERIFY_BEFORE.cryptoReceive, 'Receiving');
    return {
      data: toWalletResponse(await this.ensureWallet(req.user, payload.chain)),
    };
  }

  /**
   * The customer's wallet on a chain, created on first use (B74). Many requests at once (two screens, two instances, a
   * double tap) end with one row and one provider wallet:
   * 1. One request takes a short Redis lease for (customer, chain) and creates; the others wait for its row. Waiting does
   *    not hold a database connection.
   * 2. The call to the company carries a key derived from (customer, chain), so even a second call (a lease that expired
   *    mid-call, Redis flushed) gets the wallet already made.
   * 3. The unique (user_id, chain) index on active wallets is the last word: a losing insert reads the winner's row.
   * Redis being down refuses (503) rather than skipping step 1; steps 2 and 3 would still hold.
   *
   * B83/L3: whatever the app sends ("Tron", "TRON", "tron", or a chain's display name) is resolved to OpenXSwitch's slug
   * first. The row, the lease, the idempotency key and the create body all use the slug, so one chain is one wallet.
   */
  async ensureWallet(user: User, rawChain: string): Promise<CryptoWallet> {
    const provider = await this.walletProviders.forNewWallets();
    const identity = await this.requireChain(rawChain, provider.chains);
    const { chain } = identity;
    const find = () => findActiveWallet(this.prisma, user.id, chain);

    const existing = await find();
    if (existing) return existing;

    const lease = await acquireLease(
      this.redis,
      `crypto-wallet-create:${user.id}:${chain}`,
      WALLET_CREATE_LEASE_MS,
    );
    if (!lease) {
      const deadline = Date.now() + WALLET_CREATE_WAIT_MS;
      while (Date.now() < deadline) {
        await new Promise((resolve) =>
          setTimeout(resolve, WALLET_CREATE_POLL_MS),
        );
        const made = await find();
        if (made) return made;
      }
      throw new ServiceUnavailableException(
        'Your wallet is still being set up. Please try again in a moment.',
      );
    }
    try {
      return (
        (await find()) ?? (await this.createWallet(provider, user, identity))
      );
    } finally {
      await lease.release().catch((error: unknown) => {
        this.logger.warn(
          `Wallet creation lease release failed (it expires on its own): ${redactForLog(error)}`,
        );
      });
    }
  }

  /**
   * Creates the wallet at `provider` and stores it, with the company it belongs to for life. Call through ensureWallet
   * only. 503 when the company does not make it. The company gets its own name for the chain (`slug`); our row and key use ours (`chain`).
   */
  private async createWallet(
    provider: WalletProvider,
    user: User,
    { chain, slug }: ChainIdentity,
  ): Promise<CryptoWallet> {
    const userId = user.id;
    const refId = user.walletRefId;

    // Refused, timed out or unreadable: nothing is stored, and the next request asks with the same key, so a wallet made
    // by a request whose answer was lost is the one it gets.
    const created = await provider
      .createAddress({
        refId,
        chain: slug,
        idempotencyKey: walletIdempotencyKey(provider.id, userId, chain),
      })
      .catch((error: unknown) => {
        this.logger.error(
          `${provider.name} made no ${chain} wallet for user=${userId}: ${redactForLog(error)}`,
        );
        throw new ServiceUnavailableException(
          'We could not set up your wallet right now. Please try again shortly.',
        );
      });

    let wallet: CryptoWallet;
    try {
      wallet = await this.prisma.cryptoWallet.create({
        data: {
          provider: provider.id,
          refId,
          walletId: created.walletId,
          chain,
          name: created.name,
          isEvmCompatible: created.isEvmCompatible,
          protocol: created.protocol,
          address: created.address,
          userId,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const winner = await findActiveWallet(this.prisma, userId, chain);
        if (winner) return winner;
      }
      throw error;
    }

    await logUserActivity(this.prisma, {
      userId,
      action: USER_ACTIVITY.CRYPTO_WALLET_CREATED,
      description: `${chain} wallet created (${wallet.address})`,
    });

    return wallet;
  }

  /**
   * What the customer can send: the non-zero balance lines of their active wallets, grouped by token. There is one such
   * line per token and chain (one active wallet per chain, one line per wallet and token). Coins still on a wallet that
   * only receives are in the portfolio but not here, because a withdrawal would be refused: it leaves from the active
   * wallet. Each chain entry keeps `name` (the stored slug, which the
   * app sends back as the withdrawal's chain) and, B2.3 F4 (additive), `chainName`: OpenXSwitch's display name for it,
   * or the slug when the list is unavailable or does not resolve it (chainDisplayNames never fails). B253: `balance` is
   * what is held there, which the app also shows as a holding; `available` (additive) is what can be sent now, the
   * figure for "Max".
   */
  async getWithdrawableAssets(req: AuthRequest) {
    const user = req.user;

    const [assets, chainName] = await Promise.all([
      withdrawableLines(this.prisma, user.id),
      this.chainDisplayNames(),
    ]);

    // Group by symbol to extract distinct tokens and their blockchains
    const tokensMap = new Map<
      string,
      {
        symbol: string;
        name: string;
        decimals: number;
        blockchains: {
          name: string;
          chainName: string;
          balance: string;
          available: string;
        }[];
      }
    >();
    for (const asset of assets) {
      const token = tokensMap.get(asset.tokenSymbol) ?? {
        symbol: asset.tokenSymbol,
        name: asset.tokenName,
        decimals: asset.decimals,
        blockchains: [],
      };
      tokensMap.set(asset.tokenSymbol, token);
      token.blockchains.push({
        name: asset.chain,
        chainName: chainName(asset.chain),
        balance: decimalString(asset.balance),
        available: decimalString(asset.available),
      });
    }

    return {
      data: Array.from(tokensMap.values()),
    };
  }

  async withdrawAssets(req: AuthRequest, payload: GetWithdrawAssetsDto) {
    const user = req.user;

    // D-030: before any lookup, provider call or hold. Only a key already recorded skips it: that request can replay the
    // first answer or be refused (withdrawalReplayOnly), never send, and a customer must be able to learn what happened.
    if (!req.withdrawalReplayOnly) {
      this.requireIdentity(user, VERIFY_BEFORE.cryptoSend, 'Crypto withdrawal');
    }

    const tokenSymbol = canonicalTokenSymbol(payload.token);
    const { address } = payload;

    const amount = parsePlainCryptoAmount(payload.amount);
    if (!amount?.greaterThan(0)) {
      throw new BadRequestException(
        'Enter the amount as a plain number greater than zero',
      );
    }

    // B83 / M-2: the wallet, its balance line and the withdrawal row are all stored under the chain's slug; the app may
    // name the chain either way, so it is resolved before anything is looked up or compared, replays included. A list we
    // do not have refuses with "nothing done" only for a key the interceptor did not find recorded.
    const { chain: chainKey } = await nothingDoneOn503(
      () => this.requireChain(payload.chain),
      !req.withdrawalReplayOnly,
    );

    // B66: the same key again replays the first answer, as fiat withdrawals do, instead of refusing it as a duplicate.
    if (await this.replayCryptoWithdrawal(user.id, payload, amount, chainKey)) {
      return CRYPTO_WITHDRAWAL_ACCEPTED;
    }
    // B69: let through without the 2-minute slot as a replay, but the first withdrawal was released in between.
    if (req.withdrawalReplayOnly) throw withdrawalReplayGone();
    assertFundsNotLocked(user);

    const wallet = await findActiveWallet(this.prisma, user.id, chainKey);
    if (!wallet) throw new BadRequestException('Wallet not found');

    // B250: in USD, as the sale's are. Before the hold, after the replay: an accepted send keeps its answer whatever the
    // price or the settings do next. A sale's own send does not come this way; the sale has its limits.
    const { cryptoSendMin, cryptoSendMax } = req.platformSettings;
    await this.assertWithinUsdLimit(
      amount,
      tokenSymbol,
      cryptoSendMin,
      cryptoSendMax,
    );

    // B62: before the hold. With no key configured this refuses (503) and nothing is held.
    const source = await this.sendingSource(wallet);
    let withdrawal: CryptoTransaction;
    try {
      ({ withdrawal } = await this.recordWithdrawal(
        wallet,
        {
          idempotencyKey: payload.idempotencyKey,
          token: payload.token,
          address,
          note: payload.note,
        },
        amount,
        source.accountRef,
      ));
    } catch (error) {
      // Another request with this key recorded it first (seen under the lock, or by the unique index): only that one
      // sends; this one answers as it did.
      if (
        error instanceof IdempotencyTwinRecorded ||
        (error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002')
      ) {
        if (
          await this.replayCryptoWithdrawal(user.id, payload, amount, chainKey)
        ) {
          return CRYPTO_WITHDRAWAL_ACCEPTED;
        }
      }
      throw error;
    }
    const { reference } = withdrawal;

    await this.sendRecordedWithdrawal({
      withdrawal,
      wallet,
      source,
      address,
      amount,
      tokenSymbol,
    });

    // The 2-minute limit was claimed by WithdrawalRateLimitInterceptor before this ran; nothing to record here.
    await bestEffort(
      this.logger,
      `Withdrawal notification for ${reference}`,
      () =>
        this.notifications.notify({
          kind: 'crypto.withdraw.initiated',
          userId: user.id,
          cryptoTransactionId: withdrawal.id,
        }),
    );

    return CRYPTO_WITHDRAWAL_ACCEPTED;
  }

  /**
   * Sends a withdrawal recordWithdrawal has recorded (and so holds), through the wallet's own company. The one send path for withdrawals and
   * sales (B26). Resolves when the company accepted it, or when the outcome is unclear: the row then stays pending and
   * keeps its hold until the webhook or the reconciler closes it. A definite refusal fails the row (releasing the hold and
   * the key) and, for a sale's send, the sale with it, in one transaction; then it throws the refusal.
   */
  private async sendRecordedWithdrawal({
    withdrawal,
    wallet,
    source,
    address,
    amount,
    tokenSymbol,
  }: {
    withdrawal: CryptoTransaction;
    wallet: CryptoWallet;
    source: SendingSource;
    address: string;
    amount: Prisma.Decimal;
    tokenSymbol: string;
  }): Promise<void> {
    const { reference } = withdrawal;
    const result = await source.provider
      .send({
        // Ours, not the app's: two customers could send the same key. The webhook returns it, and finds the row by it.
        idempotencyKey: withdrawal.id,
        // Lets the reconciliation job find the transaction by our reference when this call's answer was lost.
        refId: reference,
        // Refused unsent if the keys changed since the row was recorded.
        accountRef: source.accountRef,
        walletId: wallet.walletId,
        address,
        amount: decimalString(amount),
        token: tokenSymbol,
        chain: source.chain,
      })
      .catch((error: unknown): SendResult => ({ kind: 'unclear', error }));

    switch (result.kind) {
      case 'accepted':
        await bestEffort(
          this.logger,
          `Saving the provider answer for ${reference}`,
          () =>
            this.prisma.cryptoTransaction.updateMany({
              // The webhook can arrive first; keep what it saved.
              where: { id: withdrawal.id, providerTransactionId: null },
              data: {
                providerTransactionId: result.transactionId,
                hash: result.hash,
                environment: result.environment,
                network: result.network,
                totalFee: result.fee ?? 0,
                transactionMetaData: result.raw,
              },
            }),
        );
        return;
      case 'refused': {
        this.logger.warn(
          `Crypto withdrawal ${reference} refused: ${redactForLog(result.error)}`,
        );
        const sale = await this.prisma.$transaction(async (tx) => {
          const { count } = await tx.cryptoTransaction.updateMany({
            where: {
              id: withdrawal.id,
              status: CRYPTO_TX_STATUS.PENDING,
              providerTransactionId: null,
            },
            // Nothing was sent, so the key is released: the app reuses it when the customer tries again.
            data: {
              status: CRYPTO_TX_STATUS.FAILED,
              confirmed: false,
              idempotencyKey: null,
            },
          });
          // B26: the sale this send belongs to fails with it (its hold is released by the FAILED row).
          return count === 1
            ? applySaleSendOutcome(tx, withdrawal.id, 'failed')
            : null;
        });
        await notifySaleSendOutcome(
          { notifications: this.notifications, logger: this.logger },
          sale,
        );
        throw result.refusal;
      }
      case 'unclear':
        // It may still go through. The row stays pending and keeps the amount on hold until the webhook closes it.
        this.logger.error(
          `Crypto withdrawal ${reference} has no clear result, left pending: ${redactForLog(result.error)}`,
        );
        return;
      default: {
        // Never a release: an answer this code does not know keeps the hold, as `unclear` does.
        const unreachable: never = result;
        this.logger.error(
          `Crypto withdrawal ${reference}: unhandled send result ${JSON.stringify(unreachable)}, left pending`,
        );
      }
    }
  }

  /**
   * True when a withdrawal with this key is already recorded and matches this request (B66), so the caller answers as
   * the first request did. The same key for a different withdrawal is a 409. A refused withdrawal released its key, so
   * it is not found here and the retry is a new withdrawal. L1: a withdrawal that failed later (the company or the
   * reconciler said failed) keeps its key, and its replay is a 409 saying it did not go through, never "accepted"; fiat
   * answers the same way. M-2: the chain is compared as the canonical slug (`chainKey`, resolved from the request), so
   * naming the chain "BNB Smart Chain" on the replay of a "bsc" withdrawal is the same withdrawal. O(1): one unique lookup.
   */
  private async replayCryptoWithdrawal(
    userId: string,
    payload: GetWithdrawAssetsDto,
    amount: Prisma.Decimal,
    chainKey: string,
  ): Promise<boolean> {
    const prior = await this.prisma.cryptoTransaction.findUnique({
      where: {
        userId_idempotencyKey: {
          userId,
          idempotencyKey: payload.idempotencyKey,
        },
      },
      select: {
        type: true,
        status: true,
        amount: true,
        tokenSymbol: true,
        blockchain: true,
        toAddress: true,
      },
    });
    if (!prior) return false;
    if (
      prior.type !== TransactionType.WITHDRAW ||
      !prior.amount.equals(amount) ||
      canonicalTokenSymbol(prior.tokenSymbol) !==
        canonicalTokenSymbol(payload.token) ||
      // Rows store the wallet's canonical slug (B2.5 / B105): exact equality, never a list lookup.
      prior.blockchain !== chainKey ||
      prior.toAddress !== payload.address
    ) {
      throw new ConflictException(
        'This request key was already used for a different transaction',
      );
    }
    if (prior.status === CRYPTO_TX_STATUS.FAILED)
      throw withdrawalReplayFailed();
    return true;
  }

  /**
   * Who sends from a wallet: the company stored on it, the account its keys reach now, and its own name for the wallet's
   * chain. All of it before anything is held: 503 when the company is not in this build, has no key configured or gives no
   * chain list, saying that nothing was done. Never call it once a withdrawal is recorded.
   */
  private sendingSource(wallet: CryptoWallet): Promise<SendingSource> {
    return nothingDoneOn503(async () => {
      const provider = this.walletProviders.require(wallet.provider);
      const chain = await this.walletChain(provider, wallet);
      try {
        return { provider, chain, accountRef: await provider.accountRef() };
      } catch (error) {
        this.logger.error(
          `${provider.name} account unavailable, withdrawal refused: ${redactForLog(error)}`,
        );
        throw new ServiceUnavailableException(
          'Crypto withdrawals are unavailable right now. Please try again later.',
        );
      }
    });
  }

  /** The company's own name for the chain a wallet is on. */
  private async walletChain(
    provider: WalletProvider,
    wallet: CryptoWallet,
  ): Promise<string> {
    return companyChain(await provider.chains.snapshot(), wallet.chain);
  }

  /**
   * Checks the balance and saves the pending withdrawal before anything is sent. The wallet lock makes simultaneous
   * requests wait for each other, and withdrawals still pending count as spent. M-2: the balance line is found, and the
   * row stored, under the wallet's own canonical chain (its slug), never the request's spelling.
   */
  private async recordWithdrawal<After = undefined>(
    wallet: CryptoWallet,
    input: WithdrawalInput,
    amount: Prisma.Decimal,
    providerAccount: string,
    /**
     * B26: runs in the same transaction, under the same wallet lock, after the row is written: a sale writes its trade
     * row here, so the send and the sale exist together or not at all. A throw rolls both back.
     */
    afterRecord?: (
      tx: Prisma.TransactionClient,
      withdrawal: CryptoTransaction,
    ) => Promise<After>,
  ): Promise<{ withdrawal: CryptoTransaction; after: After | undefined }> {
    const { userId } = wallet;
    const { idempotencyKey, address, note } = input;
    const tokenSymbol = canonicalTokenSymbol(input.token);
    const blockchain = canonicalChain(wallet.chain);
    const insufficient = input.insufficientMessage ?? 'Insufficient balance';

    try {
      return await this.prisma.$transaction(async (tx) => {
        await lockCryptoWallet(tx, wallet.id);
        await assertFundsMovable(tx, userId);

        const duplicate = await tx.cryptoTransaction.findUnique({
          where: { userId_idempotencyKey: { userId, idempotencyKey } },
          select: { id: true },
        });
        if (duplicate) throw new IdempotencyTwinRecorded();

        const asset = await tx.cryptoWalletAsset.findUnique({
          where: {
            cryptoWalletId_tokenSymbol_chain: {
              cryptoWalletId: wallet.id,
              tokenSymbol,
              chain: blockchain,
            },
          },
        });
        if (!asset) throw new BadRequestException(insufficient);

        const available = await this.availableBalance(
          tx,
          wallet.id,
          asset.balance,
          tokenSymbol,
        );
        if (available.lessThan(amount)) {
          throw new BadRequestException(insufficient);
        }

        if (amount.decimalPlaces() > asset.decimals) {
          throw new BadRequestException(
            `Amount can have at most ${asset.decimals} decimal places`,
          );
        }

        const withdrawal = await tx.cryptoTransaction.create({
          data: {
            reference: generateReference('CWD'),
            provider: wallet.provider,
            idempotencyKey,
            tokenName: asset.tokenName,
            tokenSymbol,
            tokenTicker: `${asset.tokenName}_${blockchain}`,
            blockchain,
            protocol: wallet.protocol,
            contractAddress: asset.contractAddress,
            isNative: asset.isNative,
            decimals: asset.decimals,
            fromAddress: wallet.address,
            toAddress: address,
            amount,
            note,
            type: TransactionType.WITHDRAW,
            status: CRYPTO_TX_STATUS.PENDING,
            providerAccount,
            confirmation: '0',
            userId,
            cryptoWalletId: wallet.id,
          },
        });

        await logUserActivity(tx, {
          userId,
          action: USER_ACTIVITY.CRYPTO_WITHDRAWAL_REQUESTED,
          description: `Withdrawal of ${decimalString(amount)} ${tokenSymbol} on ${blockchain} to ${address}`,
          meta: {
            reference: withdrawal.reference,
            transactionId: withdrawal.id,
          },
        });

        const after = afterRecord
          ? await afterRecord(tx, withdrawal)
          : undefined;
        return { withdrawal, after };
      });
    } catch (error) {
      // Same key at the same moment from another of the customer's wallets, which the wallet lock does not cover: the
      // caller replays the winner.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new IdempotencyTwinRecorded();
      }
      throw error;
    }
  }

  /**
   * What the customer can still spend: the company's last reported balance minus withdrawals not yet settled. Only a
   * figure to act on when read under the wallet lock. M-2: the hold is every pending withdrawal of the token from this
   * wallet. A wallet is one chain, so no chain text is compared: a hold recorded under any
   * spelling of the chain still counts.
   */
  private async availableBalance(
    db: Pick<Prisma.TransactionClient, 'cryptoTransaction'>,
    cryptoWalletId: string,
    balance: Prisma.Decimal,
    tokenSymbol: string,
  ): Promise<Prisma.Decimal> {
    const pending = await db.cryptoTransaction.aggregate({
      where: {
        cryptoWalletId,
        type: TransactionType.WITHDRAW,
        status: CRYPTO_TX_STATUS.PENDING,
        tokenSymbol: equalsIgnoreCase(tokenSymbol),
      },
      _sum: { amount: true },
    });
    // F6: exact. Prisma.Decimal's own minus rounds to 20 significant digits, which a Decimal(38,18) balance can exceed.
    return exactMinus(balance, pending._sum.amount ?? 0);
  }

  /**
   * The network fee for a withdrawal, in exact Decimal (B31). The numbers in the response are kept for the app; the
   * *Exact strings carry the same values without float rounding.
   */
  async estimateWithdrawFee(req: AuthRequest, payload: EstimateWithdrawFeeDto) {
    const tokenSymbol = payload.token.toUpperCase();
    const amount = parseDecimal(payload.amount);
    if (!amount?.greaterThan(0))
      throw new BadRequestException('Amount must be greater than zero');

    const chain = await this.requireChain(payload.chain);
    const wallet = await findActiveWallet(
      this.prisma,
      req.user.id,
      chain.chain,
    );
    if (!wallet) throw new BadRequestException('Wallet not found');

    const provider = this.walletProviders.require(wallet.provider);
    const estimate = await provider.estimateSend({
      walletId: wallet.walletId,
      amount: payload.amount,
      address: payload.address,
      token: tokenSymbol,
      chain: await this.walletChain(provider, wallet),
    });
    if (estimate.kind === 'unavailable') {
      throw new BadRequestException(
        estimate.reason ??
          'We cannot get the network fee right now. Please try again shortly.',
      );
    }
    assertRecipientPays(estimate.bearer);

    // A fee we cannot read is shown as 0, as before; the withdrawal itself is priced by the company when it is sent.
    const fee = parseDecimal(estimate.fee) ?? new Prisma.Decimal(0);
    const feeInUsd = parseDecimal(estimate.feeInUsd) ?? new Prisma.Decimal(0);
    const feeToken = (estimate.feeToken || tokenSymbol).toUpperCase();
    // The fee is taken out of the amount sent, so the recipient gets less only when it is charged in the same token
    const receive =
      feeToken === tokenSymbol
        ? Prisma.Decimal.max(0, amount.minus(fee))
        : amount;

    return {
      data: {
        token: tokenSymbol,
        chain: payload.chain,
        amount: amount.toNumber(),
        fee: fee.toNumber(),
        feeToken,
        feeInUsd: feeInUsd.toNumber(),
        receiveAmount: receive.toNumber(),
        totalDeduction: amount.toNumber(),
        amountExact: decimalString(amount),
        feeExact: decimalString(fee),
        feeInUsdExact: decimalString(feeInUsd),
        receiveAmountExact: decimalString(receive),
      },
    };
  }

  /**
   * The tokens the company of new wallets supports and their chains (every page, B85). With `chain`, only tokens on that chain, each
   * listing that chain only; the chain must be one it lists (by slug or name, any case), else 400. The list is
   * cached by its ChainDirectory, which serves a stale copy when the company is down. O(tokens x chains) per call.
   */
  async getSupportedTokens(query: GetTokensDto) {
    const chains = await this.offeredChains();
    const tokens = await chains.supportedTokens();
    if (!query.chain) return { data: tokens };

    const wanted = (await this.requireChain(query.chain, chains)).chain;
    const onChain = (chain: unknown) =>
      isPlainObject(chain) &&
      typeof chain.slug === 'string' &&
      canonicalChain(chain.slug) === wanted;
    const data: Record<string, unknown>[] = [];
    for (const token of tokens) {
      if (!isPlainObject(token) || !Array.isArray(token.blockchains)) continue;
      const blockchains = token.blockchains.filter(onChain);
      if (blockchains.length) data.push({ ...token, blockchains });
    }
    if (!data.length) {
      throw new BadRequestException(`Unsupported chain: ${query.chain}`);
    }
    return { data };
  }

  /**
   * A Quidax quote. Priced in the wallet currency (B75), as the buy and the sell are, so a quote can always be claimed by
   * the trade it was made for. The amounts are exact Decimals; the numbers in the response are kept for the app.
   */
  async getTradeQuote(req: AuthRequest, query: GetTradeQuoteDto) {
    const user = req.user;
    const currency = await this.walletCurrency(user.id, query.currency);
    const amountType =
      query.amountType || (query.action === 'buy' ? 'fiat' : 'crypto');
    if (
      (query.action === 'buy' && amountType !== 'fiat') ||
      (query.action === 'sell' && amountType !== 'crypto')
    ) {
      throw new BadRequestException(
        'Quidax buy quotes require a fiat amount and sell quotes require a crypto amount',
      );
    }
    if (!query.network)
      throw new BadRequestException('Network is required for a Quidax quote');

    const { asset, chain } = await this.tradeableAssetService.assertTradeable(
      query.token,
      query.network,
      query.action,
      await this.offeredChains(),
    );
    const amount = this.tradeAmount(
      query.amount,
      amountType === 'fiat',
      'Quote amount',
    );

    const token = asset.symbol;
    const network = chain.blockchain;
    // B109: a sell quote is a non-binding price; it never places an order (each sale places its own).
    if (query.action === 'sell') {
      return this.sellQuote(
        (
          await this.newTradeRoute(
            user,
            TradeDirection.SELL,
            query.paymentMethod,
          )
        ).provider,
        { token, network, currency, cryptoAmount: amount },
      );
    }
    // D-019: a buy quote can place an order in the customer's name, so it needs the verified identity first.
    const customer = this.buyCustomer(user);
    const paymentMethod =
      query.paymentMethod ?? this.defaultMethod(user, TradeDirection.BUY);
    const { provider, limits } = await this.newTradeRoute(
      user,
      TradeDirection.BUY,
      paymentMethod,
    );
    if (limits)
      this.assertWithinLimit(amount, limits.min, limits.max, currency);
    // B97: priced for the buyer's own wallet, on the provider's network for that wallet's chain (buyDestination).
    const quote = await provider.quoteBuy({
      customer,
      token,
      network,
      destination: await this.buyDestination(
        provider,
        user,
        network,
        undefined,
      ),
      currency,
      fiatAmount: amount,
      paymentMethod,
    });
    const order = quote.kind === 'order' ? quote : null;
    const fiatAmount = quote.fiatAmount.toNumber();
    const cryptoAmount = quote.cryptoAmount.toNumber();
    return {
      data: {
        action: query.action,
        token,
        network,
        fiatCurrency: currency,
        exchangeRate: null,
        rateId: order?.providerReference ?? null,
        tokenUsdPrice: null,
        tokenPriceInLocal: null,
        fiatAmount,
        cryptoAmount,
        total: fiatAmount,
        netReceived: cryptoAmount,
        merchantReference: order?.orderReference ?? null,
        fiatAmountExact: decimalString(quote.fiatAmount),
        cryptoAmountExact: decimalString(quote.cryptoAmount),
      },
    };
  }

  /**
   * B109: a sell quote from Quidax's non-binding price (GET purchase_quotes/sell). No order is placed and nothing is
   * stored: the sale prices its own order when it is placed. The answer keeps the fields every quote has (the order
   * fields `rateId` and `merchantReference` are null: there is no order), plus, additively:
   * - `indicative: true`: the payout is an estimate, not a price held for the customer;
   * - `priceTolerancePercent` and `minFiatAmount`: the floor the app sends back with the sale (SellCryptoDto
   *   minFiatAmount). The sale is refused (409) if Quidax then prices it below that, before any crypto moves.
   * O(1) beyond the one Quidax call.
   */
  private async sellQuote(provider: TradeProvider, input: SellQuoteInput) {
    const { token, network, currency } = input;
    const { fiatAmount: fiat, cryptoAmount: amount } =
      await provider.quoteSell(input);
    const fiatAmount = fiat.toNumber();
    return {
      data: {
        action: 'sell' as const,
        token,
        network,
        fiatCurrency: currency,
        exchangeRate: null,
        rateId: null,
        tokenUsdPrice: null,
        tokenPriceInLocal: null,
        fiatAmount,
        cryptoAmount: amount.toNumber(),
        total: fiatAmount,
        netReceived: fiatAmount,
        merchantReference: null,
        fiatAmountExact: decimalString(fiat),
        cryptoAmountExact: decimalString(amount),
        indicative: true,
        priceTolerancePercent: SELL_QUOTE_TOLERANCE_PERCENT,
        minFiatAmount: decimalString(sellQuoteFloor(fiat), 2),
      },
    };
  }

  /**
   * The wallet currency (UserProfile.currencyCode) every trade is priced and limited in (B75, L5). A client that names a
   * different currency is refused rather than silently repriced: its quote could never be claimed by its trade.
   */
  private async walletCurrency(
    userId: string,
    requested: string | undefined,
  ): Promise<string> {
    const profile = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { currencyCode: true },
    });
    if (!profile) throw new BadRequestException('User not found');
    const currency = profile.currencyCode.toUpperCase();
    if (requested && requested.trim().toUpperCase() !== currency) {
      throw new BadRequestException(
        `Trades are priced in your wallet currency (${currency})`,
      );
    }
    return currency;
  }

  /**
   * A trade amount from the request as an exact Decimal (B68, B75). The JSON number is read through its shortest decimal
   * form, so 0.1 is 0.1. A fiat amount may have at most 2 decimals: it is money we would otherwise round. O(1).
   */
  private tradeAmount(
    value: number,
    isFiat: boolean,
    label: string,
  ): Prisma.Decimal {
    const amount = parseDecimal(value);
    if (!amount?.greaterThan(0)) {
      throw new BadRequestException(`${label} must be greater than zero`);
    }
    if (isFiat && amount.decimalPlaces() > 2) {
      throw new BadRequestException(
        `${label} can have at most 2 decimal places`,
      );
    }
    return amount;
  }

  async getTradeRates(req: AuthRequest, query: GetTradeRatesDto) {
    const user = req.user;
    const userProfile = await this.prisma.userProfile.findUnique({
      where: { userId: user.id },
    });

    // Display rates may be asked for any currency; the default is the wallet's (B75), as for quotes and trades.
    const currency = (
      query.currency ||
      userProfile?.currencyCode ||
      'NGN'
    ).toUpperCase();
    const rate = await this.exchangeRateService.getRate(currency);

    return {
      data: {
        ...rate,
        buy: applyBuyFeeToRate(
          rate.buy,
          req.platformSettings.cryptoBuyFeePercent,
        ),
        // B111 (D-014): no sell fee. Quidax pays the customer's bank directly, so there is nothing to take one from.
        sell: rate.sell,
      },
    };
  }

  /**
   * B127, D-019 (B28.1 F4): whom a buy's Quidax order names. Quidax compares this name before approving the deposit, so
   * it is always the verified (KYC) name; a customer without a verified identity is refused (400, VERIFY_BEFORE.buy)
   * before anything is priced, stored or sent. Called first in buyCrypto and in a buy quote. O(1).
   */
  private buyCustomer(user: AuthRequest['user']): TradeCustomer {
    const name = this.requireIdentity(user, VERIFY_BEFORE.buy, 'Buy');
    return { userId: user.id, email: user.email, name };
  }

  /** The caller's verified name, or the 400 `message` (requireVerifiedIdentity). `action` starts the log line. O(1). */
  private requireIdentity(
    user: AuthRequest['user'],
    message: string,
    action: string,
  ): VerifiedName {
    return requireVerifiedIdentity(user.profile, message, {
      logger: this.logger,
      userId: user.id,
      action,
    });
  }

  /**
   * YC1: the provider a new trade of this customer goes to (TradeRoutes), or a 400. The country is the one stored on the
   * customer's profile; nothing in a request names a country or a provider. `paymentMethod` defaults to the country's own.
   */
  private newTradeRoute(
    user: AuthRequest['user'],
    direction: TradeDirection,
    paymentMethod = this.defaultMethod(user, direction),
  ): Promise<NewTradeRoute> {
    if (!user.profile) throw new BadRequestException('User not found');
    return this.tradeRoutes.routeForNewTrade({
      userId: user.id,
      countryCode: user.profile.countryCode,
      direction,
      paymentMethod,
    });
  }

  /** The usual way to pay or be paid in the customer's country: mobile money in Ghana, a bank transfer elsewhere. O(1). */
  private defaultMethod(
    user: AuthRequest['user'],
    direction: TradeDirection,
  ): PaymentMethodType {
    const currency =
      user.profile && quidaxCurrencyOfCountry(user.profile.countryCode);
    return currency
      ? quidaxMethods(currency, direction)[0]
      : PaymentMethodType.BANK_TRANSFER;
  }

  /**
   * YC1: the provider of the buy this key names. A buy already placed under the key keeps its own, so its replay is still
   * answered after the route has changed or closed; only a new buy asks the route. The key is hashed with the user id, so
   * it can only find the caller's own trade. `placed` is whether one was found. O(1), one or two reads by unique key.
   */
  private async buyRoute(
    user: AuthRequest['user'],
    groupReference: string,
  ): Promise<NewTradeRoute & { placed: boolean }> {
    const placed = await this.prisma.cryptoTradeTransaction.findUnique({
      where: { transactionGroupReference: groupReference },
      select: { provider: true },
    });
    return placed
      ? {
          provider: this.tradeProviders.require(placed.provider),
          limits: null,
          placed: true,
        }
      : {
          ...(await this.newTradeRoute(user, TradeDirection.BUY)),
          placed: false,
        };
  }

  async buyCrypto(req: AuthRequest, payload: BuyCryptoDto) {
    const { user } = req;
    const userId = user.id;
    const userProfile = user.profile;

    if (!userProfile) throw new BadRequestException('User not found');
    // D-019: a verified identity first, before any lookup, wallet or order (fail closed).
    const customer = this.buyCustomer(user);
    const idempotencyReference = merchantReference(
      userId,
      'buy',
      payload.idempotencyKey,
    );
    const paymentMethod = this.defaultMethod(user, TradeDirection.BUY);
    const { provider, limits, placed } = await this.buyRoute(
      user,
      idempotencyReference,
    );
    const payer = this.mobileMoneyPayer(paymentMethod, payload.mobileMoney);

    // A buy already placed under this key is not undone by a refusal here, so only a new one is told nothing was done.
    const { asset, chain } = await nothingDoneOn503(
      async () =>
        this.tradeableAssetService.assertTradeable(
          payload.token,
          payload.network,
          'buy',
          await this.offeredChains(),
        ),
      !placed,
    );
    const token = asset.symbol;
    const network = chain.blockchain;

    // L5: the one currency of this buy, for the order, both limit checks and the stored row. The wallet currency: the
    // tier limits are denominated in it, and sends and withdrawals count in it, so a buy priced in anything else could
    // not be added to them. (defaultCurrency is set to the same value at sign-up and never changed, but it is a display
    // preference, not the wallet.)
    const currency = userProfile.currencyCode.toUpperCase();

    const { cryptoBuyMin, cryptoBuyMax } = req.platformSettings;

    const requested = this.tradeAmount(payload.amount, true, 'Amount');
    if (limits) {
      this.assertWithinLimit(requested, limits.min, limits.max, currency);
    } else if (!payer) {
      // Numbers meant as naira. A mobile money buy without route limits is one already placed, being replayed.
      this.assertWithinLimit(requested, cryptoBuyMin, cryptoBuyMax, currency);
    }

    const destination = await nothingDoneOn503(
      () => this.buyDestination(provider, user, network, payload.walletAddress),
      !placed,
    );

    const existingTrade = await this.prisma.cryptoTradeTransaction.findFirst({
      where: {
        userId,
        type: TransactionType.BUY_CRYPTO,
        transactionGroupReference: idempotencyReference,
      },
    });
    if (existingTrade) return this.placedBuyAnswer(existingTrade);
    if (payer) await this.mobileMoneyBuys.assertNotTooMany(userId);

    // B38, early: refuse before placing an order that could not be kept. Rechecked under the lock below.
    await assertWithinKycLimits(this.prisma, {
      userId,
      profile: userProfile,
      currency,
      amount: requested,
    });

    // Asked apart from the order: a key that goes missing between the order's own calls is not "nothing done".
    await nothingDoneOn503(() => provider.assertReady());
    const order = await provider.placeBuy({
      // A mobile money order gets its own reference, as a sale does (F2): a second tap, or a retry after a lost answer,
      // places another unpaid order that lapses, and the trade's unique key keeps the first. Only a saved trade is charged.
      orderReference: payer
        ? freshBuyMerchantReference()
        : idempotencyReference,
      customer,
      token,
      network,
      destination,
      currency,
      fiatAmount: requested,
      paymentMethod,
    });
    const { fiatAmount, payment } = order;
    const byMobileMoney = payment.kind === PaymentMethodType.MOBILE_MONEY;
    if (byMobileMoney !== Boolean(payer)) {
      throw new Error(`Buy placed to be paid by ${payment.kind}`);
    }

    const newTradeData: Prisma.CryptoTradeTransactionCreateInput = {
      reference: order.reference,
      transactionGroupReference: idempotencyReference,
      sequenceId: order.orderReference,
      transactionId: order.providerTransactionId,
      provider: provider.id,
      type: TransactionType.BUY_CRYPTO,
      status: 'PENDING',
      fiatAmount,
      fiatCurrency: currency,
      fee: order.providerFee,
      totalFeeUSD: '0',
      networkFee: '0',
      networkFeeUSD: '0',
      platformFee: '0',
      platformFeeUSD: '0',
      cryptoAmount: order.cryptoAmount,
      cryptoCurrency: order.cryptoCurrency,
      cryptoNetwork: network?.toUpperCase(),
      walletAddress: destination.address,
      paymentMethod: payment.kind,
      ...this.paymentColumns(payment),
      settlementInfo: order.records.settlementInfo,
      fiatResponse: order.records.fiatResponse,
      tradeResponse: order.records.tradeResponse,
      user: { connect: { id: userId } },
    };

    // B38: the limit check and the order commit together under the wallet lock every send and withdrawal also takes,
    // so parallel buys (or a buy racing a send) can never pass the limit between them.
    const { trade, created } = await this.createTrade(
      newTradeData,
      async (tx) => {
        await lockFiatWallets(tx, [{ userId, currency }]);
        await assertAccountActive(tx, userId);
        // A twin request with this key committed first: let the insert collide and replay it, not count it twice.
        const twin = await tx.cryptoTradeTransaction.findUnique({
          where: { transactionGroupReference: idempotencyReference },
          select: { id: true },
        });
        if (twin) return;
        try {
          await assertWithinKycLimits(tx, {
            userId,
            profile: userProfile,
            currency,
            amount: fiatAmount,
          });
        } catch (error) {
          // L1: the provider's order exists but is not kept. It is harmless while unpaid, but a person may need to match a
          // transfer the customer makes to it anyway.
          this.logger.error(
            `Buy ${order.orderReference} refused by the limit recheck after the ${provider.name} order was placed: ${redactForLog(error)}`,
          );
          throw error;
        }
      },
    );
    if (!created) return this.placedBuyAnswer(trade);

    await logUserActivity(this.prisma, {
      userId,
      action: USER_ACTIVITY.CRYPTO_BUY_PLACED,
      description: `Buy order for ${decimalString(trade.cryptoAmount)} ${token} on ${network} (${decimalString(trade.fiatAmount, 2)} ${trade.fiatCurrency})`,
      meta: { reference: trade.reference },
    });

    // The order is placed: a notification failure is logged, never reported as a failed buy.
    await bestEffort(
      this.logger,
      `Buy notification for ${trade.reference}`,
      () =>
        this.notifications.notify({
          kind: 'crypto.buy.initiated',
          userId,
          tradeId: trade.id,
        }),
    );

    if (payment.kind === PaymentMethodType.MOBILE_MONEY) {
      // Only now, with the trade saved: this can charge the customer, whatever becomes of the answer.
      if (payer) {
        await this.mobileMoneyBuys.ask(
          await this.mobileMoneyBuys.load(userId, trade.id),
          payer,
        );
      }
      return this.placedBuyAnswer(trade);
    }
    return {
      message: 'Buy crypto initiated successfully',
      data: {
        ...this.toTradeResponse(trade),
        bankInfo: trade.bankInfo,
        amountExpected: payment.amountExpected,
        paymentReference: payment.reference,
      },
    };
  }

  /** The payer of a mobile money buy, or null for a bank transfer. A 400 when the request does not fit the country. */
  private mobileMoneyPayer(
    paymentMethod: PaymentMethodType,
    sent: BuyCryptoDto['mobileMoney'],
  ) {
    if (paymentMethod !== PaymentMethodType.MOBILE_MONEY) {
      if (sent) {
        throw new BadRequestException(
          'Purchases in your country are paid by bank transfer',
        );
      }
      return null;
    }
    if (!sent) {
      throw new BadRequestException(
        'Choose the mobile money number to pay from',
      );
    }
    return this.mobileMoneyBuys.payer('GH', sent);
  }

  private paymentColumns(
    payment: PlacedBuy['payment'],
  ): Pick<
    Prisma.CryptoTradeTransactionCreateInput,
    'bankInfo' | 'mobileMoneyCharge'
  > {
    switch (payment.kind) {
      case PaymentMethodType.BANK_TRANSFER:
        return {
          bankInfo: {
            accountName: payment.accountName,
            accountNumber: payment.accountNumber,
            name: payment.bankName,
            amountExpected: payment.amountExpected,
            reference: payment.reference,
          },
        };
      case PaymentMethodType.MOBILE_MONEY:
        return { mobileMoneyCharge: { create: {} } };
      default: {
        const unreachable: never = payment;
        throw new Error(`Unhandled payment ${JSON.stringify(unreachable)}`);
      }
    }
  }

  /** A saved buy as POST /crypto/buy answers it. `payment` is there only for mobile money. One read for those, else none. */
  private async placedBuyAnswer(trade: CryptoTradeTransaction) {
    const payment = await this.mobileMoneyBuys.view(trade);
    return {
      message: 'Buy crypto initiated successfully',
      data: {
        ...this.toTradeResponse(trade),
        ...(payment ? { payment } : {}),
      },
    };
  }

  /** The caller's own buy by reference; another customer's is a 404. */
  private async ownBuy(
    userId: string,
    reference: string,
  ): Promise<CryptoTradeTransaction> {
    const trade = await this.prisma.cryptoTradeTransaction.findFirst({
      where: { userId, reference, type: TransactionType.BUY_CRYPTO },
    });
    if (!trade) throw new NotFoundException('Purchase not found');
    return trade;
  }

  private async ownMobileMoneyBuy(userId: string, reference: string) {
    const trade = await this.ownBuy(userId, reference);
    if (!isMobileMoneyBuy(trade)) {
      throw new BadRequestException(
        'This purchase is not paid by mobile money',
      );
    }
    return trade;
  }

  private buyAnswer(
    trade: CryptoTradeTransaction,
    payment: PaymentView | null,
  ) {
    return {
      data: {
        ...this.toTradeResponse(trade),
        needsReview: trade.needsReview,
        payment,
      },
    };
  }

  /** One buy of the caller's, for the app's status screen. An open mobile money payment is asked about first. */
  async getBuy(req: AuthRequest, reference: string) {
    const found = await this.ownBuy(req.user.id, reference);
    if (!isMobileMoneyBuy(found)) return this.buyAnswer(found, null);
    const { trade, charge } = await this.mobileMoneyBuys.refreshed(found);
    return this.buyAnswer(trade, paymentView(trade, charge));
  }

  /**
   * Asks the operator again for a buy that was not charged (MobileMoneyBuys.askAgain). It can charge the customer, so it
   * passes what a new buy passes: the verified identity and an open route. A closed route still shows where the buy stands.
   */
  async retryMobileMoney(
    req: AuthRequest,
    reference: string,
    dto: RetryMobileMoneyDto,
  ) {
    const { user } = req;
    this.buyCustomer(user);
    const found = await this.ownMobileMoneyBuy(user.id, reference);
    await this.newTradeRoute(
      user,
      TradeDirection.BUY,
      PaymentMethodType.MOBILE_MONEY,
    );
    const { trade, charge } = await this.mobileMoneyBuys.askAgain(
      user.id,
      found.id,
      this.mobileMoneyBuys.payer('GH', dto),
    );
    return this.buyAnswer(trade, paymentView(trade, charge));
  }

  /** The route is not asked: the customer is in the middle of a payment we asked for. */
  async submitMobileMoneyOtp(
    req: AuthRequest,
    reference: string,
    dto: SubmitMobileMoneyOtpDto,
  ) {
    const found = await this.ownMobileMoneyBuy(req.user.id, reference);
    const { trade, charge } = await this.mobileMoneyBuys.submitOtp(
      req.user.id,
      found.id,
      dto.otp,
    );
    return this.buyAnswer(trade, paymentView(trade, charge));
  }

  /**
   * B97 (D-014): where a buy (and its quote) is delivered: the caller's own wallet on `network`, found by user id and chain
   * (created on first use, B74). Never an address from the request. A client that still sends `walletAddress` must name
   * that same wallet, or the buy is refused (400) before any order is placed; an empty one is treated as absent.
   *
   * The order's network is derived from the wallet's own chain slug, as the sale derives it (placeSell), so the order
   * and the wallet can never be on two networks. The network the request named must map to the same provider network; if
   * the two disagree (a listed chain whose name and slug point at different networks), the buy is refused (503)
   * rather than risk crypto sent on a network the wallet is not on. A memo-tagged wallet is refused too (503): the
   * order carries no memo, so the crypto could not be credited.
   *
   * A wallet we cannot set up, or one with no address, is a clear 503, not a generic 500.
   */
  private async buyDestination(
    provider: TradeProvider,
    user: User,
    network: string,
    sentAddress: string | undefined,
  ): Promise<BuyDestination> {
    // 400 when the provider does not trade this network, before any wallet is created for it.
    const requestedNetwork = provider.resolveNetwork(network);
    let wallet: CryptoWallet;
    try {
      wallet = await this.ensureWallet(user, network);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(
        `Buy refused: no ${network} wallet could be set up: ${redactForLog(error)}`,
      );
      throw new ServiceUnavailableException(
        `We could not set up your ${network} wallet to receive this purchase. Please try again shortly.`,
      );
    }
    const address = wallet.address.trim();
    if (!address) {
      this.logger.error(`Buy refused: wallet ${wallet.id} has no address`);
      throw new ServiceUnavailableException(
        `Your ${network} wallet is not ready to receive this purchase. Please contact support.`,
      );
    }
    const named = sentAddress?.trim();
    if (named && !isOwnWalletAddress(named, address)) {
      throw new BadRequestException(BUY_DESTINATION_NOT_OWN);
    }
    if (wallet.memo?.trim()) {
      this.logger.error(
        `Buy refused: wallet ${wallet.id} on ${wallet.chain} needs a memo, which a ${provider.name} order cannot carry`,
      );
      throw new ServiceUnavailableException(BUY_MEMO_WALLET_UNSUPPORTED);
    }
    const walletNetwork = providerNetworkOrNull(provider, wallet.chain);
    if (walletNetwork !== requestedNetwork) {
      this.logger.error(
        `Buy refused: wallet ${wallet.id} is on chain ${wallet.chain} (${provider.name} ${walletNetwork ?? 'unsupported'}), but the request's network ${network} is ${provider.name} ${requestedNetwork}`,
      );
      throw new ServiceUnavailableException(BUY_NETWORK_UNAVAILABLE);
    }
    return { address, slug: wallet.chain };
  }

  /**
   * B26 (D-011, option a): sells crypto through Quidax's off-ramp, which pays the customer's own bank account. TENCOINX
   * never credits the fiat wallet for a sale (that would pay twice): nothing here touches the fiat ledger.
   *
   * 1. Refusals that need no provider: the asset and its network (B95: the B2.x chain rules, one list snapshot), the USD
   *    limits, a verified identity, a payout account in the customer's own name (namesMatch against the KYC name, before
   *    Quidax is asked), a wallet and a balance that at least covers the amount.
   * 2. The Quidax order, under a fresh merchant reference for this attempt (F2; the customer's key names the sale, not
   *    the order): placed with the KYC name, the payout account attached (Quidax's resolved name checked again), the
   *    deposit address confirmed. Every answer is checked against what we asked, field by field as text (F7); a
   *    memo-tagged address is refused (a send carries no memo). Then the price floor (F3, minFiatAmount): an
   *    order that pays less is refused (409) here, before anything is held.
   * 3. The gross-up (grossUpForNetworkFee): the company's fee for exactly the amount sent, quoted twice and required to
   *    agree, so Quidax receives exactly the amount it expects.
   * 4. The send through the locked withdrawal path: recordWithdrawal holds the gross amount (balance, pending holds,
   *    precision, idempotency) and writes the sale in the same transaction; sendRecordedWithdrawal sends it. A refusal
   *    fails the send and the sale together, releasing the hold.
   * From then on only the company's verified outcome and Quidax's re-fetched order move the sale (crypto-sale.ts).
   */
  async sellCrypto(req: AuthRequest, payload: SellCryptoDto) {
    const user = req.user;
    const userId = user.id;
    const profile = user.profile;
    if (!profile) throw new BadRequestException('User not found');

    const currency = profile.currencyCode.toUpperCase();
    const sellAmount = this.tradeAmount(payload.amount, false, 'Amount');
    const minFiatAmount = this.saleMinFiatAmount(payload.minFiatAmount);
    // F2 / B114: the customer's key names the SALE (replays find it here); each attempt gives Quidax its own fresh
    // merchant reference (stored as sequenceId once recorded). A refusal after Quidax's order is placed (the fee, the
    // balance, the name, the price) leaves that order unpaid and records nothing, so a retry with the same key is a new
    // attempt with a new reference, never a duplicate Quidax refuses.
    const saleGroupReference = merchantReference(
      userId,
      'sell',
      payload.idempotencyKey,
    );
    const orderReference = freshSaleMerchantReference();

    const asset = await this.tradeableAssetService.findAsset(payload.token);
    if (!asset?.sellEnabled) {
      throw new BadRequestException(
        `${payload.token.toUpperCase()} is not available to sell.`,
      );
    }
    const token = canonicalTokenSymbol(asset.symbol);
    const chain = this.saleChain(
      await nothingDoneOn503(
        async () => (await this.offeredChains()).snapshot(),
        !req.withdrawalReplayOnly,
      ),
      asset.blockchains.map((configured) => configured.blockchain),
      payload.network,
      token,
    );
    const chainKey = chain.chain;

    // B66 / B69: the same key again answers as the first time did; nothing is placed or sent twice.
    const prior = await this.prisma.cryptoTradeTransaction.findUnique({
      where: { transactionGroupReference: saleGroupReference },
    });
    if (prior) return this.replaySale(prior, sellAmount, token, chainKey);
    if (req.withdrawalReplayOnly) throw withdrawalReplayGone();
    assertFundsNotLocked(user);
    // YC1: a new sale, so the route picks its provider. After the replay: a sale already placed is answered whatever the
    // route says now.
    const payoutMethod = await this.salePayoutMethod(
      userId,
      profile.countryCode,
      currency,
      payload.payoutAccountId,
    );
    const { provider } = await this.newTradeRoute(
      user,
      TradeDirection.SELL,
      payoutMethod,
    );

    const { cryptoSellMin, cryptoSellMax } = req.platformSettings;
    const tokenUsdPrice = await this.assertWithinUsdLimit(
      sellAmount,
      token,
      cryptoSellMin,
      cryptoSellMax,
    );

    const verifiedName = await this.verifiedNameForSale(userId);
    const payoutAccount = await this.salePayoutAccount(
      userId,
      currency,
      payload.payoutAccountId,
      payoutMethod,
    );
    if (!namesMatch(verifiedName, payoutAccount.accountName)) {
      throw new BadRequestException(saleNameMismatch(payoutMethod));
    }

    const wallet = await findActiveWallet(this.prisma, userId, chainKey);
    if (!wallet) {
      throw new BadRequestException('You have no wallet on this network');
    }
    const heldAsset = await this.prisma.cryptoWalletAsset.findUnique({
      where: {
        cryptoWalletId_tokenSymbol_chain: {
          cryptoWalletId: wallet.id,
          tokenSymbol: token,
          chain: chainKey,
        },
      },
    });
    if (!heldAsset) throw new BadRequestException('Insufficient balance');
    if (sellAmount.decimalPlaces() > heldAsset.decimals) {
      throw new BadRequestException(
        `Amount can have at most ${heldAsset.decimals} decimal places`,
      );
    }
    // A pre-check before any order is placed; recordWithdrawal checks again, under the lock, with the fee added.
    const available = await this.availableBalance(
      this.prisma,
      wallet.id,
      heldAsset.balance,
      token,
    );
    if (available.lessThan(sellAmount)) {
      throw new BadRequestException('Insufficient balance');
    }
    // B62: before anything is placed or held. With no key configured this refuses (503).
    const source = await this.sendingSource(wallet);

    await nothingDoneOn503(() => provider.assertReady());

    const order = await provider.placeSell({
      customer: { userId, email: user.email, name: verifiedName },
      orderReference,
      token,
      chain: chainKey,
      currency,
      cryptoAmount: sellAmount,
      payoutAccount,
    });

    // F3: price protection. The provider priced the order just now; below the customer's minimum nothing is held or sent
    // and the unpaid order lapses there. The key is not used up (F2): the customer may retry with it.
    if (minFiatAmount && order.fiatAmount.lessThan(minFiatAmount)) {
      this.logger.warn(
        `Sale ${orderReference}: ${provider.name} priced it below the customer's minimum; refused, nothing sent`,
      );
      throw new ConflictException(
        `The price moved: this sale would now pay ${decimalString(order.fiatAmount, 2)} ${currency}, below your minimum of ${decimalString(minFiatAmount, 2)} ${currency}. Get a new quote and try again.`,
      );
    }

    const gross = await this.grossUpSale(
      source,
      wallet,
      sellAmount,
      token,
      order.depositAddress,
      heldAsset.decimals,
    );

    let recorded: {
      withdrawal: CryptoTransaction;
      trade: CryptoTradeTransaction;
    };
    try {
      const { withdrawal, after } = await this.recordWithdrawal(
        wallet,
        {
          idempotencyKey: payload.idempotencyKey,
          token,
          address: order.depositAddress,
          note: `Crypto sale ${order.reference}`,
          insufficientMessage: `Insufficient balance to cover ${decimalString(sellAmount)} ${token} and the ${decimalString(gross.fee)} ${token} network fee`,
        },
        gross.send,
        source.accountRef,
        (tx, withdrawal) =>
          tx.cryptoTradeTransaction.create({
            data: this.saleTradeData({
              userId,
              providerId: provider.id,
              saleGroupReference,
              order,
              withdrawal,
              wallet,
              chainKey,
              token,
              currency,
              sellAmount,
              gross,
              tokenUsdPrice,
              payoutAccount,
            }),
          }),
      );
      if (!after) throw new Error('The sale was recorded without its trade');
      recorded = { withdrawal, trade: after };
    } catch (error) {
      // Another request with this key recorded first (under the lock, or by a unique index): it alone sends.
      if (
        error instanceof IdempotencyTwinRecorded ||
        (error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002')
      ) {
        const twin = await this.prisma.cryptoTradeTransaction.findUnique({
          where: { transactionGroupReference: saleGroupReference },
        });
        if (twin) return this.replaySale(twin, sellAmount, token, chainKey);
        throw new ConflictException(
          'This request key was already used for a different transaction',
        );
      }
      throw error;
    }
    const { withdrawal, trade } = recorded;

    await this.sendRecordedWithdrawal({
      withdrawal,
      wallet,
      source,
      address: order.depositAddress,
      amount: gross.send,
      tokenSymbol: token,
    });

    await logUserActivity(this.prisma, {
      userId,
      action: USER_ACTIVITY.CRYPTO_SELL_PLACED,
      description: `Sale of ${decimalString(sellAmount)} ${token} on ${chainKey} (${decimalString(trade.fiatAmount, 2)} ${trade.fiatCurrency} to ${payoutAccount.bankName} ${maskAccountNumber(payoutAccount.accountNumber)})`,
      meta: { reference: trade.reference, transactionId: withdrawal.id },
    });
    await bestEffort(
      this.logger,
      `Sale notification for ${trade.reference}`,
      () =>
        this.notifications.notify({
          kind: 'crypto.sell.initiated',
          userId,
          tradeId: trade.id,
        }),
    );

    return {
      message: 'Sell crypto initiated successfully',
      data: this.toSaleResponse(trade),
    };
  }

  /** B26: one sale of the caller's, by reference (the app's status screen). Owner-scoped: another's is a 404. */
  async getSale(req: AuthRequest, reference: string) {
    const trade = await this.prisma.cryptoTradeTransaction.findFirst({
      where: {
        userId: req.user.id,
        reference,
        type: TransactionType.SELL_CRYPTO,
      },
    });
    if (!trade) throw new NotFoundException('Sale not found');
    return { data: this.toSaleResponse(trade) };
  }

  /** B95: the chain a sale is on, or a clean 400 saying why not (resolveTradeChain). */
  private saleChain(
    index: ChainIndex,
    configured: readonly string[],
    requested: string,
    token: string,
  ): ChainIdentity {
    const found = resolveTradeChain(index, configured, requested);
    switch (found.kind) {
      case 'found':
        return found.chain;
      case 'ambiguous':
        throw new BadRequestException(
          `Network "${requested}" matches more than one network. Send the network's slug instead.`,
        );
      case 'unknown':
        throw new BadRequestException(`Unsupported network: ${requested}`);
      case 'not-tradeable':
        throw new BadRequestException(
          `${token} on ${requested} is not available to sell.`,
        );
      default: {
        const unreachable: never = found;
        throw new Error(`Unhandled sale chain ${JSON.stringify(unreachable)}`);
      }
    }
  }

  /**
   * A replayed sale (same customer key). The same request answers as the first did; a different one with the key is a
   * 409; a sale that failed answers that it did not go through, never "initiated" (as a failed withdrawal's replay, L1).
   */
  private replaySale(
    prior: CryptoTradeTransaction,
    sellAmount: Prisma.Decimal,
    token: string,
    chainKey: string,
  ) {
    if (
      prior.type !== TransactionType.SELL_CRYPTO ||
      !prior.cryptoAmount.equals(sellAmount) ||
      canonicalTokenSymbol(prior.cryptoCurrency) !== token ||
      canonicalChain(prior.cryptoNetwork) !== chainKey
    ) {
      throw new ConflictException(
        'This request key was already used for a different transaction',
      );
    }
    if (prior.saleState === CryptoSaleState.FAILED) {
      throw new ConflictException(
        'This sale did not go through. Please start a new sale.',
      );
    }
    return {
      message: 'Sell crypto initiated successfully',
      data: this.toSaleResponse(prior),
    };
  }

  /**
   * The customer's verified (KYC) name, which every payout account name is checked against and whose first and last
   * names Quidax gets (B26.2 N1: from the stored parts, never by splitting the display string). Never a client's text.
   */
  private async verifiedNameForSale(userId: string): Promise<VerifiedName> {
    const kyc = await this.prisma.userProfile.findUnique({
      where: { userId },
      select: { identityVerified: true, ...STORED_VERIFIED_NAME_SELECT },
    });
    return requireVerifiedName(
      kyc?.identityVerified ? readStoredVerifiedName(kyc) : { kind: 'none' },
      'Verify your identity before selling crypto',
      { logger: this.logger, userId, action: 'Sale' },
    );
  }

  /**
   * How a sale is paid out: the kind of the account it names, or of the customer's default one. Only read where Quidax pays
   * more than one kind (Ghana); anything else is a bank payout, and an account that is none of these is refused later.
   */
  private async salePayoutMethod(
    userId: string,
    countryCode: string,
    currency: string,
    payoutAccountId: string | undefined,
  ): Promise<PaymentMethodType> {
    const methods = quidaxCurrencyOfCountry(countryCode)?.payOut ?? [
      PaymentMethodType.BANK_TRANSFER,
    ];
    if (methods.length === 1) return methods[0];
    const account = await this.findPayoutAccount(
      userId,
      currency,
      payoutAccountId,
      methods,
    );
    return account?.methodType ?? methods[0];
  }

  /**
   * The account the sale pays: the one the customer chose (theirs, active, a verified account of the
   * payout's kind in the wallet currency; anything else is a 404, never another customer's), or their default. O(1) queries.
   */
  private async salePayoutAccount(
    userId: string,
    currency: string,
    payoutAccountId: string | undefined,
    method: PaymentMethodType,
  ): Promise<PayoutAccount> {
    const account = await this.findPayoutAccount(
      userId,
      currency,
      payoutAccountId,
      [method],
    );
    if (!account?.bankName || !account.accountNumber || !account.accountName) {
      if (payoutAccountId)
        throw new NotFoundException('Payout account not found');
      throw new BadRequestException(
        `Add a ${method === PaymentMethodType.MOBILE_MONEY ? 'mobile money' : 'bank'} payout account in your own name before selling crypto`,
      );
    }
    return account;
  }

  private findPayoutAccount(
    userId: string,
    currency: string,
    payoutAccountId: string | undefined,
    methods: readonly PaymentMethodType[],
  ): Promise<PayoutAccount | null> {
    return this.prisma.payoutAccount.findFirst({
      where: {
        userId,
        ...(payoutAccountId ? { id: payoutAccountId } : {}),
        status: GenericStatus.ACTIVE,
        methodType: { in: [...methods] },
        isVerified: true,
        OR: [
          { currencyCode: equalsIgnoreCase(currency) },
          { currencyCode: null },
        ],
      },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
  }

  /** F3: the customer's price floor, exact; null when none was sent. The DTO has checked its shape. */
  private saleMinFiatAmount(raw: string | undefined): Prisma.Decimal | null {
    if (raw === undefined) return null;
    const min = parseDecimal(raw);
    if (!min?.greaterThan(0)) {
      throw new BadRequestException('minFiatAmount must be greater than zero');
    }
    return min;
  }

  /**
   * The amount to send so that Quidax receives exactly `sellAmount` (grossUpForNetworkFee). The company is asked for the
   * fee twice: for the amount, then for the grossed-up amount actually sent; the two must agree, so the fee added is the
   * fee charged on exactly what is sent. Any refusal is before anything is held or sent. The provider's order exists by
   * now, but only our own send could fund it, and that send never happens: nothing was done.
   */
  private async grossUpSale(
    source: SendingSource,
    wallet: CryptoWallet,
    sellAmount: Prisma.Decimal,
    token: string,
    address: string,
    decimals: number,
  ): Promise<{ send: Prisma.Decimal; fee: Prisma.Decimal }> {
    const quote = async (amount: Prisma.Decimal) => {
      const estimate = await source.provider.estimateSend({
        walletId: wallet.walletId,
        amount: decimalString(amount),
        address,
        token,
        chain: source.chain,
      });
      if (estimate.kind === 'unavailable') {
        this.logger.warn(
          `Sale fee estimate unavailable: ${redactForLog(estimate.error)}`,
        );
        throw nothingDone(
          'We cannot get the network fee right now. Please try again shortly.',
        );
      }
      assertRecipientPays(estimate.bearer);
      const grossed = grossUpForNetworkFee({
        amount: sellAmount,
        fee: estimate.fee,
        feeToken: estimate.feeToken,
        token,
        decimals,
      });
      if (grossed.kind === 'refused') {
        this.logger.error(
          `Sale refused: network fee ${grossed.reason} (fee=${String(estimate.fee)} token=${String(estimate.feeToken)})`,
        );
        throw new BadRequestException(
          grossed.reason === 'fee-token-differs'
            ? `This network charges its fee in another token. Selling ${token} on it is not available yet.`
            : 'We cannot price the network fee for this sale. Please try again shortly.',
        );
      }
      return grossed;
    };
    const first = await quote(sellAmount);
    const second = await quote(first.send);
    if (!second.fee.equals(first.fee)) {
      this.logger.warn(
        `Sale refused: the network fee moved between quotes (${decimalString(first.fee)} then ${decimalString(second.fee)} ${token})`,
      );
      throw nothingDone('The network fee is changing. Please try again.');
    }
    return first;
  }

  /** The sale's trade row: what the provider confirmed, what is sent, and where it pays (account number masked). */
  private saleTradeData(input: {
    userId: string;
    providerId: TradeProviderId;
    saleGroupReference: string;
    order: PlacedSell;
    withdrawal: CryptoTransaction;
    wallet: CryptoWallet;
    chainKey: string;
    token: string;
    currency: string;
    sellAmount: Prisma.Decimal;
    gross: { send: Prisma.Decimal; fee: Prisma.Decimal };
    tokenUsdPrice: Prisma.Decimal;
    payoutAccount: PayoutAccount;
  }): Prisma.CryptoTradeTransactionCreateInput {
    const { order, gross, payoutAccount } = input;
    return {
      reference: order.reference,
      transactionGroupReference: input.saleGroupReference,
      // This attempt's own order reference (the provider's answer was checked to be for it): the webhook and the requery
      // find and fetch the order by it.
      sequenceId: order.orderReference,
      transactionId: order.providerTransactionId,
      provider: input.providerId,
      type: TransactionType.SELL_CRYPTO,
      status: TransactionStatus.PENDING,
      saleState: CryptoSaleState.SENDING,
      fiatAmount: order.fiatAmount,
      fiatCurrency: input.currency,
      fee: '0',
      totalFeeUSD: '0',
      networkFee: gross.fee,
      networkFeeUSD: gross.fee.times(input.tokenUsdPrice).toDecimalPlaces(8),
      platformFee: '0',
      platformFeeUSD: '0',
      cryptoAmount: input.sellAmount,
      cryptoSendAmount: gross.send,
      cryptoCurrency: input.token,
      cryptoNetwork: input.chainKey.toUpperCase(),
      cryptoUsdPrice: input.tokenUsdPrice.toDecimalPlaces(8),
      walletAddress: input.wallet.address,
      settlementAddress: order.depositAddress,
      paymentMethod: payoutAccount.methodType,
      bankInfo: order.records.bankInfo,
      settlementInfo: order.records.settlementInfo,
      cryptoResponse: order.records.cryptoResponse,
      tradeResponse: order.records.tradeResponse,
      user: { connect: { id: input.userId } },
      cryptoTransaction: { connect: { id: input.withdrawal.id } },
      payoutAccount: { connect: { id: payoutAccount.id } },
    };
  }

  /**
   * A sale for the app: the trade fields every trade answer has, plus (additive, B26) where it stands and what was sent.
   * The legacy settlement fields are kept for shipped builds.
   */
  private toSaleResponse(trade: CryptoTradeTransaction) {
    const settlement =
      trade.settlementInfo &&
      typeof trade.settlementInfo === 'object' &&
      !Array.isArray(trade.settlementInfo)
        ? trade.settlementInfo
        : {};
    return {
      ...this.toTradeResponse(trade),
      settlementNetwork:
        typeof settlement.network === 'string' ? settlement.network : null,
      destinationTag:
        typeof settlement.tag === 'string' ? settlement.tag : null,
      sendAmount:
        trade.cryptoSendAmount && decimalString(trade.cryptoSendAmount),
      networkFee: decimalString(trade.networkFee),
      needsReview: trade.needsReview,
    };
  }

  /**
   * Saves a placed order. The same idempotency key sent twice at once gets past the duplicate check in both requests;
   * the unique reference stops the second, which then answers with the first order.
   */
  /** `beforeCreate` runs in the same transaction, before the insert: a refusal there stores nothing. */
  private async createTrade(
    data: Prisma.CryptoTradeTransactionCreateInput,
    beforeCreate?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<{ trade: CryptoTradeTransaction; created: boolean }> {
    try {
      return {
        trade: await this.prisma.$transaction(async (tx) => {
          await beforeCreate?.(tx);
          return tx.cryptoTradeTransaction.create({ data });
        }),
        created: true,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const existing = await this.prisma.cryptoTradeTransaction.findFirst({
          where: {
            transactionGroupReference: data.transactionGroupReference,
            user: { id: data.user.connect?.id },
          },
        });
        if (existing) return { trade: existing, created: false };
        throw new ConflictException(
          'This order was placed by another request. Please check your transactions.',
        );
      }
      throw error;
    }
  }

  /**
   * B68: compares the exact amount, never a rounded one (Math.round let 100.4 pass a 100 maximum and 0.5 pass a 1
   * minimum). The bounds are platform settings, read as the decimals they were entered as. O(1).
   */
  private assertWithinLimit(
    value: Prisma.Decimal,
    min: Prisma.Decimal | number,
    max: Prisma.Decimal | number,
    unit: string,
  ) {
    if (
      value.greaterThanOrEqualTo(new Prisma.Decimal(min)) &&
      value.lessThanOrEqualTo(new Prisma.Decimal(max))
    )
      return;

    throw new BadRequestException(
      `Amount must be between ${limitText(min)} ${unit} and ${limitText(max)} ${unit}.`,
    );
  }

  private toTradeResponse(trade: CryptoTradeTransaction) {
    return {
      reference: trade.reference,
      type: trade.type,
      status: trade.status,
      fiatAmount: decimalString(trade.fiatAmount, 2),
      fiatCurrency: trade.fiatCurrency,
      fee: decimalString(trade.fee),
      cryptoAmount: decimalString(trade.cryptoAmount),
      cryptoCurrency: trade.cryptoCurrency,
      cryptoNetwork: trade.cryptoNetwork,
      rate: trade.rate && decimalString(trade.rate),
      createdAt: trade.createdAt,
      bankInfo: trade.bankInfo,
      settlementAddress: trade.settlementAddress,
      settlementInfo: trade.settlementInfo,
      // B26 (additive): a sale's state (crypto-sale.ts); null for buys.
      saleState: trade.saleState,
    };
  }

  /** Start of the current week (Monday), month or year, in UTC like every stored timestamp. */
  private getPeriodStartDate(period?: string): Date | null {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    switch (period) {
      case 'week':
        return new Date(
          Date.UTC(year, month, now.getUTCDate() - ((now.getUTCDay() + 6) % 7)),
        );
      case 'month':
        return new Date(Date.UTC(year, month, 1));
      case 'year':
        return new Date(Date.UTC(year, 0, 1));
      default:
        return null;
    }
  }

  /**
   * M-2: rows store the chain's slug; the app shows a name. Display names from the offered list, as a lookup that never
   * fails: with no list, or a chain it does not resolve, the stored text is the name. One list read, then O(1) per row.
   * B2.5 N-3: every caller passes a stored chain (a balance line's, a crypto transaction's), so it is looked up as one
   * (lookupStoredChain): the stored "bsc" is the listed slug "BSC" even where another chain is NAMED "bsc".
   */
  private async chainDisplayNames(): Promise<(stored: string) => string> {
    const index: ChainIndex | null = await this.offeredChains()
      .then((chains) => chains.snapshot())
      .catch((error: unknown) => {
        this.logger.warn(
          `Chain names unavailable for history, showing slugs: ${redactForLog(error)}`,
        );
        return null;
      });
    return (stored) => {
      if (!index) return stored;
      const found = lookupStoredChain(index, stored);
      return found.kind === 'found' ? found.chain.name : stored;
    };
  }

  async getTransactions(
    req: AuthRequest,
    query: CryptoTransactionHistoryQueryDto = {},
  ) {
    const userId = req.user.id;
    const limit = Math.min(query.limit ?? 10, 100);

    const where: Prisma.CryptoTransactionWhereInput = {
      userId,
      ...CUSTOMER_VISIBLE_CRYPTO,
    };

    const periodStart = this.getPeriodStartDate(query.period);
    if (periodStart) {
      where.createdAt = { gte: periodStart };
    }

    if (query.type) {
      const type = query.type.toUpperCase();
      if (!isTransactionType(type)) {
        throw new BadRequestException('Unknown transaction type');
      }
      where.type = type;
    }

    if (query.status && query.status !== 'all') {
      const s = query.status.toLowerCase();
      if (s === 'completed') {
        where.status = {
          in: ['completed', 'complete', 'success', 'confirmed', 'SUCCESS'],
        };
      } else if (s === 'processing') {
        where.status = { in: ['processing', 'in_progress'] };
      } else if (s === 'failed') {
        where.status = { in: ['failed', 'failure', 'cancelled', 'rejected'] };
      } else {
        where.status = equalsIgnoreCase(query.status);
      }
    }

    if (query.blockchain) {
      where.blockchain = await this.chainFilterKey(query.blockchain);
    }

    if (query.tokenSymbol) {
      where.tokenSymbol = equalsIgnoreCase(query.tokenSymbol);
    }

    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { reference: containsIgnoreCase(q) },
        { tokenSymbol: containsIgnoreCase(q) },
        { tokenName: containsIgnoreCase(q) },
        { blockchain: containsIgnoreCase(q) },
        { fromAddress: containsIgnoreCase(q) },
        { toAddress: containsIgnoreCase(q) },
        { hash: containsIgnoreCase(q) },
        { note: containsIgnoreCase(q) },
      ];
    }

    const page = Math.max(1, Number(query.page) || 1);
    const skip = (page - 1) * limit;

    // The period's totals are summed by the database, per direction and token, exactly (B31): no longer every row of the
    // period loaded into memory and added as floats. O(tokens) rows back.
    const [transactions, total, flows] = await Promise.all([
      this.prisma.cryptoTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip,
      }),
      this.prisma.cryptoTransaction.count({ where }),
      this.prisma.$queryRaw<FlowRow[]>`
        SELECT COALESCE("type" IN ('WITHDRAW', 'SEND', 'SELL_CRYPTO'), false) AS "outgoing",
               UPPER("token_symbol") AS "key",
               SUM(ABS("amount")) AS "total",
               COUNT(*) AS "count"
        FROM "crypto_transactions"
        WHERE "user_id" = ${userId}::uuid
          AND NOT ("needs_review" AND "type" = 'DEPOSIT')
        ${periodStart ? Prisma.sql`AND "created_at" >= ${periodStart}` : Prisma.empty}
        GROUP BY 1, 2`,
    ]);
    const byToken = flowTotals(flows);
    // Kept for the app: these add amounts of different tokens together, so they mean little; byToken is exact.
    let totalSent = new Prisma.Decimal(0);
    let totalReceived = new Prisma.Decimal(0);
    let txCount = 0;
    for (const flow of flows) {
      if (flow.outgoing) totalSent = totalSent.plus(flow.total);
      else totalReceived = totalReceived.plus(flow.total);
      txCount += Number(flow.count);
    }

    const chainName = await this.chainDisplayNames();
    const items = transactions.map((tx) =>
      formatCryptoTransactionHistoryItem(tx, chainName(tx.blockchain), {
        hideOwnAddress: !mayReceiveCrypto(req.user),
      }),
    );

    return {
      data: {
        items,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        analytics: {
          totalSent: totalSent.toNumber(),
          totalReceived: totalReceived.toNumber(),
          netFlow: totalReceived.minus(totalSent).toNumber(),
          txCount,
          byToken,
        },
      },
    };
  }

  async getTransactionByReference(req: AuthRequest, reference: string) {
    const userId = req.user.id;
    const transaction = await this.prisma.cryptoTransaction.findFirst({
      where: { userId, reference, ...CUSTOMER_VISIBLE_CRYPTO },
    });

    if (!transaction) {
      throw new NotFoundException('Crypto transaction not found');
    }

    const chainName = await this.chainDisplayNames();
    return {
      data: formatCryptoTransactionHistoryItem(
        transaction,
        chainName(transaction.blockchain),
        { hideOwnAddress: !mayReceiveCrypto(req.user) },
      ),
    };
  }

  async getTradeTransactions(
    req: AuthRequest,
    query: {
      type?: string;
      status?: string;
      period?: string;
      search?: string;
      limit?: number;
      page?: number;
    } = {},
  ) {
    const userId = req.user.id;
    // The controller's query type is not a DTO, so the values arrive as unvalidated strings.
    const requestedLimit = Number(query.limit);
    const limit =
      Number.isSafeInteger(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, 100)
        : 10;

    const where: Prisma.CryptoTradeTransactionWhereInput = { userId };

    const periodStart = this.getPeriodStartDate(query.period);
    if (periodStart) {
      where.createdAt = { gte: periodStart };
    }

    if (query.type) {
      const t = query.type.toUpperCase();
      if (t === 'BUY' || t === 'BUY_CRYPTO') {
        where.type = TransactionType.BUY_CRYPTO;
      } else if (t === 'SELL' || t === 'SELL_CRYPTO') {
        where.type = TransactionType.SELL_CRYPTO;
      }
    }

    if (query.status && query.status !== 'all') {
      const s = query.status.toUpperCase();
      if (isTransactionStatus(s)) {
        where.status = s;
      }
    }

    if (query.search?.trim()) {
      const q = query.search.trim();
      where.OR = [
        { reference: containsIgnoreCase(q) },
        { cryptoCurrency: containsIgnoreCase(q) },
        { fiatCurrency: containsIgnoreCase(q) },
        { walletAddress: containsIgnoreCase(q) },
      ];
    }

    const page = Math.max(1, Number(query.page) || 1);
    const skip = (page - 1) * limit;

    // B31: summed by the database per side and fiat currency, exactly. The legacy numbers are the wallet currency's
    // only: adding NGN to GHS gave a number in no currency. byCurrency carries every currency as exact strings. Failed
    // and cancelled trades are left out (as fiat totals do, D-002): since B70 an unpaid buy ends CANCELLED, and money
    // that never moved is not "sent".
    const [trades, total, flows] = await Promise.all([
      this.prisma.cryptoTradeTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip,
      }),
      this.prisma.cryptoTradeTransaction.count({ where }),
      this.prisma.$queryRaw<FlowRow[]>`
        SELECT ("type" = 'BUY_CRYPTO') AS "outgoing",
               UPPER("fiat_currency") AS "key",
               SUM(ABS("fiat_amount")) AS "total",
               COUNT(*) AS "count"
        FROM "crypto_trade_transactions"
        WHERE "user_id" = ${userId}::uuid
          AND "type" IN ('BUY_CRYPTO', 'SELL_CRYPTO')
          AND "status" NOT IN ('FAILED', 'CANCELLED')
        ${periodStart ? Prisma.sql`AND "created_at" >= ${periodStart}` : Prisma.empty}
        GROUP BY 1, 2`,
    ]);
    const byCurrency = flowTotals(flows);
    const walletCurrency = req.user.profile?.currencyCode.toUpperCase();
    const own = (walletCurrency && byCurrency[walletCurrency]) || null;
    const totalSent = own
      ? new Prisma.Decimal(own.sent)
      : new Prisma.Decimal(0);
    const totalReceived = own
      ? new Prisma.Decimal(own.received)
      : new Prisma.Decimal(0);
    const txCount = flows.reduce((sum, flow) => sum + Number(flow.count), 0);

    // A buy is delivered to the customer's own wallet; a sale goes to the provider's address.
    const ownAddressHidden = !mayReceiveCrypto(req.user);
    const items = trades.map((trade) => {
      const address =
        trade.type !== TransactionType.BUY_CRYPTO
          ? trade.settlementAddress
          : ownAddressHidden
            ? null
            : trade.walletAddress;
      const cryptoAmount = decimalString(trade.cryptoAmount);
      const fiatAmount = decimalString(trade.fiatAmount, 2);
      const rate = trade.rate && decimalString(trade.rate);
      return {
        id: trade.id,
        refId: trade.reference,
        reference: trade.reference,
        type: trade.type === TransactionType.BUY_CRYPTO ? 'buy' : 'sell',
        txType:
          trade.type === TransactionType.BUY_CRYPTO ? 'incoming' : 'outgoing',
        icon: trade.type === TransactionType.BUY_CRYPTO ? 'buy' : 'sell',
        title:
          trade.type === TransactionType.BUY_CRYPTO
            ? `Bought ${trade.cryptoCurrency}`
            : `Sold ${trade.cryptoCurrency}`,
        sub: `${cryptoAmount} ${trade.cryptoCurrency} @ ${trade.fiatCurrency} ${rate}`,
        status: trade.status.toLowerCase(),
        statusLabel: trade.status,
        amount: cryptoAmount,
        amountLocal: fiatAmount,
        totalAmount: fiatAmount,
        fee: decimalString(trade.fee),
        direction:
          trade.type === TransactionType.BUY_CRYPTO ? 'credit' : 'debit',
        currency: trade.cryptoCurrency,
        symbol: trade.cryptoCurrency,
        tokenSymbol: trade.cryptoCurrency,
        tokenName: trade.cryptoCurrency,
        blockchain: trade.cryptoNetwork,
        network: trade.cryptoNetwork,
        fromAddress: address,
        toAddress: address,
        formattedAmount: `${trade.type === TransactionType.BUY_CRYPTO ? '+' : '-'}${cryptoAmount} ${trade.cryptoCurrency}`,
        date: trade.createdAt.toISOString().split('T')[0],
        time: trade.createdAt.toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        }),
        createdAt: trade.createdAt.toISOString(),
        rate,
        cryptoUsdPrice:
          trade.cryptoUsdPrice && decimalString(trade.cryptoUsdPrice),
        fiatCurrency: trade.fiatCurrency,
        fiatAmount,
        cryptoAmount,
        cryptoCurrency: trade.cryptoCurrency,
        // B26 (additive): a sale's state; null for buys.
        saleState: trade.saleState,
      };
    });

    return {
      data: {
        items,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        analytics: {
          totalSent: totalSent.toNumber(),
          totalReceived: totalReceived.toNumber(),
          netFlow: totalReceived.minus(totalSent).toNumber(),
          txCount,
          currency: walletCurrency ?? null,
          byCurrency,
        },
      },
    };
  }
}

const TRANSACTION_STATUSES: ReadonlySet<string> = new Set(
  Object.values(TransactionStatus),
);

function isTransactionStatus(value: string): value is TransactionStatus {
  return TRANSACTION_STATUSES.has(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One (direction, token or currency) sum from the history aggregates. NUMERIC arrives as Decimal, COUNT as bigint. */
type FlowRow = {
  outgoing: boolean;
  key: string;
  total: Prisma.Decimal;
  count: bigint;
};

type FlowTotal = { sent: string; received: string; net: string; count: number };

/** Per key: sent, received and net as exact strings. O(rows). Never adds two keys together. */
function flowTotals(rows: FlowRow[]): Record<string, FlowTotal> {
  const sums = new Map<
    string,
    { sent: Prisma.Decimal; received: Prisma.Decimal; count: number }
  >();
  for (const row of rows) {
    const entry = sums.get(row.key) ?? {
      sent: new Prisma.Decimal(0),
      received: new Prisma.Decimal(0),
      count: 0,
    };
    const total = new Prisma.Decimal(row.total);
    if (row.outgoing) entry.sent = entry.sent.plus(total);
    else entry.received = entry.received.plus(total);
    entry.count += Number(row.count);
    sums.set(row.key, entry);
  }
  const out: Record<string, FlowTotal> = {};
  for (const [key, { sent, received, count }] of sums) {
    out[key] = {
      sent: decimalString(sent),
      received: decimalString(received),
      net: decimalString(received.minus(sent)),
      count,
    };
  }
  return out;
}

/** What sendRecordedWithdrawal needs to know about the sending side, settled before anything is held. */
type SendingSource = {
  provider: WalletProvider;
  accountRef: string;
  /** The company's own name for the wallet's chain. */
  chain: string;
};

/** A wallet as the app has always been given it: who holds it and which of several it is are ours to know. */
const toWalletResponse = (wallet: CryptoWallet) => ({
  id: wallet.id,
  refId: wallet.refId,
  walletId: wallet.walletId,
  chain: wallet.chain,
  name: wallet.name,
  isEvmCompatible: wallet.isEvmCompatible,
  protocol: wallet.protocol,
  address: wallet.address,
  memo: wallet.memo,
  createdAt: wallet.createdAt,
  updatedAt: wallet.updatedAt,
  userId: wallet.userId,
});

/** The answer to an accepted crypto withdrawal, first time or replayed (the app reads nothing from it). */
const CRYPTO_WITHDRAWAL_ACCEPTED = { data: {} } as const;

/** The provider's network for a chain slug, or null when it does not trade it. */
function providerNetworkOrNull(
  provider: TradeProvider,
  slug: string,
): string | null {
  try {
    return provider.resolveNetwork(slug);
  } catch (error) {
    if (error instanceof BadRequestException) return null;
    throw error;
  }
}

/** Another request with the same idempotency key recorded its withdrawal first. */
class IdempotencyTwinRecorded extends Error {}

/**
 * B109 / F3: how far below the indicative sell quote the app's price floor sits. Both prices come from Quidax (the quote
 * from purchase_quotes/sell, the order from initiate), so the gap is the market moving between the two (seconds to
 * minutes for a stablecoin against NGN) plus Quidax's quote and order pricing not being documented as identical. 1.5%
 * absorbs ordinary NGN movement without refusing honest sales, and caps what a customer can lose to a bad move at
 * 1.5% of the payout. A decimal string, as it is shown to the app.
 */
const SELL_QUOTE_TOLERANCE_PERCENT = '1.5';

/** The floor for a quoted payout: fiat x (1 - tolerance), rounded DOWN to 2 places (never above the tolerance). O(1). */
export function sellQuoteFloor(fiat: Prisma.Decimal): Prisma.Decimal {
  return fiat
    .times(new Prisma.Decimal(100).minus(SELL_QUOTE_TOLERANCE_PERCENT))
    .dividedBy(100)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
}

/** What recordWithdrawal needs to hold and record a withdrawal (a customer's, or a sale's send). */
type WithdrawalInput = {
  idempotencyKey: string;
  token: string;
  address: string;
  note?: string;
  /** The 400 when the balance cannot cover the amount (a sale names the network fee). */
  insufficientMessage?: string;
};
