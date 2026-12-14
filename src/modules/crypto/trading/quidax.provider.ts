import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  type CryptoTradeTransaction,
  PaymentMethodType,
  Prisma,
  type QuidaxRampQuote,
  TradeDirection,
  TradeProviderId,
  TransactionType,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { NotificationService } from '../../../services/notification/notification.service';
import type {
  QuidaxNetwork,
  QuidaxOffRampConfirmation,
  QuidaxOnRampConfirmation,
  QuidaxPayoutAccount,
  QuidaxRampResponse,
  QuidaxRampTransaction,
} from '../../../services/quidax/quidax.interfaces';
import {
  quidaxMethods,
  requireQuidaxCurrency,
} from '../../../services/quidax/quidax-currencies';
import {
  localMobileMoneyNumber,
  readChargeFailure,
  readOtpFailure,
} from '../../../services/quidax/quidax-mobile-money';
import {
  quidaxCustomer,
  QuidaxRequestError,
  QuidaxService,
} from '../../../services/quidax/quidax.service';
import { decimalString, parseDecimal } from '../../../utils/decimal.util';
import { namesMatch } from '../../../utils/name-match.util';
import {
  maskAccountNumber,
  saleNameMismatch,
  syncQuidaxSale,
} from '../lib/crypto-sale';
import { merchantReference } from '../lib/merchant-reference';
import { syncQuidaxBuy } from '../lib/quidax-buy';
import type {
  BuyApplyResult,
  BuyOrderInput,
  ChargeAnswer,
  IndicativeQuote,
  MobileMoneyCharger,
  OrderQuote,
  OtpAnswer,
  PlacedBuy,
  PlacedSell,
  PlaceSellInput,
  SaleApplyResult,
  SellQuoteInput,
  SyncResult,
  TradeProvider,
} from './trade-provider';

/** How long a stored buy quote may be used. */
const QUOTE_LIFETIME_MS = 10 * 60 * 1000;

/**
 * Quidax Ramp behind TradeProvider (YC1). The code is what CryptoService held before, in the same order; QuidaxService is
 * still the HTTP client, and the status mapping and state machines are still quidax-buy.ts and crypto-sale.ts.
 *
 * Quidax's steps do not line up with "quote, place, confirm", so they stay inside:
 * - A buy quote IS an unpaid Quidax order, stored as a QuidaxRampQuote. placeBuy claims that order, or places one, and
 *   confirms it; confirming only fetches the account to pay into.
 * - A buy paid by mobile money (Ghana) is the same order, never confirmed: confirming opens a bank account, which Quidax
 *   refuses for GHS. `mobileMoney` charges the customer once the trade is saved.
 * - A sale's deposit address exists only after its order is placed, the payout account attached and the order confirmed.
 *   The caller checks the price floor and the network fee after that; an order refused then is unfunded and lapses.
 */
@Injectable()
export class QuidaxProvider implements TradeProvider {
  readonly id = TradeProviderId.QUIDAX;
  readonly name = 'Quidax';
  readonly mobileMoney: MobileMoneyCharger = {
    charge: (input) => this.chargeMobileMoney(input),
    submitOtp: (input) => this.submitMobileMoneyOtp(input),
  };
  private readonly logger = new Logger(QuidaxProvider.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly quidax: QuidaxService,
    private readonly notifications: NotificationService,
  ) {}

  resolveNetwork(chain: string): QuidaxNetwork {
    return this.quidax.resolveNetwork(chain);
  }

  /** Places a Quidax order, or answers the customer's unused one for the same request from the last 10 minutes. */
  async quoteBuy(input: BuyOrderInput): Promise<OrderQuote> {
    const { userId } = input.customer;
    assertPaidBy(input.currency, TradeDirection.BUY, input.paymentMethod);
    await this.assertWithinQuidaxLimits(input);
    await this.prisma.quidaxRampQuote.deleteMany({
      where: { userId, createdAt: { lt: quoteCutoff() } },
    });
    const quote =
      (await this.findRecentQuote(input)) ??
      (await this.storeQuote(
        input,
        await this.initiateBuy(
          input,
          merchantReference(userId, 'buy', `quote:${randomUUID()}`),
        ),
      ));
    return {
      kind: 'order',
      fiatAmount: quote.fromAmount,
      cryptoAmount: quote.toAmount,
      orderReference: quote.merchantReference,
      providerReference: quote.providerReference,
    };
  }

  /** B109: Quidax's non-binding price (GET purchase_quotes/sell). */
  async quoteSell(input: SellQuoteInput): Promise<IndicativeQuote> {
    const { token, network, currency, cryptoAmount } = input;
    const quoted = await this.quidax.getSellQuote({
      amount: decimalString(cryptoAmount),
      token,
      currency,
      network,
    });
    const fiatAmount = parseDecimal(quoted.fiatAmount);
    if (!fiatAmount?.greaterThan(0)) {
      throw new BadGatewayException('Quidax returned an unreadable sell quote');
    }
    return { kind: 'indicative', fiatAmount, cryptoAmount };
  }

  assertReady(): Promise<void> {
    return this.quidax.assertConfigured();
  }

  async placeBuy(
    input: BuyOrderInput & { orderReference: string },
  ): Promise<PlacedBuy> {
    const { currency } = input;
    assertPaidBy(currency, TradeDirection.BUY, input.paymentMethod);
    await this.assertWithinQuidaxLimits(input);
    const quote = await this.claimQuote(await this.findRecentQuote(input));
    let response: QuidaxRampResponse;
    if (quote) {
      response = toRampResponse(quote);
    } else {
      response = await this.initiateBuy(input, input.orderReference);
      await this.storeQuote(input, response, { used: true });
    }
    const transaction = response.data;
    if (input.paymentMethod === PaymentMethodType.MOBILE_MONEY)
      return this.placedMobileMoneyBuy(
        input,
        response,
        quote?.merchantReference ?? input.orderReference,
      );
    const confirmation = (
      await this.quidax.confirmBuy(transaction.merchant_reference)
    ).data;

    const fiatAmount =
      parseDecimal(confirmation.amount) ??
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

    const transactionJson = toTransactionJson(transaction);
    const confirmationJson = toOnRampConfirmationJson(confirmation);
    return {
      reference: transaction.reference,
      orderReference: transaction.merchant_reference,
      providerTransactionId: transaction.public_id,
      fiatAmount,
      cryptoAmount: new Prisma.Decimal(transaction.to_amount),
      cryptoCurrency: transaction.to_currency.toUpperCase(),
      providerFee:
        parseDecimal(confirmation.processor_fee) ?? new Prisma.Decimal(0),
      payment: {
        kind: PaymentMethodType.BANK_TRANSFER,
        accountName: confirmation.account_name,
        accountNumber: confirmation.account_number,
        bankName: confirmation.bank_name,
        amountExpected: confirmation.amount_expected,
        reference: confirmation.reference,
      },
      records: {
        settlementInfo: transactionJson,
        fiatResponse: confirmationJson,
        tradeResponse: {
          initiate: {
            status: response.status,
            message: response.message,
            data: transactionJson,
          },
          confirm: confirmationJson,
        },
      },
    };
  }

  /**
   * The placed order as a mobile money buy. Checked field by field against what was asked, as a sale is: the customer is
   * charged next, for this order.
   */
  private placedMobileMoneyBuy(
    input: BuyOrderInput,
    response: QuidaxRampResponse,
    orderReference: string,
  ): PlacedBuy {
    const transaction = response.data;
    const refuse = (why: string): never => {
      this.logger.error(
        `Buy ${String(transaction.merchant_reference)}: ${why}; order not kept, nothing charged`,
      );
      throw new BadGatewayException(
        'Unable to place this order right now. Please try again later.',
      );
    };
    if (transaction.merchant_reference !== orderReference)
      return refuse('Quidax answered for another merchant reference');
    const fiatAmount = parseDecimal(transaction.from_amount);
    const cryptoAmount = parseDecimal(transaction.to_amount);
    if (
      String(transaction.from_currency).toUpperCase() !== input.currency ||
      !fiatAmount?.equals(input.fiatAmount)
    )
      return refuse('Quidax priced another amount or currency');
    if (
      String(transaction.to_currency).toUpperCase() !==
        input.token.toUpperCase() ||
      !cryptoAmount?.greaterThan(0)
    )
      return refuse('Quidax sells another coin, or none');
    const transactionJson = toTransactionJson(transaction);
    return {
      reference: transaction.reference,
      orderReference: transaction.merchant_reference,
      providerTransactionId: transaction.public_id,
      fiatAmount,
      cryptoAmount,
      cryptoCurrency: transaction.to_currency.toUpperCase(),
      providerFee: new Prisma.Decimal(0),
      payment: { kind: PaymentMethodType.MOBILE_MONEY },
      records: {
        settlementInfo: transactionJson,
        fiatResponse: {},
        tradeResponse: { initiate: transactionJson },
      },
    };
  }

  private async chargeMobileMoney(
    input: Parameters<MobileMoneyCharger['charge']>[0],
  ): Promise<ChargeAnswer> {
    let charged: Awaited<ReturnType<QuidaxService['chargeMobileMoney']>>;
    try {
      charged = await this.quidax.chargeMobileMoney({
        merchantReference: input.orderReference,
        phoneNumber: input.phoneNumber,
        operator: input.operator,
      });
    } catch (error) {
      if (error instanceof QuidaxRequestError)
        return readChargeFailure(error.failure);
      // Our own key is missing: thrown before anything is sent.
      if (error instanceof ServiceUnavailableException)
        return { kind: 'refused', reason: 'UNAVAILABLE' };
      throw error;
    }
    if (!charged) return { kind: 'unclear', reason: 'unreadable-answer' };
    const figures = {
      amount: parseDecimal(charged.amount),
      fee: parseDecimal(charged.fee),
    };
    switch (charged.nextStep) {
      case 'PIN':
        return { kind: 'awaiting-approval', ...figures };
      case 'OTP':
        return { kind: 'needs-otp', ...figures };
      default:
        return { kind: 'unclear', reason: 'undocumented-next-step' };
    }
  }

  private async submitMobileMoneyOtp(input: {
    orderReference: string;
    otp: string;
  }): Promise<OtpAnswer> {
    try {
      return (await this.quidax.verifyMobileMoneyOtp(
        input.orderReference,
        input.otp,
      ))
        ? { kind: 'accepted' }
        : { kind: 'unclear', reason: 'unreadable-answer' };
    } catch (error) {
      if (error instanceof QuidaxRequestError)
        return readOtpFailure(error.failure);
      if (error instanceof ServiceUnavailableException)
        return { kind: 'not-sent' };
      throw error;
    }
  }

  /**
   * Quidax's own limits, for a currency they bound (quidax-currencies.ts): a 400 that names the range, before an order is
   * placed. When Quidax does not say, the order goes ahead and Quidax refuses it itself if it must.
   */
  private async assertWithinQuidaxLimits(input: BuyOrderInput): Promise<void> {
    const { currency, fiatAmount } = input;
    if (requireQuidaxCurrency(currency).buyLimits !== 'route-and-quidax')
      return;
    let limits: Awaited<ReturnType<QuidaxService['getBuyLimits']>>;
    try {
      limits = await this.quidax.getBuyLimits(currency);
    } catch (error) {
      if (!(error instanceof QuidaxRequestError)) throw error;
      limits = null;
    }
    const min = parseDecimal(limits?.min);
    const max = parseDecimal(limits?.max);
    if (!min || !max) {
      this.logger.warn(`Quidax gave no ${currency} buy limits; not checked`);
      return;
    }
    if (fiatAmount.lessThan(min) || fiatAmount.greaterThan(max)) {
      throw new BadRequestException(
        `Amount must be between ${decimalString(min, 2)} ${currency} and ${decimalString(max, 2)} ${currency}.`,
      );
    }
  }

  /**
   * Places the Quidax off-ramp order and gets its deposit address, checking every answer against what was asked. Any
   * answer that is not ours is a 502 and nothing is sent: an unconfirmed or unpaid Quidax order lapses on its own.
   */
  async placeSell(input: PlaceSellInput): Promise<PlacedSell> {
    const { orderReference, cryptoAmount, token, currency, chain } = input;
    const { payoutAccount, customer } = input;
    const network = this.quidax.resolveNetwork(chain);
    const refuse = (why: string): never => {
      this.logger.error(`Sale ${orderReference}: ${why}; nothing sent`);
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

    const method = payoutAccount.methodType;
    assertPaidBy(currency, TradeDirection.SELL, method);
    const bankCode = await this.quidax.resolveBankCode(
      payoutAccount.bankName,
      payoutAccount.bankCode,
      { currency, method },
    );
    // Mobile money numbers are stored as 233..., and Quidax's sample is the local form.
    const { country } = requireQuidaxCurrency(currency);
    const accountNumber =
      method === PaymentMethodType.MOBILE_MONEY
        ? (localMobileMoneyNumber(country, payoutAccount.accountNumber) ??
          refuse('the payout number is not one of this country'))
        : payoutAccount.accountNumber;
    const initiated = (
      await this.quidax.initiateSell({
        amount: decimalString(cryptoAmount),
        currency,
        token,
        network: chain,
        merchantReference: orderReference,
        customer: quidaxCustomer(customer.email, customer.name),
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
    if (transaction.merchant_reference !== orderReference)
      refuse('Quidax answered for another merchant reference');
    if (transaction.from_currency.toLowerCase() !== token.toLowerCase())
      refuse(`Quidax priced ${transaction.from_currency}, not ${token}`);
    if (transaction.to_currency.toLowerCase() !== currency.toLowerCase())
      refuse(`Quidax pays ${transaction.to_currency}, not ${currency}`);
    if (!parseDecimal(transaction.from_amount)?.equals(cryptoAmount))
      refuse(
        `Quidax expects ${transaction.from_amount}, not ${decimalString(cryptoAmount)}`,
      );
    const payout = parseDecimal(transaction.to_amount);
    const fiatAmount =
      payout?.greaterThan(0) && payout.decimalPlaces() <= 8
        ? payout
        : refuse('Quidax returned no usable payout amount');

    const attachedAnswer = (
      await this.quidax.addOffRampBankAccount(
        orderReference,
        bankCode,
        accountNumber,
        currency,
        method,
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
    if (
      attached.metadata.account_number !== accountNumber &&
      // The same number written 233... is still the same account.
      (method !== PaymentMethodType.MOBILE_MONEY ||
        localMobileMoneyNumber(country, attached.metadata.account_number) !==
          accountNumber)
    )
      refuse('Quidax attached another account number');
    // Quidax's own resolution of the account's name, checked against the KYC name again: the stored name was resolved
    // by another provider when the account was added.
    if (!namesMatch(customer.name, attached.metadata.account_name)) {
      this.logger.warn(
        `Sale ${orderReference}: Quidax's resolved account name does not match the verified name; refused, nothing sent`,
      );
      throw new BadRequestException(saleNameMismatch(method));
    }

    const confirmed = (await this.quidax.confirmSell(orderReference)).data;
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

    const transactionJson = toTransactionJson(transaction);
    const bankInfo: Prisma.InputJsonObject = {
      public_id: attached.public_id,
      metadata: {
        account_number: maskAccountNumber(attached.metadata.account_number),
        bank_code: attached.metadata.bank_code,
        account_name: attached.metadata.account_name,
      },
      status: attached.status,
      bank_name: payoutAccount.bankName,
    };
    const confirmation: Prisma.InputJsonObject = {
      id: deposit.id,
      address: deposit.address,
      tag: deposit.tag,
      network: deposit.network,
      currency: deposit.currency,
      status: deposit.status,
    };
    return {
      reference: transaction.reference,
      orderReference: transaction.merchant_reference,
      providerTransactionId: transaction.public_id,
      fiatAmount,
      depositAddress: deposit.address,
      records: {
        bankInfo,
        settlementInfo: {
          ...transactionJson,
          address: deposit.address,
          network: deposit.network,
          tag: deposit.tag,
          currency: deposit.currency,
          addressStatus: deposit.status,
        },
        cryptoResponse: confirmation,
        tradeResponse: {
          initiate: transactionJson,
          bankAccount: bankInfo,
          confirm: confirmation,
        },
      },
    };
  }

  syncBuy(
    trade: CryptoTradeTransaction,
    now = new Date(),
  ): Promise<SyncResult<BuyApplyResult>> {
    return syncQuidaxBuy(this.syncDeps(), trade, now);
  }

  syncSale(
    trade: CryptoTradeTransaction,
    now = new Date(),
  ): Promise<SyncResult<SaleApplyResult>> {
    return syncQuidaxSale(this.syncDeps(), trade, now);
  }

  private syncDeps() {
    return {
      prisma: this.prisma,
      notifications: this.notifications,
      logger: this.logger,
      quidax: this.quidax,
    };
  }

  /** The order is placed on the wallet's own chain (destination.slug), as the sale's is (B143). */
  private initiateBuy(
    input: BuyOrderInput,
    reference: string,
  ): Promise<QuidaxRampResponse> {
    const { customer, destination } = input;
    return this.quidax.initiateBuy({
      amount: decimalString(input.fiatAmount),
      currency: input.currency,
      token: input.token,
      network: destination.slug,
      walletAddress: destination.address,
      merchantReference: reference,
      customer: quidaxCustomer(customer.email, customer.name),
    });
  }

  /** The newest unused quote for exactly this request, still inside its lifetime. */
  private findRecentQuote(
    input: BuyOrderInput,
  ): Promise<QuidaxRampQuote | null> {
    return this.prisma.quidaxRampQuote.findFirst({
      where: {
        ...quoteKey(input),
        usedAt: null,
        createdAt: { gte: quoteCutoff() },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** `used`: saved already claimed by the order being placed, so no other request can reuse it. */
  private storeQuote(
    input: BuyOrderInput,
    response: QuidaxRampResponse,
    { used = false } = {},
  ): Promise<QuidaxRampQuote> {
    const transaction = response.data;
    return this.prisma.quidaxRampQuote.create({
      data: {
        ...quoteKey(input),
        merchantReference: transaction.merchant_reference,
        providerTransactionId: transaction.public_id,
        providerReference: transaction.reference,
        fromCurrency: transaction.from_currency,
        toCurrency: transaction.to_currency,
        fromAmount: transaction.from_amount,
        toAmount: transaction.to_amount,
        status: transaction.status,
        blockchainFee: parseDecimal(transaction.blockchain_fee),
        usedAt: used ? new Date() : null,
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
}

/** A customer's wallet currency and their country's way of paying can disagree: refused before Quidax is asked. O(1). */
function assertPaidBy(
  currency: string,
  direction: TradeDirection,
  method: PaymentMethodType,
): void {
  if (
    !quidaxMethods(requireQuidaxCurrency(currency), direction).includes(method)
  ) {
    throw new BadRequestException(
      `This way of paying is not available in ${currency.toUpperCase()}`,
    );
  }
}

function quoteCutoff(): Date {
  return new Date(Date.now() - QUOTE_LIFETIME_MS);
}

/** What makes two buy requests the same quote. */
function quoteKey(input: BuyOrderInput) {
  return {
    userId: input.customer.userId,
    action: TransactionType.BUY_CRYPTO,
    token: input.token,
    network: input.network,
    currency: input.currency,
    amount: decimalString(input.fiatAmount),
    walletAddress: input.destination.address,
  };
}

/** A stored quote as the answer Quidax gave when it was placed. */
function toRampResponse(quote: QuidaxRampQuote): QuidaxRampResponse {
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

function toTransactionJson(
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

function toOnRampConfirmationJson(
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
