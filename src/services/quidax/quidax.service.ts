import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  type MobileMoneyOperator,
  PaymentMethodType,
  TradeDirection,
} from '@prisma/client';
import type { VerifiedName } from '../../utils/name-match.util';
import { redactForLog } from '../../utils/text.util';
import { ApiKeyService } from '../api-key/api-key.service';
import { knownChain, type ChainSlug } from '../../modules/crypto/lib/chains';
import { HttpClient } from '../http-client';
import {
  type QuidaxCurrency,
  requireQuidaxCurrency,
  requireQuidaxPair,
} from './quidax-currencies';
import {
  findOperator,
  isMobileMoneyOperator,
  QUIDAX_OPERATOR,
  type QuidaxFailure,
} from './quidax-mobile-money';
import {
  QuidaxBankListResponse,
  QuidaxBuyLimits,
  QuidaxCustomer,
  QuidaxMobileMoneyCharge,
  QuidaxNetwork,
  QuidaxOffRampConfirmation,
  QuidaxOffRampLookup,
  QuidaxOffRampRecord,
  QuidaxOnRampConfirmation,
  QuidaxOnRampLookup,
  QuidaxOnRampRecord,
  QuidaxPayoutAccount,
  QuidaxResourceResponse,
  QuidaxRampResponse,
  QuidaxSellQuote,
} from './quidax.interfaces';

const QUIDAX_BASE_URL = 'https://ramp-be.quidax.io';

/** Quidax's network for each of our chains. */
const QUIDAX_NETWORKS: Record<ChainSlug, QuidaxNetwork> = {
  ethereum: QuidaxNetwork.ERC20,
  bsc: QuidaxNetwork.BEP20,
  tron: QuidaxNetwork.TRC20,
  polygon: QuidaxNetwork.POLYGON,
  solana: QuidaxNetwork.SOLANA,
  bitcoin: QuidaxNetwork.BITCOIN,
  base: QuidaxNetwork.BASE,
  avalanche: QuidaxNetwork.AVALANCHE,
  ton: QuidaxNetwork.TON,
  celo: QuidaxNetwork.CELO,
};

interface QuidaxConfig {
  privateKey: string;
}

/**
 * The webhook re-fetches the order before it answers, and Quidax gives a webhook 10 seconds (docs.quidax.io, ramp
 * webhooks). Bounded below that, so a slow lookup ends as "unclear" (503, Quidax retries) rather than a timed-out delivery.
 */
const ON_RAMP_LOOKUP_TIMEOUT_MS = 7_000;

/**
 * B130: what the client is told when Quidax refuses or answers badly. Quidax's own wording never reaches the client (it
 * is the provider's text, and anything it echoes); it is kept only in a redactForLog log line.
 */
export const QUIDAX_CLIENT_ERROR_MESSAGE =
  'Our trading partner could not process this request. Please try again shortly.';

/**
 * A Quidax call that failed. `providerStatus` is Quidax's HTTP status when it answered (undefined for a network error or
 * a timeout), so a caller can tell a definite refusal from an unclear outcome. `providerMessage` is Quidax's own text,
 * for matching a documented refusal (addOffRampBankAccount) only: never sent to the client, and logged only through
 * redactForLog. `providerFields` are the keys of a message that is an object (a validation refusal), never its values.
 * Still a 502 to the client by default, with the generic QUIDAX_CLIENT_ERROR_MESSAGE (B130).
 */
export class QuidaxRequestError extends BadGatewayException {
  constructor(
    readonly providerMessage: string,
    readonly providerStatus: number | undefined,
    readonly providerFields: readonly string[] = [],
  ) {
    super(QUIDAX_CLIENT_ERROR_MESSAGE);
  }

  get failure(): QuidaxFailure {
    return {
      status: this.providerStatus,
      message: this.providerMessage,
      fields: this.providerFields,
    };
  }
}

/**
 * B26: Quidax refused to attach the payout account because its resolved name is not the customer's name
 * (POST .../bank_account answers 400 "Name does not match"). The customer's to fix, so a 400 with a clear message.
 */
export class QuidaxNameMismatchException extends BadRequestException {
  constructor(method: PaymentMethodType = PaymentMethodType.BANK_TRANSFER) {
    super(
      `The name on this ${method === PaymentMethodType.MOBILE_MONEY ? 'mobile money' : 'bank'} account does not match your verified name. Choose an account in your own name.`,
    );
  }
}

/**
 * The customer Quidax takes with an order (B127, D-013). Quidax compares these names before it approves a buy's deposit
 * (docs.quidax.io, initiate on-ramp: "the name the system will use for comparison") and against a sale's payout account,
 * so they are always the verified (KYC) first and last name (requireVerifiedIdentity, D-019), never the typed name.
 * Middle names are not sent: the customer object has only first_name and last_name.
 */
export function quidaxCustomer(
  email: string,
  name: VerifiedName,
): QuidaxCustomer {
  return { email, first_name: name.first, last_name: name.last };
}

@Injectable()
export class QuidaxService {
  private readonly logger = new Logger(QuidaxService.name);
  private readonly client = new HttpClient({ baseURL: QUIDAX_BASE_URL });

  constructor(private readonly apiKeyService: ApiKeyService) {}

  /** 503 when no key is configured, as every request would be. Sends nothing. */
  async assertConfigured(): Promise<void> {
    await this.getConfig();
  }

  resolveNetwork(blockchain: string): QuidaxNetwork {
    const chain = knownChain(blockchain);
    if (!chain) {
      throw new BadRequestException(
        `The ${blockchain} network is not supported by Quidax`,
      );
    }
    return QUIDAX_NETWORKS[chain];
  }

  /** `amount` is the exact fiat amount as a plain decimal string, never a float (B168). */
  async initiateBuy(input: {
    amount: string;
    currency: string;
    token: string;
    network: string;
    walletAddress: string;
    merchantReference: string;
    /** quidaxCustomer: the buyer's verified name (B127, D-019). */
    customer: QuidaxCustomer;
  }): Promise<QuidaxRampResponse> {
    const network = this.resolveNetwork(input.network);
    requireQuidaxPair({ ...input, network, direction: TradeDirection.BUY });
    return this.initiate(
      '/api/v1/merchants/custodial/on_ramp_transactions/initiate',
      {
        from_currency: input.currency.toLowerCase(),
        to_currency: input.token.toLowerCase(),
        from_amount: input.amount,
        merchant_reference: input.merchantReference,
        customer: input.customer,
        wallet_address: {
          address: input.walletAddress,
          network,
        },
      },
    );
  }

  /**
   * Places an off-ramp (sell) order. `amount` is the exact crypto amount as a plain decimal string (never a float): Quidax
   * expects exactly this amount at the deposit address. `customer` is whom Quidax compares the payout account's name
   * against: a sale passes the customer's verified (KYC) name, never one the client typed.
   */
  async initiateSell(input: {
    amount: string;
    token: string;
    currency: string;
    network: string;
    merchantReference: string;
    customer: QuidaxCustomer;
  }): Promise<QuidaxRampResponse> {
    const network = this.resolveNetwork(input.network);
    requireQuidaxPair({ ...input, network, direction: TradeDirection.SELL });
    return this.initiate(
      '/api/v1/merchants/custodial/off_ramp_transactions/initiate',
      {
        from_currency: input.token.toLowerCase(),
        to_currency: input.currency.toLowerCase(),
        from_amount: input.amount,
        network,
        customer: input.customer,
        merchant_reference: input.merchantReference,
      },
    );
  }

  /**
   * B26.1 / B109: Quidax's price for selling `amount` of `token`, WITHOUT placing an order: GET
   * /api/v1/merchants/purchase_quotes/sell?token&currency&token_amount&token_network (docs.quidax.io/reference/
   * purchase-quotes-sell). Answers `{ fee, to_amount }`; to_amount is the payout estimate in `currency`. Indicative only:
   * Quidax states no validity period, and the order placed later is priced again (sellCrypto compares it with the
   * customer's minFiatAmount). A 502 when the answer is not a plain positive amount. O(1) beyond the one call.
   */
  async getSellQuote(input: {
    amount: string;
    token: string;
    currency: string;
    network: string;
  }): Promise<QuidaxSellQuote> {
    const network = this.resolveNetwork(input.network);
    requireQuidaxPair({ ...input, network, direction: TradeDirection.SELL });
    const query = new URLSearchParams({
      token: input.token.toLowerCase(),
      currency: input.currency.toLowerCase(),
      token_amount: input.amount,
      token_network: network,
    });
    const response = await this.request<unknown>(
      'GET',
      `/api/v1/merchants/purchase_quotes/sell?${query.toString()}`,
    );
    const data =
      isRecord(response) && response.status === 'ok' && isRecord(response.data)
        ? response.data
        : null;
    const fiatAmount = data ? amount(data.to_amount) : null;
    if (!data || fiatAmount === null || !/[1-9]/.test(fiatAmount)) {
      this.logger.error('Quidax sell quote unreadable');
      throw new BadGatewayException('Quidax returned an unreadable sell quote');
    }
    return { fiatAmount, fee: amount(data.fee) };
  }

  async confirmBuy(
    merchantReference: string,
  ): Promise<QuidaxResourceResponse<QuidaxOnRampConfirmation>> {
    const response = await this.request<
      QuidaxResourceResponse<QuidaxOnRampConfirmation>
    >(
      'POST',
      `/api/v1/merchants/custodial/on_ramp_transactions/${encodeURIComponent(merchantReference)}/confirm`,
    );
    this.assertSuccess(response);
    if (
      !response.data.account_name ||
      !response.data.account_number ||
      !response.data.bank_name ||
      !response.data.amount_expected
    ) {
      throw new BadGatewayException(
        'Quidax returned incomplete buy payment instructions',
      );
    }
    return response;
  }

  /**
   * Asks the operator to charge the customer's mobile money account for an order. THIS CAN TAKE MONEY, and Quidax documents
   * no protection against a second call while the first is still open: call it only behind a claim (MobileMoneyBuys). A
   * QuidaxRequestError may mean anything (readChargeFailure). `phoneNumber`: E.164 digits.
   */
  async chargeMobileMoney(input: {
    merchantReference: string;
    phoneNumber: string;
    operator: MobileMoneyOperator;
  }): Promise<QuidaxMobileMoneyCharge | null> {
    const response = await this.request<unknown>(
      'POST',
      '/api/v1/merchants/custodial/on_ramp_transactions/initiate_mobile_money',
      {
        merchant_reference: input.merchantReference,
        phone_number: input.phoneNumber,
        network_provider: QUIDAX_OPERATOR[input.operator],
      },
    );
    const data =
      isRecord(response) && response.status === 'ok' && isRecord(response.data)
        ? response.data
        : null;
    const nextStep = data && text(data.next_step);
    if (!data || !nextStep) return null;
    return {
      nextStep: nextStep.toUpperCase(),
      amount: amount(data.amount),
      fee: amount(data.fee),
      currency: text(data.currency)?.toLowerCase() ?? null,
    };
  }

  /**
   * Sends the customer's one-time code. Both names are sent: the guide documents `otp`, the errors page says only `token`
   * is read. The code exists in this request alone: never stored, and a failure is logged by status only. True when Quidax
   * took it, which does not mean the payment is done.
   */
  async verifyMobileMoneyOtp(
    merchantReference: string,
    otp: string,
  ): Promise<boolean> {
    const response = await this.request<unknown>(
      'POST',
      '/api/v1/merchants/custodial/on_ramp_transactions/verify_mobile_money_otp',
      { merchant_reference: merchantReference, token: otp, otp },
      { secretBody: true },
    );
    return isRecord(response) && response.status === 'ok';
  }

  /** What one customer may buy for, as Quidax says now; null when it does not say. Throws QuidaxRequestError. */
  async getBuyLimits(currency: string): Promise<QuidaxBuyLimits | null> {
    const { code } = requireQuidaxCurrency(currency);
    const response = await this.request<unknown>(
      'GET',
      `/api/v1/merchants/purchase_limits/buy?currency_symbol=${code}`,
    );
    const data =
      isRecord(response) && response.status === 'ok' && isRecord(response.data)
        ? response.data
        : null;
    if (!data || text(data.code)?.toLowerCase() !== code) return null;
    const min = amount(data.min_value);
    const max = amount(data.max_value);
    return min !== null && max !== null ? { min, max } : null;
  }

  /**
   * Re-fetches a buy order by our merchant reference (B70). The documented requery path is
   * GET /api/v1/merchants/on_ramp_transaction/{merchant_reference} (singular, no `custodial` segment, unlike initiate and
   * confirm): docs.quidax.io/reference/fetch-on-ramp-transaction and the NGN on-ramp guide both give it.
   *
   * Never throws: a 404 with Quidax's own `not_found` body is "not-found"; any other failure, or an answer missing a field
   * we act on, is "unclear" and is looked at again later. O(1) beyond the one call.
   */
  getOnRampTransaction(merchantReference: string): Promise<QuidaxOnRampLookup> {
    return this.fetchRampOrder(
      `/api/v1/merchants/on_ramp_transaction/${encodeURIComponent(merchantReference)}`,
      merchantReference,
      parseOnRampRecord,
    );
  }

  /**
   * B26: re-fetches a sell order by our merchant reference. The documented requery path is
   * GET /api/v1/merchants/off_ramp_transaction/{merchant_reference} (singular, no `custodial` segment, like the on-ramp
   * one): docs.quidax.io/reference/fetch-off-ramp-transaction and the NGN sell guide. Same contract as the buy lookup.
   */
  getOffRampTransaction(
    merchantReference: string,
  ): Promise<QuidaxOffRampLookup> {
    return this.fetchRampOrder(
      `/api/v1/merchants/off_ramp_transaction/${encodeURIComponent(merchantReference)}`,
      merchantReference,
      parseOffRampRecord,
    );
  }

  /** One Ramp order by merchant reference, parsed by `parse`. Never throws. O(1) beyond the one call. */
  private async fetchRampOrder<R extends { merchantReference: string }>(
    path: string,
    merchantReference: string,
    parse: (value: unknown) => R | null,
  ): Promise<
    | { kind: 'found'; record: R }
    | { kind: 'not-found' }
    | { kind: 'unclear'; reason: string }
  > {
    let config: QuidaxConfig;
    try {
      config = await this.getConfig();
    } catch {
      return { kind: 'unclear', reason: 'quidax-key-not-configured' };
    }
    let payload: unknown;
    try {
      payload = await this.client.get<unknown>(path, {
        headers: this.headers(config),
        timeout: ON_RAMP_LOOKUP_TIMEOUT_MS,
      });
    } catch (error: unknown) {
      // HttpClient rejects with { status, message }, where message is the response body.
      const status = isRecord(error) ? error.status : undefined;
      const message = isRecord(error) ? error.message : undefined;
      if (
        status === 404 &&
        isRecord(message) &&
        message.status === 'not_found'
      ) {
        return { kind: 'not-found' };
      }
      return {
        kind: 'unclear',
        reason: `lookup-failed-${typeof status === 'number' ? status : 'network'}`,
      };
    }
    const record =
      isRecord(payload) && payload.status === 'ok' ? parse(payload.data) : null;
    if (!record) return { kind: 'unclear', reason: 'unreadable-order' };
    if (record.merchantReference !== merchantReference) {
      // The path names the order; any other answer is not this order's.
      return { kind: 'unclear', reason: 'a-different-order-came-back' };
    }
    return { kind: 'found', record };
  }

  async getBanks(
    country: QuidaxCurrency['country'] = 'NG',
  ): Promise<QuidaxBankListResponse> {
    const response = await this.request<QuidaxBankListResponse>(
      'GET',
      `/api/v1/merchants/custodial/banks?country=${country}`,
    );
    this.assertSuccess(response);
    if (!Array.isArray(response.data)) {
      throw new BadGatewayException(
        'Quidax returned an invalid supported bank list',
      );
    }
    return response;
  }

  /**
   * Quidax's code for the institution a payout goes to. Ghana's list mixes operators and banks, so each is looked for only
   * among its own kind, and by name only: our stored code there is another provider's and could be someone else's here.
   */
  async resolveBankCode(
    bankName: string,
    existingBankCode?: string | null,
    {
      currency = 'ngn',
      method = PaymentMethodType.BANK_TRANSFER,
    }: { currency?: string; method?: PaymentMethodType } = {},
  ): Promise<string> {
    const { country } = requireQuidaxCurrency(currency);
    const listed = (await this.getBanks(country)).data;
    if (method === PaymentMethodType.MOBILE_MONEY) {
      const operator = findOperator(listed, bankName);
      if (!operator) {
        throw new BadRequestException(
          `Payouts to ${bankName} mobile money are not available. Choose another account.`,
        );
      }
      return operator.code;
    }
    const mixed = country === 'GH';
    const banks = mixed
      ? listed.filter(({ name }) => !isMobileMoneyOperator(name))
      : listed;
    const normalizedName = this.normalizeBankName(bankName);
    const bank =
      banks.find(
        (candidate) =>
          this.normalizeBankName(candidate.name) === normalizedName,
      ) ??
      (mixed
        ? undefined
        : banks.find((candidate) => candidate.code === existingBankCode));

    if (!bank) {
      throw new BadRequestException(
        `Quidax does not support the payout bank "${bankName}"`,
      );
    }
    return bank.code;
  }

  /**
   * Attaches the payout bank account to a sell order. Quidax resolves the account's name and refuses (400 "Name does not
   * match") when it is not the customer's name given at initiate: that refusal is a QuidaxNameMismatchException.
   */
  async addOffRampBankAccount(
    merchantReference: string,
    bankCode: string,
    accountNumber: string,
    currency = 'ngn',
    method: PaymentMethodType = PaymentMethodType.BANK_TRANSFER,
  ): Promise<QuidaxResourceResponse<QuidaxPayoutAccount>> {
    let response: QuidaxResourceResponse<QuidaxPayoutAccount>;
    try {
      response = await this.request<
        QuidaxResourceResponse<QuidaxPayoutAccount>
      >(
        'POST',
        `/api/v1/merchants/custodial/off_ramp_transactions/${encodeURIComponent(merchantReference)}/bank_account`,
        {
          currency_code: currency.toLowerCase(),
          bank_code: bankCode,
          account_number: accountNumber,
        },
      );
    } catch (error) {
      if (
        error instanceof QuidaxRequestError &&
        error.providerStatus === 400 &&
        /name does not match/i.test(error.providerMessage)
      ) {
        throw new QuidaxNameMismatchException(method);
      }
      throw error;
    }
    this.assertSuccess(response);
    if (
      !response.data.metadata?.account_name ||
      !response.data.metadata?.account_number ||
      !response.data.metadata?.bank_code
    ) {
      throw new BadGatewayException(
        'Quidax returned incomplete payout account details',
      );
    }
    return response;
  }

  async confirmSell(
    merchantReference: string,
  ): Promise<QuidaxResourceResponse<QuidaxOffRampConfirmation>> {
    const response = await this.request<
      QuidaxResourceResponse<QuidaxOffRampConfirmation>
    >(
      'POST',
      `/api/v1/merchants/custodial/off_ramp_transactions/${encodeURIComponent(merchantReference)}/confirm`,
    );
    this.assertSuccess(response);
    if (
      !response.data.address ||
      !response.data.network ||
      !response.data.currency
    ) {
      throw new BadGatewayException(
        'Quidax returned an incomplete crypto deposit address',
      );
    }
    return response;
  }

  private async initiate(
    path: string,
    body: Record<string, unknown>,
  ): Promise<QuidaxRampResponse> {
    const response = await this.request<QuidaxRampResponse>('POST', path, body);
    this.assertSuccess(response);
    if (
      !response.data?.public_id ||
      !response.data?.reference ||
      !response.data?.merchant_reference ||
      !response.data?.from_amount ||
      !response.data?.to_amount
    ) {
      throw new BadGatewayException(
        'Quidax returned an invalid transaction response',
      );
    }
    return response;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    { secretBody = false } = {},
  ): Promise<T> {
    const config = await this.getConfig();
    try {
      const requestConfig = { headers: this.headers(config) };

      return method === 'GET'
        ? await this.client.get<T>(path, requestConfig)
        : await this.client.post<T>(
            path,
            body,
            secretBody ? { ...requestConfig, secretBody } : requestConfig,
          );
    } catch (error: unknown) {
      const message = this.getErrorMessage(error) || 'Quidax request failed';
      const status =
        isRecord(error) && typeof error.status === 'number'
          ? error.status
          : undefined;
      this.logger.error(
        `Quidax ${method} request failed (${status ?? 'no answer'}): ${secretBody ? 'not logged' : redactForLog(message)}`,
      );
      throw new QuidaxRequestError(message, status, messageFields(error));
    }
  }

  private headers(config: QuidaxConfig): Record<string, string> {
    return {
      accept: 'application/json',
      'content-type': 'application/json',
      'x-private-key': config.privateKey.trim(),
    };
  }

  private assertSuccess(response: {
    status: string;
    message: string;
    data: unknown;
  }): void {
    if (
      response?.status !== 'ok' ||
      response.data === null ||
      response.data === undefined
    ) {
      // B130: Quidax's text goes to the log, masked; the client gets the generic message.
      const message =
        response?.message || 'Quidax returned an invalid response';
      this.logger.error(`Quidax response invalid: ${redactForLog(message)}`);
      throw new BadGatewayException(QUIDAX_CLIENT_ERROR_MESSAGE);
    }
  }

  private normalizeBankName(name: string): string {
    return name
      .toLowerCase()
      .replace(/\b(bank|plc|limited|ltd)\b/g, '')
      .replace(/[^a-z0-9]/g, '');
  }

  private async getConfig(): Promise<QuidaxConfig> {
    const config = await this.apiKeyService.getQuidaxConfig();
    if (!config.privateKey.trim()) {
      // The detail is for us (logged); the client gets the generic message: our configuration is not its business.
      this.logger.error(
        'Quidax private key is not configured (Integrations, or QUIDAX_PRIVATE_KEY)',
      );
      throw new ServiceUnavailableException(QUIDAX_CLIENT_ERROR_MESSAGE);
    }
    return config;
  }

  private getErrorMessage(error: unknown): string | undefined {
    if (error instanceof Error) return error.message;
    if (!error || typeof error !== 'object' || !('message' in error))
      return undefined;

    const message = error.message;
    if (typeof message === 'string') return message;
    if (
      message &&
      typeof message === 'object' &&
      'message' in message &&
      typeof message.message === 'string'
    ) {
      return message.message;
    }
    return undefined;
  }
}

/** The keys of a Quidax message that is an object ({"phone_number":["is missing"]}), capped. */
function messageFields(error: unknown): string[] {
  const body = isRecord(error) ? error.message : undefined;
  const message = isRecord(body) ? body.message : undefined;
  return isRecord(message) ? Object.keys(message).slice(0, 10) : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Text Quidax sent, trimmed; null when absent or blank. */
function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** A plain decimal as Quidax writes amounts ("3000.0"); null for anything else (signs, exponents, hex). */
function amount(value: unknown): string | null {
  const raw = typeof value === 'number' ? String(value) : text(value);
  return raw !== null && /^\d{1,30}(?:\.\d{1,30})?$/.test(raw) ? raw : null;
}

/**
 * The fields of an on-ramp order we act on, checked; null when any required one is missing or malformed. Pure, O(1).
 * Statuses and currencies are lower-cased, so a change of case on Quidax's side cannot slip past the exhaustive mapping.
 */
export function parseOnRampRecord(value: unknown): QuidaxOnRampRecord | null {
  if (!isRecord(value)) return null;
  const publicId = text(value.public_id);
  const merchantReference = text(value.merchant_reference);
  const status = text(value.status)?.toLowerCase() ?? null;
  const mode = text(value.mode)?.toLowerCase() ?? null;
  const fromCurrency = text(value.from_currency)?.toLowerCase() ?? null;
  const toCurrency = text(value.to_currency)?.toLowerCase() ?? null;
  const fromAmount = amount(value.from_amount);
  const toAmount = amount(value.to_amount);
  if (
    !publicId ||
    !merchantReference ||
    !status ||
    !mode ||
    !fromCurrency ||
    !toCurrency ||
    !fromAmount ||
    !toAmount
  ) {
    return null;
  }
  const payout = isRecord(value.crypto_payout) ? value.crypto_payout : null;
  const deposit = isRecord(value.fiat_deposit) ? value.fiat_deposit : null;
  const mobile = isRecord(value.mobile_money_deposit)
    ? value.mobile_money_deposit
    : null;
  return {
    publicId,
    merchantReference,
    status,
    mode,
    fromCurrency,
    toCurrency,
    fromAmount,
    toAmount,
    errorMessage: text(value.error_message),
    cryptoPayout: payout && {
      status: text(payout.status)?.toLowerCase() ?? null,
      transactionHash: text(payout.transaction_hash),
      amount: amount(payout.amount),
    },
    fiatDeposit: deposit && {
      status: text(deposit.status)?.toLowerCase() ?? null,
      amount: amount(deposit.amount),
    },
    mobileMoneyDeposit: mobile && {
      publicId: text(mobile.public_id),
      status: text(mobile.status)?.toLowerCase() ?? null,
      amount: amount(mobile.amount),
      fee: amount(mobile.fee),
    },
  };
}

/**
 * B26: the fields of an off-ramp order we act on, checked; null when any required one is missing or malformed. Pure,
 * O(1). Statuses and currencies are lower-cased, as for buys. Field names from the fetch-off-ramp-transaction reference
 * and the sell webhook samples (crypto_deposit { status, amount, txid }, fiat_payout { status, amount, currency }).
 */
export function parseOffRampRecord(value: unknown): QuidaxOffRampRecord | null {
  if (!isRecord(value)) return null;
  const publicId = text(value.public_id);
  const merchantReference = text(value.merchant_reference);
  const status = text(value.status)?.toLowerCase() ?? null;
  const mode = text(value.mode)?.toLowerCase() ?? null;
  const fromCurrency = text(value.from_currency)?.toLowerCase() ?? null;
  const toCurrency = text(value.to_currency)?.toLowerCase() ?? null;
  const fromAmount = amount(value.from_amount);
  const toAmount = amount(value.to_amount);
  if (
    !publicId ||
    !merchantReference ||
    !status ||
    !mode ||
    !fromCurrency ||
    !toCurrency ||
    !fromAmount ||
    !toAmount
  ) {
    return null;
  }
  const deposit = isRecord(value.crypto_deposit) ? value.crypto_deposit : null;
  const payout = isRecord(value.fiat_payout) ? value.fiat_payout : null;
  return {
    publicId,
    merchantReference,
    status,
    mode,
    fromCurrency,
    toCurrency,
    fromAmount,
    toAmount,
    errorMessage: text(value.error_message),
    cryptoDeposit: deposit && {
      status: text(deposit.status)?.toLowerCase() ?? null,
      amount: amount(deposit.amount),
      txid: text(deposit.txid),
    },
    fiatPayout: payout && {
      status: text(payout.status)?.toLowerCase() ?? null,
      amount: amount(payout.amount),
      currency: text(payout.currency)?.toLowerCase() ?? null,
    },
  };
}
