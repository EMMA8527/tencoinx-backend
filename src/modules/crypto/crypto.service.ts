import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  BadGatewayException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { lockFiatWallets } from '../pay/ledger/fiat-ledger';
import { assertWithinKycLimits } from '../pay/limits/kyc-limits';
import { GetAssetsDto, GetTokensDto, GetWalletsDto } from './dto/wallets.dto';
import { OpenXSwitchLib } from './lib/openxswitchlib';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  EstimateWithdrawFeeDto,
  GetWithdrawAssetsDto,
} from './dto/withdraw.dto';
import { OpenXSwitchFeeEstimate } from './lib/types';
import {
  BuyCryptoDto,
  SellCryptoDto,
  GetTradeQuoteDto,
  GetTradeRatesDto,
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
  QuidaxRampQuote,
  TransactionStatus,
  TransactionType,
  User,
} from '@prisma/client';
import { AuthRequest } from 'src/common/types/guards.types';
import { OpenXSwitchService } from 'src/services/openxswitch/openxswitch.service';
import { TradeableAssetService } from 'src/services/tradeable-asset/tradeable-asset.service';
import { logUserActivity, USER_ACTIVITY } from 'src/utils/user-activity.util';
import { ExchangeRateService } from 'src/services/exchange-rate/exchange-rate.service';
import { NotificationService } from 'src/services/notification/notification.service';
import {
  QuidaxService,
  quidaxCustomer,
} from 'src/services/quidax/quidax.service';
import {
  QuidaxCustomer,
  QuidaxNetwork,
  QuidaxOffRampConfirmation,
  QuidaxOnRampConfirmation,
  QuidaxPayoutAccount,
  QuidaxRampResponse,
  QuidaxRampTransaction,
} from 'src/services/quidax/quidax.interfaces';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from 'src/redis/redis.constants';
import { acquireLease } from 'src/redis/redis-lock';
import { canonicalChain, canonicalTokenSymbol } from './lib/chains';
import {
  withdrawalReplayFailed,
  withdrawalReplayGone,
} from 'src/common/errors/withdrawal-replay-gone';
import {
  lookupStoredChain,
  OpenXSwitchChains,
  type ChainIdentity,
  type ChainIndex,
  type ChainLookup,
} from 'src/services/openxswitch/openxswitch-chains';
import {
  decimalString,
  exactMinus,
  parseDecimal,
} from 'src/utils/decimal.util';
import { containsIgnoreCase, equalsIgnoreCase } from 'src/utils/query.util';
import { bestEffort } from 'src/utils/best-effort.util';
import { generateReference } from 'src/utils/money.util';
import { redactForLog } from 'src/utils/text.util';
import {
  isDefiniteRefusal,
  ProviderRejectedException,
} from 'src/common/errors/provider-rejected.exception';
import { CRYPTO_TX_STATUS, lockCryptoWallet } from './lib/crypto-wallet-lock';
import {
  applySaleSendOutcome,
  grossUpForNetworkFee,
  namesMatch,
  notifySaleSendOutcome,
  resolveSaleChain,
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
  balance: string;
  /** Plain decimal, never an exponent (B24): "0.00000001", not "1e-8". */
  balanceInUsd: string;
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

/**
 * The idempotency key sent to OpenXSwitch for a customer's wallet on a chain (B74): the same for every request, so a
 * retry or a race on another instance gets the wallet OpenXSwitch already made, never a second one. `chain` is the
 * chain's OpenXSwitch slug (B83/L3), so "Tron", "TRON" and "tron" give one key. UUID-shaped (version nibble 5, RFC 4122
 * variant) from SHA-256, since OpenXSwitch's examples use UUIDs. Pure.
 */
export function walletIdempotencyKey(userId: string, chain: string): string {
  const hex = createHash('sha256')
    .update(`tcx:crypto-wallet:${userId}:${canonicalChain(chain)}`)
    .digest('hex');
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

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

@Injectable()
export class CryptoService {
  private readonly logger = new Logger(CryptoService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject('OpenXSwitchLib') private readonly openXSwitchLib: OpenXSwitchLib,
    private readonly openXSwitchService: OpenXSwitchService,
    private readonly quidaxService: QuidaxService,
    private readonly tradeableAssetService: TradeableAssetService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly notifications: NotificationService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly chains: OpenXSwitchChains,
  ) {}

  /**
   * B83/L3: the canonical chain for whatever the app sent (a chain's name or slug, any case), from OpenXSwitch's list.
   * A chain OpenXSwitch does not list is a 400, before anything is created or sent. L-3: so is a text more than one chain
   * answers to (a display name equal to another chain's slug, say); the chain's exact slug always resolves.
   */
  private async requireChain(requested: string): Promise<ChainIdentity> {
    const found = await this.chains.resolve(requested);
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
    const found = await this.chains
      .resolve(requested)
      .catch((): ChainLookup => ({ kind: 'unknown' }));
    return canonicalChain(
      found.kind === 'found' ? found.chain.slug : requested,
    );
  }

  async getAssets(req: AuthRequest, query: GetAssetsDto) {
    return {
      data: await this.getPortfolio(req.user.id, query),
    };
  }

  /**
   * Crypto holdings grouped by token, valued at live USD prices, in exact Decimal (B24, B31): a balance and a price are
   * multiplied once, summed exactly, and rounded only for display. Optional token and chain filters (the app's API client
   * sends them as query parameters). One grouped query plus one price call; O(tokens).
   */
  async getPortfolio(
    userId: string,
    filter: GetAssetsDto = {},
  ): Promise<CryptoPortfolio> {
    const holdings = await this.prisma.cryptoWalletAsset.groupBy({
      by: ['tokenSymbol'],
      where: {
        userId,
        ...(filter.token
          ? { tokenSymbol: equalsIgnoreCase(filter.token) }
          : {}),
        ...(filter.chain
          ? { chain: await this.chainFilterKey(filter.chain) }
          : {}),
      },
      _sum: { balance: true },
      _min: { tokenName: true },
      orderBy: { tokenSymbol: 'asc' },
    });

    const prices = await this.usdPrices();
    let total = new Prisma.Decimal(0);
    const assets: CryptoPortfolioAsset[] = holdings.map((holding) => {
      const balance = holding._sum.balance ?? new Prisma.Decimal(0);
      // No price (feed down, or a token it does not list): valued at 0, never guessed.
      const value = balance.times(
        prices.get(holding.tokenSymbol.toUpperCase()) ?? 0,
      );
      total = total.plus(value);
      return {
        tokenName: holding._min.tokenName ?? holding.tokenSymbol,
        tokenSymbol: holding.tokenSymbol,
        balance: decimalString(balance),
        balanceInUsd: usdString(value),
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
   * USD price per token from OpenXSwitch, as exact Decimals; stablecoins fall back to 1. A price that is not a positive
   * plain number is dropped. Empty (stablecoins only) when the feed is down. O(tokens).
   */
  private async usdPrices(
    coins?: string,
  ): Promise<Map<string, Prisma.Decimal>> {
    const response = await this.openXSwitchService
      .getFiatPrices({ baseCurrency: 'USD', ...(coins ? { coins } : {}) })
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

  async getWallets(req: AuthRequest, payload: GetWalletsDto) {
    return {
      data: await this.ensureWallet(req.user, payload.chain),
    };
  }

  /**
   * The customer's wallet on a chain, created on first use (B74). Many requests at once (two screens, two instances, a
   * double tap) end with one row and one OpenXSwitch wallet:
   * 1. One request takes a short Redis lease for (customer, chain) and creates; the others wait for its row. Waiting does
   *    not hold a database connection.
   * 2. The OpenXSwitch call carries a key derived from (customer, chain), so even a second call (a lease that expired
   *    mid-call, Redis flushed) gets the wallet OpenXSwitch already made.
   * 3. The unique (user_id, chain) index is the last word: a losing insert reads the winner's row.
   * Redis being down refuses (503) rather than skipping step 1; steps 2 and 3 would still hold.
   *
   * B83/L3: whatever the app sends ("Tron", "TRON", "tron", or a chain's display name) is resolved to OpenXSwitch's slug
   * first. The row, the lease, the idempotency key and the create body all use the slug, so one chain is one wallet.
   */
  async ensureWallet(user: User, rawChain: string): Promise<CryptoWallet> {
    const identity = await this.requireChain(rawChain);
    const chain = canonicalChain(identity.slug);
    const find = () =>
      this.prisma.cryptoWallet.findUnique({
        where: { userId_chain: { userId: user.id, chain } },
      });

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
        (await find()) ?? (await this.createWallet(user, chain, identity.slug))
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
   * Creates the wallet at OpenXSwitch and stores it. Call through ensureWallet only. OpenXSwitch takes a chain's `name`
   * or `slug`; it gets the slug exactly as its own list spells it (`slug`), and our row and key use its lower-case form
   * (`chain`).
   */
  private async createWallet(
    user: User,
    chain: string,
    slug: string,
  ): Promise<CryptoWallet> {
    const userId = user.id;
    const refId = user.walletRefId;

    const created = await this.openXSwitchLib.createWallet({
      refId,
      blockchain: slug,
      idempotencyKey: walletIdempotencyKey(userId, chain),
    });

    let wallet: CryptoWallet;
    try {
      wallet = await this.prisma.cryptoWallet.create({
        data: {
          refId,
          walletId: created.id,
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
        const winner = await this.prisma.cryptoWallet.findUnique({
          where: { userId_chain: { userId, chain } },
        });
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
   * The customer's non-zero balance lines, grouped by token. Each chain entry keeps `name` (the stored slug, which the
   * app sends back as the withdrawal's chain) and, B2.3 F4 (additive), `chainName`: OpenXSwitch's display name for it,
   * or the slug when the list is unavailable or does not resolve it (chainDisplayNames never fails).
   */
  async getWithdrawableAssets(req: AuthRequest) {
    const user = req.user;

    const [assets, chainName] = await Promise.all([
      this.prisma.cryptoWalletAsset.findMany({
        where: {
          userId: user.id,
          balance: { not: 0 },
        },
      }),
      this.chainDisplayNames(),
    ]);

    // Group by symbol to extract distinct tokens and their blockchains
    const tokensMap = new Map<
      string,
      {
        symbol: string;
        name: string;
        decimals: number;
        blockchains: { name: string; chainName: string; balance: string }[];
      }
    >();
    for (const asset of assets) {
      if (!tokensMap.has(asset.tokenSymbol)) {
        tokensMap.set(asset.tokenSymbol, {
          symbol: asset.tokenSymbol,
          name: asset.tokenName,
          decimals: asset.decimals,
          blockchains: [],
        });
      }
      const token = tokensMap.get(asset.tokenSymbol);
      const isBlockchainAlreadyAdded = token?.blockchains.some(
        (x) => x.name === asset.chain,
      );
      if (!isBlockchainAlreadyAdded) {
        token?.blockchains.push({
          name: asset.chain,
          chainName: chainName(asset.chain),
          balance: decimalString(asset.balance),
        });
      }
    }

    return {
      data: Array.from(tokensMap.values()),
    };
  }

  async withdrawAssets(req: AuthRequest, payload: GetWithdrawAssetsDto) {
    const user = req.user;

    const tokenSymbol = canonicalTokenSymbol(payload.token);
    const { address } = payload;

    const amount = parsePlainCryptoAmount(payload.amount);
    if (!amount?.greaterThan(0)) {
      throw new BadRequestException(
        'Enter the amount as a plain number greater than zero',
      );
    }

    // B83 / M-2: the wallet, its balance line and the withdrawal row are all stored under the chain's slug; the app may
    // name the chain either way, so it is resolved before anything is looked up or compared, replays included.
    const chain = await this.requireChain(payload.chain);
    const chainKey = canonicalChain(chain.slug);

    // B66: the same key again replays the first answer, as fiat withdrawals do, instead of refusing it as a duplicate.
    if (await this.replayCryptoWithdrawal(user.id, payload, amount, chainKey)) {
      return CRYPTO_WITHDRAWAL_ACCEPTED;
    }
    // B69: let through without the 2-minute slot as a replay, but the first withdrawal was released in between.
    if (req.withdrawalReplayOnly) throw withdrawalReplayGone();

    const wallet = await this.prisma.cryptoWallet.findUnique({
      where: { userId_chain: { userId: user.id, chain: chainKey } },
    });

    if (!wallet) throw new BadRequestException('Wallet not found');

    // B62: before the hold. With no key configured this refuses (503) and nothing is held.
    const providerAccount = await this.openXSwitchAccount();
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
        providerAccount,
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
      providerAccount,
      address,
      amount,
      tokenSymbol,
      blockchain: chain.slug,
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
   * Sends a withdrawal recordWithdrawal has recorded (and so holds), to OpenXSwitch. The one send path for withdrawals and
   * sales (B26). Resolves when OpenXSwitch accepted it, or when the outcome is unclear: the row then stays pending and
   * keeps its hold until the webhook or the reconciler closes it. A definite refusal fails the row (releasing the hold and
   * the key) and, for a sale's send, the sale with it, in one transaction; then it throws the refusal.
   */
  private async sendRecordedWithdrawal({
    withdrawal,
    wallet,
    providerAccount,
    address,
    amount,
    tokenSymbol,
    blockchain,
  }: {
    withdrawal: CryptoTransaction;
    wallet: CryptoWallet;
    providerAccount: string;
    address: string;
    amount: Prisma.Decimal;
    tokenSymbol: string;
    blockchain: string;
  }): Promise<void> {
    const { reference } = withdrawal;
    try {
      const txData = await this.openXSwitchLib.withdrawCrypto({
        // Ours, not the app's: two customers could send the same key. The webhook returns it, and finds the row by it.
        idempotencyKey: withdrawal.id,
        // Lets the reconciliation job find the transaction by our reference when this call's answer was lost.
        refId: reference,
        // Refused unsent if the keys changed since the row was recorded.
        providerAccount,
        walletId: wallet.walletId,
        address,
        amount: decimalString(amount),
        tokenSymbol,
        blockchain,
      });

      await bestEffort(
        this.logger,
        `Saving the provider answer for ${reference}`,
        () =>
          this.prisma.cryptoTransaction.updateMany({
            // The webhook can arrive first; keep what it saved.
            where: { id: withdrawal.id, providerTransactionId: null },
            data: {
              providerTransactionId: txData.id,
              hash: txData.txHash,
              environment: txData.environment,
              network: txData.network,
              totalFee: parseDecimal(txData.totalFee?.formatted) ?? 0,
              transactionMetaData: {
                ...txData,
              } as unknown as Prisma.InputJsonObject,
            },
          }),
      );
    } catch (error: unknown) {
      const refusal = this.withdrawalRefusal(error);
      if (refusal) {
        this.logger.warn(
          `Crypto withdrawal ${reference} refused: ${redactForLog(error)}`,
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
        throw refusal;
      }
      // It may still go through. The row stays pending and keeps the amount on hold until the webhook closes it.
      this.logger.error(
        `Crypto withdrawal ${reference} has no clear result, left pending: ${redactForLog(error)}`,
      );
    }
  }

  /**
   * True when a withdrawal with this key is already recorded and matches this request (B66), so the caller answers as
   * the first request did. The same key for a different withdrawal is a 409. A refused withdrawal released its key, so
   * it is not found here and the retry is a new withdrawal. L1: a withdrawal that failed later (OpenXSwitch or the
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

  /** The OpenXSwitch account the current keys point at; 503 when none is configured. */
  private async openXSwitchAccount(): Promise<string> {
    try {
      return await this.openXSwitchLib.accountFingerprint();
    } catch (error) {
      this.logger.error(
        `OpenXSwitch account unavailable, withdrawal refused: ${redactForLog(error)}`,
      );
      throw new ServiceUnavailableException(
        'Crypto withdrawals are unavailable right now. Please try again later.',
      );
    }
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
   * What the customer can still spend: OpenXSwitch's last reported balance minus withdrawals not yet settled. Only a
   * figure to act on when read under the wallet lock. M-2: the hold is every pending withdrawal of the token from this
   * wallet. A wallet is one chain (unique user_id, chain), so no chain text is compared: a hold recorded under any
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

  /** The error to show when OpenXSwitch definitely refused the withdrawal; null when the result is unclear. */
  private withdrawalRefusal(error: unknown): ProviderRejectedException | null {
    if (error instanceof ProviderRejectedException) return error;

    // HttpClient rejects with { status, message }, where message is the response body.
    const { status, message: body } = (error ?? {}) as {
      status?: number;
      message?: unknown;
    };
    const isProviderAnswer = Boolean(body) && typeof body === 'object';
    if (!isDefiniteRefusal(status) || (!isProviderAnswer && status !== 429))
      return null;

    // Other statuses are about our account or API key, which is not the customer's business.
    const reason = isProviderAnswer
      ? (body as { message?: unknown }).message
      : undefined;
    const canShow =
      (status === 400 || status === 422) && typeof reason === 'string';
    return new ProviderRejectedException(
      canShow
        ? reason
        : 'Unable to process this withdrawal. Please try again later.',
    );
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
    const wallet = await this.prisma.cryptoWallet.findUnique({
      where: {
        userId_chain: {
          userId: req.user.id,
          chain: canonicalChain(chain.slug),
        },
      },
    });
    if (!wallet) throw new BadRequestException('Wallet not found');

    let estimate: OpenXSwitchFeeEstimate;
    try {
      estimate = await this.openXSwitchLib.estimateWithdrawFee({
        walletId: wallet.walletId,
        amount: payload.amount,
        address: payload.address,
        tokenSymbol,
        blockchain: chain.slug,
      });
    } catch (error: unknown) {
      throw new BadRequestException(
        feeEstimateErrorMessage(error) ?? 'Unable to estimate the network fee',
      );
    }

    // A fee we cannot read is shown as 0, as before; the withdrawal itself is priced by OpenXSwitch when it is sent.
    const fee = parseDecimal(estimate?.fee) ?? new Prisma.Decimal(0);
    const feeInUsd = parseDecimal(estimate?.feeInUSD) ?? new Prisma.Decimal(0);
    const feeToken = (estimate?.token || tokenSymbol).toUpperCase();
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
   * The tokens OpenXSwitch supports and their chains (every page, B85). With `chain`, only tokens on that chain, each
   * listing that chain only; the chain must be one OpenXSwitch lists (by slug or name, any case), else 400. The list is
   * cached by OpenXSwitchChains, which serves a stale copy when OpenXSwitch is down. O(tokens x chains) per call.
   */
  async getSupportedTokens(query: GetTokensDto) {
    const tokens = await this.chains.supportedTokens();
    if (!query.chain) return { data: tokens };

    const wanted = canonicalChain((await this.requireChain(query.chain)).slug);
    const onChain = (chain: unknown) =>
      isPlainObject(chain) &&
      typeof chain.slug === 'string' &&
      canonicalChain(chain.slug) === wanted;
    const data: Record<string, unknown>[] = [];
    for (const token of tokens) {
      if (!isPlainObject(token) || !Array.isArray(token.blockchains)) continue;
      const chains = token.blockchains.filter(onChain);
      if (chains.length) data.push({ ...token, blockchains: chains });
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
    );
    const amount = this.tradeAmount(
      query.amount,
      amountType === 'fiat',
      'Quote amount',
    );
    const amountKey = decimalString(amount);

    const token = asset.symbol;
    const network = chain.blockchain;
    // B109: a sell quote is Quidax's non-binding price; it never places an order (each sale places its own).
    if (query.action === 'sell')
      return this.sellQuote({ token, network, currency, amount });
    // D-019: a buy quote places a Quidax order in the customer's name, so it needs the verified identity first.
    const customer = this.buyCustomer(user);
    const action = TransactionType.BUY_CRYPTO;
    const quoteCutoff = new Date(Date.now() - 10 * 60 * 1000);

    await this.prisma.quidaxRampQuote.deleteMany({
      where: { userId: user.id, createdAt: { lt: quoteCutoff } },
    });

    // B97: priced for the buyer's own wallet, on the Quidax network that wallet's chain is on (buyDestination).
    const destination = await this.buyDestination(user, network, undefined);
    const walletAddress = destination.address;

    let quote = await this.prisma.quidaxRampQuote.findFirst({
      where: {
        userId: user.id,
        action,
        token,
        network,
        currency,
        amount: amountKey,
        walletAddress,
        usedAt: null,
        createdAt: { gte: quoteCutoff },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!quote) {
      const merchantReference = this.getMerchantReference(
        user.id,
        'buy',
        `quote:${randomUUID()}`,
      );
      const quidaxResponse = await this.quidaxService.initiateBuy({
        amount: amount.toNumber(),
        currency,
        token,
        network: destination.slug,
        walletAddress,
        merchantReference,
        customer,
      });

      quote = await this.storeQuidaxQuote({
        userId: user.id,
        action,
        token,
        network,
        currency,
        amount: amountKey,
        walletAddress,
        response: quidaxResponse,
      });
    }

    const fiat = quote.fromAmount;
    const crypto = quote.toAmount;
    const fiatAmount = fiat.toNumber();
    const cryptoAmount = crypto.toNumber();
    return {
      data: {
        action: query.action,
        token,
        network,
        fiatCurrency: quote.currency,
        exchangeRate: null,
        rateId: quote.providerReference,
        tokenUsdPrice: null,
        tokenPriceInLocal: null,
        fiatAmount,
        cryptoAmount,
        total: fiatAmount,
        netReceived: cryptoAmount,
        merchantReference: quote.merchantReference,
        fiatAmountExact: decimalString(fiat),
        cryptoAmountExact: decimalString(crypto),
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
  private async sellQuote(input: {
    token: string;
    network: string;
    currency: string;
    amount: Prisma.Decimal;
  }) {
    const { token, network, currency, amount } = input;
    const quoted = await this.quidaxService.getSellQuote({
      amount: decimalString(amount),
      token,
      currency,
      network,
    });
    const fiat = parseDecimal(quoted.fiatAmount);
    if (!fiat?.greaterThan(0)) {
      throw new BadGatewayException('Quidax returned an unreadable sell quote');
    }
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
  private buyCustomer(user: AuthRequest['user']): QuidaxCustomer {
    const name = requireVerifiedIdentity(user.profile, VERIFY_BEFORE.buy, {
      logger: this.logger,
      userId: user.id,
      action: 'Buy',
    });
    return quidaxCustomer(user.email, name);
  }

  async buyCrypto(req: AuthRequest, payload: BuyCryptoDto) {
    const { user } = req;
    const userId = user.id;
    const userProfile = user.profile;

    if (!userProfile) throw new BadRequestException('User not found');
    // D-019: a verified identity first, before any lookup, wallet or order (fail closed).
    const customer = this.buyCustomer(user);

    const { asset, chain } = await this.tradeableAssetService.assertTradeable(
      payload.token,
      payload.network,
      'buy',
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
    this.assertWithinLimit(requested, cryptoBuyMin, cryptoBuyMax, currency);

    const destination = await this.buyDestination(
      user,
      network,
      payload.walletAddress,
    );
    const walletAddress = destination.address;

    const idempotencyReference = this.getMerchantReference(
      userId,
      'buy',
      payload.idempotencyKey,
    );
    const existingTrade = await this.prisma.cryptoTradeTransaction.findFirst({
      where: {
        userId,
        type: TransactionType.BUY_CRYPTO,
        transactionGroupReference: idempotencyReference,
      },
    });
    if (existingTrade) {
      return {
        message: 'Buy crypto initiated successfully',
        data: this.toTradeResponse(existingTrade),
      };
    }

    // B38, early: refuse before placing a Quidax order that could not be kept. Rechecked under the lock below.
    await assertWithinKycLimits(this.prisma, {
      userId,
      profile: userProfile,
      currency,
      amount: requested,
    });

    let quote = await this.claimQuote(
      await this.findRecentQuidaxQuote(
        userId,
        TransactionType.BUY_CRYPTO,
        token,
        network,
        currency,
        decimalString(requested),
        walletAddress,
      ),
    );
    let quidaxResponse: QuidaxRampResponse;
    if (quote) {
      quidaxResponse = this.toQuidaxRampResponse(quote);
    } else {
      quidaxResponse = await this.quidaxService.initiateBuy({
        amount: requested.toNumber(),
        currency,
        token,
        network: destination.slug,
        walletAddress,
        merchantReference: idempotencyReference,
        customer,
      });
      quote = await this.storeQuidaxQuote({
        userId,
        action: TransactionType.BUY_CRYPTO,
        token,
        network,
        currency,
        amount: decimalString(requested),
        walletAddress,
        response: quidaxResponse,
        used: true,
      });
    }
    const transaction = quidaxResponse.data;
    const confirmation = await this.quidaxService.confirmBuy(
      transaction.merchant_reference,
    );
    const confirmationJson = this.toOnRampConfirmationJson(confirmation.data);
    const bankInfo: Prisma.InputJsonObject = {
      accountName: confirmation.data.account_name,
      accountNumber: confirmation.data.account_number,
      name: confirmation.data.bank_name,
      amountExpected: confirmation.data.amount_expected,
      reference: confirmation.data.reference,
    };

    const fiatAmount =
      parseDecimal(confirmation.data.amount) ??
      parseDecimal(transaction.from_amount);
    if (!fiatAmount?.greaterThan(0)) {
      throw new BadGatewayException('Quidax returned no amount for this order');
    }
    if (transaction.from_currency.toUpperCase() !== currency) {
      // Never counted or stored in a currency we did not ask for. The unpaid Quidax order lapses on its own.
      this.logger.error(
        `Buy ${transaction.merchant_reference} priced by Quidax in ${transaction.from_currency}, not ${currency}: refused, order not kept`,
      );
      throw new BadGatewayException(
        'Unable to place this order right now. Please try again later.',
      );
    }

    const newTradeData: Prisma.CryptoTradeTransactionCreateInput = {
      reference: transaction.reference,
      transactionGroupReference: idempotencyReference,
      sequenceId: transaction.merchant_reference,
      transactionId: transaction.public_id,
      provider: 'QUIDAX',
      type: TransactionType.BUY_CRYPTO,
      status: 'PENDING',
      fiatAmount,
      fiatCurrency: currency,
      fee: parseDecimal(confirmation.data.processor_fee) ?? 0,
      totalFeeUSD: '0',
      networkFee: '0',
      networkFeeUSD: '0',
      platformFee: '0',
      platformFeeUSD: '0',
      cryptoAmount: transaction.to_amount,
      cryptoCurrency: transaction.to_currency.toUpperCase(),
      cryptoNetwork: network?.toUpperCase(),
      walletAddress,
      paymentMethod: PaymentMethodType.BANK_TRANSFER,
      bankInfo,
      settlementInfo: this.toQuidaxTransactionJson(transaction),
      fiatResponse: confirmationJson,
      tradeResponse: {
        initiate: this.toQuidaxResponseJson(quidaxResponse),
        confirm: confirmationJson,
      },
      user: { connect: { id: userId } },
    };

    // B38: the limit check and the order commit together under the wallet lock every send and withdrawal also takes,
    // so parallel buys (or a buy racing a send) can never pass the limit between them.
    const { trade, created } = await this.createTrade(
      newTradeData,
      async (tx) => {
        await lockFiatWallets(tx, [{ userId, currency }]);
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
          // L1: the Quidax order exists but is not kept. It is harmless while unpaid, but a person may need to match a
          // transfer the customer makes to it anyway.
          this.logger.error(
            `Buy ${transaction.merchant_reference} refused by the limit recheck after the Quidax order was placed: ${redactForLog(error)}`,
          );
          throw error;
        }
      },
    );
    if (!created) {
      return {
        message: 'Buy crypto initiated successfully',
        data: this.toTradeResponse(trade),
      };
    }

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

    return {
      message: 'Buy crypto initiated successfully',
      data: {
        ...this.toTradeResponse(trade),
        bankInfo: trade.bankInfo,
        amountExpected: confirmation.data.amount_expected,
        paymentReference: confirmation.data.reference,
      },
    };
  }

  /**
   * B97 (D-014): where a buy (and its quote) is delivered: the caller's own wallet on `network`, found by user id and chain
   * (created on first use, B74). Never an address from the request. A client that still sends `walletAddress` must name
   * that same wallet, or the buy is refused (400) before any Quidax order is placed; an empty one is treated as absent.
   *
   * The Quidax network is derived from the wallet's own chain slug, as the sale derives it (placeSaleOrder), so the order
   * and the wallet can never be on two networks. The network the request named must map to the same Quidax network; if
   * the two disagree (an OpenXSwitch chain whose name and slug point at different networks), the buy is refused (503)
   * rather than risk crypto sent on a network the wallet is not on. A memo-tagged wallet is refused too (503): Quidax's
   * order carries no memo, so the crypto could not be credited.
   *
   * A wallet we cannot set up, or one with no address, is a clear 503, not a generic 500.
   */
  private async buyDestination(
    user: User,
    network: string,
    sentAddress: string | undefined,
  ): Promise<BuyDestination> {
    // 400 when Quidax does not trade this network, before any wallet is created for it.
    const requestedQuidaxNetwork = this.quidaxService.resolveNetwork(network);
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
        `Buy refused: wallet ${wallet.id} on ${wallet.chain} needs a memo, which a Quidax order cannot carry`,
      );
      throw new ServiceUnavailableException(BUY_MEMO_WALLET_UNSUPPORTED);
    }
    const walletQuidaxNetwork = this.quidaxNetworkOrNull(wallet.chain);
    if (walletQuidaxNetwork !== requestedQuidaxNetwork) {
      this.logger.error(
        `Buy refused: wallet ${wallet.id} is on chain ${wallet.chain} (Quidax ${walletQuidaxNetwork ?? 'unsupported'}), but the request's network ${network} is Quidax ${requestedQuidaxNetwork}`,
      );
      throw new ServiceUnavailableException(BUY_NETWORK_UNAVAILABLE);
    }
    return { address, slug: wallet.chain };
  }

  /** Quidax's network for a chain slug, or null when Quidax does not trade it. */
  private quidaxNetworkOrNull(slug: string): QuidaxNetwork | null {
    try {
      return this.quidaxService.resolveNetwork(slug);
    } catch (error) {
      if (error instanceof BadRequestException) return null;
      throw error;
    }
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
   *    memo-tagged address is refused (OpenXSwitch cannot send a memo). Then the price floor (F3, minFiatAmount): an
   *    order that pays less is refused (409) here, before anything is held.
   * 3. The gross-up (grossUpForNetworkFee): OpenXSwitch's fee for exactly the amount sent, quoted twice and required to
   *    agree, so Quidax receives exactly the amount it expects.
   * 4. The send through the locked withdrawal path: recordWithdrawal holds the gross amount (balance, pending holds,
   *    precision, idempotency) and writes the sale in the same transaction; sendRecordedWithdrawal sends it. A refusal
   *    fails the send and the sale together, releasing the hold.
   * From then on only OpenXSwitch's verified outcome and Quidax's re-fetched order move the sale (crypto-sale.ts).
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
    const saleGroupReference = this.getMerchantReference(
      userId,
      'sell',
      payload.idempotencyKey,
    );
    const merchantReference = freshSaleMerchantReference();

    const asset = await this.tradeableAssetService.findAsset(payload.token);
    if (!asset?.sellEnabled) {
      throw new BadRequestException(
        `${payload.token.toUpperCase()} is not available to sell.`,
      );
    }
    const token = canonicalTokenSymbol(asset.symbol);
    const chain = this.saleChain(
      await this.chains.snapshot(),
      asset.blockchains.map((configured) => configured.blockchain),
      payload.network,
      token,
    );
    const chainKey = canonicalChain(chain.slug);

    // B66 / B69: the same key again answers as the first time did; nothing is placed or sent twice.
    const prior = await this.prisma.cryptoTradeTransaction.findUnique({
      where: { transactionGroupReference: saleGroupReference },
    });
    if (prior) return this.replaySale(prior, sellAmount, token, chainKey);
    if (req.withdrawalReplayOnly) throw withdrawalReplayGone();

    // The sell limits are in USD. No price means no check, so no sell: never priced at a guess.
    const tokenUsdPrice = (await this.usdPrices(token)).get(token);
    if (!tokenUsdPrice) {
      throw new ServiceUnavailableException(
        `We cannot price ${token} right now. Please try again shortly.`,
      );
    }
    const { cryptoSellMin, cryptoSellMax } = req.platformSettings;
    this.assertWithinLimit(
      sellAmount.times(tokenUsdPrice),
      cryptoSellMin,
      cryptoSellMax,
      'USD',
    );

    const verifiedName = await this.verifiedNameForSale(userId);
    const payoutAccount = await this.salePayoutAccount(
      userId,
      currency,
      payload.payoutAccountId,
    );
    if (!namesMatch(verifiedName, payoutAccount.accountName)) {
      throw new BadRequestException(SALE_NAME_MISMATCH);
    }

    const wallet = await this.prisma.cryptoWallet.findUnique({
      where: { userId_chain: { userId, chain: chainKey } },
    });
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
    const providerAccount = await this.openXSwitchAccount();

    const order = await this.placeSaleOrder({
      merchantReference,
      sellAmount,
      token,
      currency,
      chain,
      payoutAccount,
      verifiedName,
      email: user.email,
    });

    // F3: price protection. Quidax priced the order just now; below the customer's minimum nothing is held or sent and
    // the unpaid order lapses at Quidax. The key is not used up (F2): the customer may retry with it.
    if (minFiatAmount && order.fiatAmount.lessThan(minFiatAmount)) {
      this.logger.warn(
        `Sale ${merchantReference}: Quidax priced it below the customer's minimum; refused, nothing sent`,
      );
      throw new ConflictException(
        `The price moved: this sale would now pay ${decimalString(order.fiatAmount, 2)} ${currency}, below your minimum of ${decimalString(minFiatAmount, 2)} ${currency}. Get a new quote and try again.`,
      );
    }

    const gross = await this.grossUpSale(
      wallet,
      sellAmount,
      token,
      chain.slug,
      order.deposit.address,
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
          address: order.deposit.address,
          note: `Crypto sale ${order.transaction.reference}`,
          insufficientMessage: `Insufficient balance to cover ${decimalString(sellAmount)} ${token} and the ${decimalString(gross.fee)} ${token} network fee`,
        },
        gross.send,
        providerAccount,
        (tx, withdrawal) =>
          tx.cryptoTradeTransaction.create({
            data: this.saleTradeData({
              userId,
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
      providerAccount,
      address: order.deposit.address,
      amount: gross.send,
      tokenSymbol: token,
      blockchain: chain.slug,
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

  /** B95: the chain a sale is on, or a clean 400 saying why not (resolveSaleChain). */
  private saleChain(
    index: ChainIndex,
    configured: readonly string[],
    requested: string,
    token: string,
  ): ChainIdentity {
    const found = resolveSaleChain(index, configured, requested);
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
   * The bank account the sale pays: the one the customer chose (theirs, active, a verified bank account in the wallet
   * currency; anything else is a 404, never another customer's), or their default. O(1) queries.
   */
  private async salePayoutAccount(
    userId: string,
    currency: string,
    payoutAccountId: string | undefined,
  ): Promise<PayoutAccount> {
    const account = await this.prisma.payoutAccount.findFirst({
      where: {
        userId,
        ...(payoutAccountId ? { id: payoutAccountId } : {}),
        status: GenericStatus.ACTIVE,
        methodType: PaymentMethodType.BANK_TRANSFER,
        isVerified: true,
        OR: [
          { currencyCode: equalsIgnoreCase(currency) },
          { currencyCode: null },
        ],
      },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
    if (!account?.bankName || !account.accountNumber || !account.accountName) {
      if (payoutAccountId)
        throw new NotFoundException('Payout account not found');
      throw new BadRequestException(
        'Add a bank payout account in your own name before selling crypto',
      );
    }
    return account;
  }

  /**
   * Places the Quidax off-ramp order and gets its deposit address, checking every answer against what was asked. Any
   * answer that is not ours is a 502 and nothing is sent: an unconfirmed or unpaid Quidax order lapses on its own.
   */
  private async placeSaleOrder(input: {
    merchantReference: string;
    sellAmount: Prisma.Decimal;
    token: string;
    currency: string;
    chain: ChainIdentity;
    payoutAccount: PayoutAccount;
    verifiedName: VerifiedName;
    email: string;
  }): Promise<SaleOrder> {
    const { merchantReference, sellAmount, token, currency, chain } = input;
    const { payoutAccount, verifiedName } = input;
    const network = this.quidaxService.resolveNetwork(chain.slug);
    const refuse = (why: string): never => {
      this.logger.error(`Sale ${merchantReference}: ${why}; nothing sent`);
      throw new BadGatewayException(
        'Unable to place this sale right now. Please try again later.',
      );
    };

    // F7: every field we read or store is checked to be text before it is used, so a malformed answer is this 502,
    // never a TypeError (500) or a row Prisma refuses.
    const text = (value: unknown, field: string): string =>
      typeof value === 'string'
        ? value
        : refuse(`Quidax answered a non-text ${field}`);

    const bankCode = await this.quidaxService.resolveBankCode(
      payoutAccount.bankName,
      payoutAccount.bankCode,
    );
    const initiated = (
      await this.quidaxService.initiateSell({
        amount: decimalString(sellAmount),
        currency,
        token,
        network: chain.slug,
        merchantReference,
        customer: {
          email: input.email,
          first_name: verifiedName.first,
          last_name: verifiedName.last,
        },
      })
    ).data;
    const transaction: QuidaxRampTransaction = {
      public_id: text(initiated.public_id, 'public_id'),
      reference: text(initiated.reference, 'reference'),
      merchant_reference: text(
        initiated.merchant_reference,
        'merchant_reference',
      ),
      from_currency: text(initiated.from_currency, 'from_currency'),
      to_currency: text(initiated.to_currency, 'to_currency'),
      from_amount: text(initiated.from_amount, 'from_amount'),
      to_amount: text(initiated.to_amount, 'to_amount'),
      status: text(initiated.status, 'status'),
      // Kept for support when Quidax sends them as text; never acted on.
      ...optionalTextFields(initiated, [
        'network',
        'blockchain_fee',
        'created_at',
        'updated_at',
      ]),
    };
    const fiatAmount = parseDecimal(transaction.to_amount);
    if (transaction.merchant_reference !== merchantReference)
      refuse('Quidax answered for another merchant reference');
    if (transaction.from_currency.toLowerCase() !== token.toLowerCase())
      refuse(`Quidax priced ${transaction.from_currency}, not ${token}`);
    if (transaction.to_currency.toLowerCase() !== currency.toLowerCase())
      refuse(`Quidax pays ${transaction.to_currency}, not ${currency}`);
    if (!parseDecimal(transaction.from_amount)?.equals(sellAmount))
      refuse(
        `Quidax expects ${transaction.from_amount}, not ${decimalString(sellAmount)}`,
      );
    if (!fiatAmount?.greaterThan(0) || fiatAmount.decimalPlaces() > 8)
      refuse('Quidax returned no usable payout amount');

    const attachedAnswer = (
      await this.quidaxService.addOffRampBankAccount(
        merchantReference,
        bankCode,
        payoutAccount.accountNumber,
        currency,
      )
    ).data;
    const attached: QuidaxPayoutAccount = {
      public_id: text(attachedAnswer.public_id, 'bank account public_id'),
      status: text(attachedAnswer.status, 'bank account status'),
      metadata: {
        account_number: text(
          attachedAnswer.metadata?.account_number,
          'account_number',
        ),
        account_name: text(
          attachedAnswer.metadata?.account_name,
          'account_name',
        ),
        bank_code: text(attachedAnswer.metadata?.bank_code, 'bank_code'),
      },
    };
    if (attached.metadata.account_number !== payoutAccount.accountNumber)
      refuse('Quidax attached another account number');
    // Quidax's own resolution of the account's name, checked against the KYC name again: the stored name was resolved
    // by another provider when the account was added.
    if (!namesMatch(verifiedName, attached.metadata.account_name)) {
      this.logger.warn(
        `Sale ${merchantReference}: Quidax's resolved account name does not match the verified name; refused, nothing sent`,
      );
      throw new BadRequestException(SALE_NAME_MISMATCH);
    }

    const confirmed = (await this.quidaxService.confirmSell(merchantReference))
      .data;
    if (
      confirmed.tag !== null &&
      confirmed.tag !== undefined &&
      confirmed.tag !== ''
    )
      refuse('the deposit address needs a memo/tag, which a send cannot carry');
    const deposit: QuidaxOffRampConfirmation = {
      id: text(confirmed.id, 'deposit id'),
      address: text(confirmed.address, 'deposit address').trim(),
      tag: null,
      network: text(confirmed.network, 'deposit network'),
      currency: text(confirmed.currency, 'deposit currency'),
      status: text(confirmed.status, 'deposit status'),
    };
    if (deposit.currency.toLowerCase() !== token.toLowerCase())
      refuse(`the deposit address is for ${deposit.currency}, not ${token}`);
    // QuidaxNetwork's values are Quidax's own lower-case network names.
    if (deposit.network.toLowerCase() !== String(network))
      refuse(`the deposit address is on ${deposit.network}, not ${network}`);
    if (!/^[A-Za-z0-9:_-]{10,256}$/.test(deposit.address))
      refuse('the deposit address is malformed');

    return {
      transaction,
      fiatAmount: fiatAmount as Prisma.Decimal,
      attached,
      deposit,
    };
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
   * The amount to send so that Quidax receives exactly `sellAmount` (grossUpForNetworkFee). OpenXSwitch is asked for the
   * fee twice: for the amount, then for the grossed-up amount actually sent; the two must agree, so the fee added is the
   * fee charged on exactly what is sent. Any refusal is before anything is held or sent.
   */
  private async grossUpSale(
    wallet: CryptoWallet,
    sellAmount: Prisma.Decimal,
    token: string,
    blockchain: string,
    address: string,
    decimals: number,
  ): Promise<{ send: Prisma.Decimal; fee: Prisma.Decimal }> {
    const quote = async (amount: Prisma.Decimal) => {
      let estimate: OpenXSwitchFeeEstimate;
      try {
        estimate = await this.openXSwitchLib.estimateWithdrawFee({
          walletId: wallet.walletId,
          amount: decimalString(amount),
          address,
          tokenSymbol: token,
          blockchain,
        });
      } catch (error) {
        this.logger.warn(
          `Sale fee estimate unavailable: ${redactForLog(error)}`,
        );
        throw new ServiceUnavailableException(
          'We cannot get the network fee right now. Please try again shortly.',
        );
      }
      const grossed = grossUpForNetworkFee({
        amount: sellAmount,
        fee: estimate?.fee,
        feeToken: estimate?.token,
        token,
        decimals,
      });
      if (grossed.kind === 'refused') {
        this.logger.error(
          `Sale refused: network fee ${grossed.reason} (fee=${String(estimate?.fee)} token=${String(estimate?.token)})`,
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
      throw new ServiceUnavailableException(
        'The network fee is changing. Please try again.',
      );
    }
    return first;
  }

  /** The sale's trade row: what Quidax confirmed, what is sent, and where Quidax pays (account number masked). */
  private saleTradeData(input: {
    userId: string;
    saleGroupReference: string;
    order: SaleOrder;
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
    const { transaction, deposit, attached } = order;
    const bankAccount: Prisma.InputJsonObject = {
      public_id: attached.public_id,
      metadata: {
        account_number: maskAccountNumber(attached.metadata.account_number),
        bank_code: attached.metadata.bank_code,
        account_name: attached.metadata.account_name,
      },
      status: attached.status,
      bank_name: payoutAccount.bankName,
    };
    const confirmation = this.toOffRampConfirmationJson(deposit);
    return {
      reference: transaction.reference,
      transactionGroupReference: input.saleGroupReference,
      // This attempt's own merchant reference (placeSaleOrder checked Quidax answered for it): the webhook and the
      // requery find and fetch the order by it.
      sequenceId: transaction.merchant_reference,
      transactionId: transaction.public_id,
      provider: 'QUIDAX',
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
      settlementAddress: deposit.address,
      paymentMethod: PaymentMethodType.BANK_TRANSFER,
      bankInfo: bankAccount,
      settlementInfo: {
        ...this.toQuidaxTransactionJson(transaction),
        address: deposit.address,
        network: deposit.network,
        tag: deposit.tag,
        currency: deposit.currency,
        addressStatus: deposit.status,
      },
      cryptoResponse: confirmation,
      tradeResponse: {
        initiate: this.toQuidaxTransactionJson(transaction),
        bankAccount,
        confirm: confirmation,
      },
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

  private getMerchantReference(
    userId: string,
    type: 'buy' | 'sell',
    idempotencyKey: string,
  ): string {
    const digest = createHash('sha256')
      .update(`${userId}:${type}:${idempotencyKey}`)
      .digest('hex')
      .slice(0, 32);
    return `tcx-${type}-${digest}`;
  }

  private storeQuidaxQuote(input: {
    userId: string;
    action: TransactionType;
    token: string;
    network: string;
    currency: string;
    amount: string;
    walletAddress: string | null;
    response: QuidaxRampResponse;
    /** Saved already claimed by the order being placed, so no other request can reuse it. */
    used?: boolean;
  }): Promise<QuidaxRampQuote> {
    const transaction = input.response.data;
    return this.prisma.quidaxRampQuote.create({
      data: {
        userId: input.userId,
        action: input.action,
        token: input.token,
        network: input.network,
        currency: input.currency,
        amount: input.amount,
        walletAddress: input.walletAddress,
        merchantReference: transaction.merchant_reference,
        providerTransactionId: transaction.public_id,
        providerReference: transaction.reference,
        fromCurrency: transaction.from_currency,
        toCurrency: transaction.to_currency,
        fromAmount: transaction.from_amount,
        toAmount: transaction.to_amount,
        status: transaction.status,
        blockchainFee: parseDecimal(transaction.blockchain_fee),
        usedAt: input.used ? new Date() : null,
      },
    });
  }

  /** Takes a quote for one order. Two requests can find the same quote; only the one that claims it may use it. */
  private async claimQuote(
    quote: QuidaxRampQuote | null,
  ): Promise<QuidaxRampQuote | null> {
    if (!quote) return null;
    const { count } = await this.prisma.quidaxRampQuote.updateMany({
      where: { id: quote.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    return count === 1 ? quote : null;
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

  private findRecentQuidaxQuote(
    userId: string,
    action: TransactionType,
    token: string,
    network: string,
    currency: string,
    amount: string,
    walletAddress: string | null,
  ): Promise<QuidaxRampQuote | null> {
    return this.prisma.quidaxRampQuote.findFirst({
      where: {
        userId,
        action,
        token,
        network,
        currency,
        amount,
        walletAddress,
        usedAt: null,
        createdAt: { gte: new Date(Date.now() - 10 * 60 * 1000) },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  private toQuidaxRampResponse(quote: QuidaxRampQuote): QuidaxRampResponse {
    return {
      status: 'ok',
      message: 'Transaction quote retrieved',
      data: {
        public_id: quote.providerTransactionId,
        reference: quote.providerReference,
        merchant_reference: quote.merchantReference,
        from_currency: quote.fromCurrency,
        to_currency: quote.toCurrency,
        from_amount: decimalString(quote.fromAmount),
        to_amount: decimalString(quote.toAmount),
        status: quote.status,
        ...(quote.blockchainFee === null
          ? {}
          : { blockchain_fee: decimalString(quote.blockchainFee) }),
      },
    };
  }

  private toQuidaxTransactionJson(
    transaction: QuidaxRampTransaction,
  ): Prisma.InputJsonObject {
    return {
      public_id: transaction.public_id,
      reference: transaction.reference,
      merchant_reference: transaction.merchant_reference,
      from_currency: transaction.from_currency,
      to_currency: transaction.to_currency,
      from_amount: transaction.from_amount,
      to_amount: transaction.to_amount,
      status: transaction.status,
      ...(transaction.network === undefined
        ? {}
        : { network: transaction.network }),
      ...(transaction.blockchain_fee === undefined
        ? {}
        : { blockchain_fee: transaction.blockchain_fee }),
      ...(transaction.created_at === undefined
        ? {}
        : { created_at: transaction.created_at }),
      ...(transaction.updated_at === undefined
        ? {}
        : { updated_at: transaction.updated_at }),
    };
  }

  private toOnRampConfirmationJson(
    confirmation: QuidaxOnRampConfirmation,
  ): Prisma.InputJsonObject {
    return {
      public_id: confirmation.public_id,
      account_name: confirmation.account_name,
      account_number: confirmation.account_number,
      bank_name: confirmation.bank_name,
      reference: confirmation.reference,
      amount: confirmation.amount,
      amount_expected: confirmation.amount_expected,
      ...(confirmation.processor_fee === undefined
        ? {}
        : { processor_fee: confirmation.processor_fee }),
      ...(confirmation.vat === undefined ? {} : { vat: confirmation.vat }),
      ...(confirmation.created_at === undefined
        ? {}
        : { created_at: confirmation.created_at }),
      ...(confirmation.updated_at === undefined
        ? {}
        : { updated_at: confirmation.updated_at }),
    };
  }

  private toOffRampConfirmationJson(
    confirmation: QuidaxOffRampConfirmation,
  ): Prisma.InputJsonObject {
    return {
      id: confirmation.id,
      address: confirmation.address,
      tag: confirmation.tag,
      network: confirmation.network,
      currency: confirmation.currency,
      status: confirmation.status,
      ...(confirmation.assigned_at === undefined
        ? {}
        : { assigned_at: confirmation.assigned_at }),
    };
  }

  private toQuidaxResponseJson(
    response: QuidaxRampResponse,
  ): Prisma.InputJsonObject {
    return {
      status: response.status,
      message: response.message,
      data: this.toQuidaxTransactionJson(response.data),
    };
  }

  /**
   * B68: compares the exact amount, never a rounded one (Math.round let 100.4 pass a 100 maximum and 0.5 pass a 1
   * minimum). The bounds are platform settings, read as the decimals they were entered as. O(1).
   */
  private assertWithinLimit(
    value: Prisma.Decimal,
    min: number,
    max: number,
    unit: string,
  ) {
    if (
      value.greaterThanOrEqualTo(new Prisma.Decimal(min)) &&
      value.lessThanOrEqualTo(new Prisma.Decimal(max))
    )
      return;

    throw new BadRequestException(
      `Amount must be between ${min.toLocaleString()} ${unit} and ${max.toLocaleString()} ${unit}.`,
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
   * M-2: rows store the chain's slug; the app shows a name. Display names from OpenXSwitch's list, as a lookup that never
   * fails: with no list, or a chain it does not resolve, the stored text is the name. One list read, then O(1) per row.
   * B2.5 N-3: every caller passes a stored chain (a balance line's, a crypto transaction's), so it is looked up as one
   * (lookupStoredChain): the stored "bsc" is the listed slug "BSC" even where another chain is NAMED "bsc".
   */
  private async chainDisplayNames(): Promise<(stored: string) => string> {
    const index: ChainIndex | null = await this.chains
      .snapshot()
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
      formatCryptoTransactionHistoryItem(tx, chainName(tx.blockchain)),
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

    const items = trades.map((trade) => {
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
        fromAddress:
          trade.type === TransactionType.BUY_CRYPTO
            ? trade.walletAddress
            : trade.settlementAddress,
        toAddress:
          trade.type === TransactionType.BUY_CRYPTO
            ? trade.walletAddress
            : trade.settlementAddress,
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

/**
 * The provider error reaches us either as `{ message: string }` or wrapped as
 * `{ message: { message: string } }`; anything else gets the generic text.
 */
function feeEstimateErrorMessage(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('message' in error)) {
    return null;
  }
  const { message } = error;
  if (typeof message === 'string') return message || null;
  if (
    typeof message === 'object' &&
    message !== null &&
    'message' in message &&
    typeof message.message === 'string'
  ) {
    return message.message || null;
  }
  return null;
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

/** The answer to an accepted crypto withdrawal, first time or replayed (the app reads nothing from it). */
const CRYPTO_WITHDRAWAL_ACCEPTED = { data: {} } as const;

/** Another request with the same idempotency key recorded its withdrawal first. */
class IdempotencyTwinRecorded extends Error {}

/** The error when a payout account's name is not the customer's verified name (Quidax would refuse it too). */
const SALE_NAME_MISMATCH =
  'The name on this bank account does not match your verified name. Choose an account in your own name.';

/** Bank account numbers are never stored on a trade or logged in full (AGENTS.md §4): the last 4 digits only. */
function maskAccountNumber(accountNumber: string): string {
  const digits = accountNumber.trim();
  return digits.length <= 4 ? '****' : `******${digits.slice(-4)}`;
}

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

/** The optional fields of a Quidax answer that are text, for storing as Quidax sent them. O(keys). */
function optionalTextFields<K extends string>(
  source: Partial<Record<K, unknown>>,
  keys: readonly K[],
): Partial<Record<K, string>> {
  const picked: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string') picked[key] = value;
  }
  return picked;
}

/**
 * F2: one Quidax merchant reference per sale attempt, never derived from the customer's key: 128 random bits, in the
 * same `tcx-sell-` + 32 hex shape as before, so nothing that reads the stored reference changes.
 */
function freshSaleMerchantReference(): string {
  return `tcx-sell-${randomBytes(16).toString('hex')}`;
}

/** A Quidax sell order, checked: the order, its payout amount, the attached account and the deposit address. */
type SaleOrder = {
  transaction: QuidaxRampTransaction;
  fiatAmount: Prisma.Decimal;
  attached: QuidaxPayoutAccount;
  deposit: QuidaxOffRampConfirmation;
};

/** What recordWithdrawal needs to hold and record a withdrawal (a customer's, or a sale's send). */
type WithdrawalInput = {
  idempotencyKey: string;
  token: string;
  address: string;
  note?: string;
  /** The 400 when the balance cannot cover the amount (a sale names the network fee). */
  insufficientMessage?: string;
};
