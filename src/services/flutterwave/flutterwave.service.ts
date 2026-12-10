import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  isDefiniteRefusal,
  ProviderRejectedException,
} from '../../common/errors/provider-rejected.exception';
import { cleanJson, redactForLog } from '../../utils/text.util';
import { CountryPaymentConfigService } from '../country-payment/country-payment-config.service';
import {
  ApiKeyService,
  IFlutterWaveApiKeysConfig,
} from '../api-key/api-key.service';
import {
  FlutterWaveJson,
  FlutterWavePaymentMethodType,
  FlutterWaveVerifiedTransaction,
  FlutterWaveVerifiedTransfer,
  type FlutterWaveBank,
  type FlutterWaveMobileMoneyTransferRequest,
  type FlutterWaveMobileNetwork,
  type FlutterWavePayoutRequestInput,
  type FlutterWaveResolvedAccount,
  type FlutterWaveTransferLookup,
  type FlutterWaveTransferResult,
  type FlutterWaveVirtualAccount,
} from './flutterwave.types';
import {
  FLUTTERWAVE_MOBILE_MONEY_BANK_CODES,
  normalizeCountryCode,
} from './flutterwave.constants';
import { flutterWaveAccountFingerprint } from './flutterwave-account';
import { isOurTransferReference } from './flutterwave-reference';

const REQUEST_TIMEOUT_MS = 30_000;

/** A date range for list endpoints. Flutterwave takes whole days (YYYY-MM-DD). */
export type FlutterWaveDateWindow = { from: Date; to: Date };

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

@Injectable()
export class FlutterWaveService {
  private readonly logger = new Logger(FlutterWaveService.name);

  constructor(
    private readonly countryPayment: CountryPaymentConfigService,
    private readonly apiKeyService: ApiKeyService,
  ) {}

  async getResolvedConfig(): Promise<IFlutterWaveApiKeysConfig> {
    return this.apiKeyService.getFlutterWaveConfig();
  }

  /**
   * The environment and account the current keys point at (flutterwave-account.ts). Throws 503 when no key is set, as
   * every request would.
   */
  async accountFingerprint(): Promise<string> {
    const config = await this.getResolvedConfig();
    this.assertConfigured(config.secretKey);
    return flutterWaveAccountFingerprint(config);
  }

  async verifyTransaction(
    transactionId: number | string,
  ): Promise<FlutterWaveVerifiedTransaction> {
    const payload: unknown = await this.get(
      `/transactions/${encodeURIComponent(String(transactionId))}/verify`,
    );
    const payloadRecord = this.asUnknownRecord(payload);
    const data = this.asUnknownRecord(payloadRecord?.data);

    if (
      !data ||
      typeof data.id !== 'number' ||
      !Number.isSafeInteger(data.id) ||
      typeof data.tx_ref !== 'string' ||
      !data.tx_ref.trim() ||
      typeof data.flw_ref !== 'string' ||
      !data.flw_ref.trim() ||
      typeof data.amount !== 'number' ||
      !Number.isFinite(data.amount) ||
      data.amount <= 0 ||
      typeof data.currency !== 'string' ||
      !data.currency.trim() ||
      typeof data.status !== 'string' ||
      !data.status.trim()
    ) {
      throw new BadGatewayException(
        'FlutterWave returned incomplete transaction verification data',
      );
    }

    const customer = this.asUnknownRecord(data.customer);

    return {
      id: data.id,
      tx_ref: data.tx_ref,
      flw_ref: data.flw_ref.trim(),
      amount: data.amount,
      amount_settled: data.amount_settled ?? undefined,
      currency: data.currency.trim().toUpperCase(),
      status: data.status.trim().toLowerCase(),
      payment_type: this.pickString(data.payment_type),
      customerEmail: this.pickString(customer?.email)?.toLowerCase(),
      processor_response: this.pickString(data.processor_response),
      auth_model: this.pickString(data.auth_model),
      narration: this.pickString(data.narration),
      ip: this.pickString(data.ip),
      device_fingerprint: this.pickString(data.device_fingerprint),
      raw: data as Prisma.InputJsonObject,
    };
  }

  async getTransfer(
    transferId: number | string,
  ): Promise<FlutterWaveVerifiedTransfer> {
    const payload: unknown = await this.get(
      `/transfers/${encodeURIComponent(String(transferId))}`,
    );
    const transfer = this.parseTransfer(this.asUnknownRecord(payload)?.data);
    if (!transfer) {
      throw new BadGatewayException(
        'FlutterWave returned incomplete transfer verification data',
      );
    }
    return transfer;
  }

  /**
   * Looks a payout up by the reference we sent (GET /v3/transfers?reference=&from=&to=). Throws on any request error.
   *
   * The date window is always explicit, so a default window on Flutterwave's side (B25/B48: unverified) cannot hide an
   * old transfer. "none" only when Flutterwave answered with an empty list. If the list holds transfers but none with our
   * reference, the filter was evidently not applied and our transfer may sit on another page, so that is "unclear", never
   * "none". Sandbox references come back with a suffix (`<ours>_PMCKDU_1`), which still counts as ours.
   */
  async findTransferByReference(
    reference: string,
    window: FlutterWaveDateWindow,
  ): Promise<FlutterWaveTransferLookup> {
    const query = new URLSearchParams({
      reference,
      from: utcDay(window.from),
      to: utcDay(window.to),
    });
    const payload: unknown = await this.get(`/transfers?${query.toString()}`);
    const data = this.asUnknownRecord(payload)?.data;
    if (!Array.isArray(data)) {
      return { kind: 'unclear', reason: 'transfer list has no data array' };
    }
    if (data.length === 0) return { kind: 'none' };

    const ours = data.filter((item) => {
      const itemReference = this.asUnknownRecord(item)?.reference;
      return (
        typeof itemReference === 'string' &&
        isOurTransferReference(itemReference.trim(), reference)
      );
    });
    if (ours.length === 0) {
      return {
        kind: 'unclear',
        reason: `${data.length} transfer(s) listed, none with our reference`,
      };
    }
    if (ours.length > 1) {
      return {
        kind: 'unclear',
        reason: `${ours.length} transfers share our reference`,
      };
    }
    const transfer = this.parseTransfer(ours[0]);
    return transfer
      ? { kind: 'found', transfer }
      : { kind: 'unclear', reason: 'listed transfer is incomplete' };
  }

  /** A transfer record from the API with every field we act on checked; null when any is missing or malformed. */
  private parseTransfer(value: unknown): FlutterWaveVerifiedTransfer | null {
    const data = this.asUnknownRecord(value);
    if (
      !data ||
      typeof data.id !== 'number' ||
      !Number.isSafeInteger(data.id) ||
      typeof data.reference !== 'string' ||
      !data.reference.trim() ||
      typeof data.amount !== 'number' ||
      !Number.isFinite(data.amount) ||
      typeof data.currency !== 'string' ||
      !data.currency.trim() ||
      typeof data.status !== 'string' ||
      !data.status.trim()
    ) {
      return null;
    }

    return {
      id: data.id,
      reference: data.reference.trim(),
      amount: data.amount,
      currency: data.currency.trim().toUpperCase(),
      status: data.status.trim().toUpperCase(),
      complete_message: this.pickString(data.complete_message),
      narration: this.pickString(data.narration),
      requires_approval: Boolean(data.requires_approval),
      is_approved: Boolean(data.is_approved ?? true),
      raw: data as Prisma.InputJsonObject,
    };
  }

  supportsVirtualAccount(countryCode: string): boolean {
    return this.countryPayment.supportsVirtualAccount(countryCode);
  }

  supportsMobileMoney(countryCode: string): boolean {
    return this.countryPayment.supportsMobileMoney(countryCode);
  }

  /** True when FlutterWave exposes a mobile money payout rail for the country. */
  hasMobileMoneyRail(countryCode: string): boolean {
    return Boolean(
      FLUTTERWAVE_MOBILE_MONEY_BANK_CODES[normalizeCountryCode(countryCode)],
    );
  }

  getVirtualAccountCurrency(countryCode: string): string | undefined {
    return this.countryPayment.getCurrency(countryCode);
  }

  getMobileMoneyCurrency(countryCode: string): string | undefined {
    return this.countryPayment.getCurrency(countryCode);
  }

  async listMobileMoneyNetworks(
    country = 'GH',
  ): Promise<FlutterWaveMobileNetwork[]> {
    const payload = await this.get(
      `/mobile-networks?country=${country.toUpperCase()}`,
    );
    const data = payload.data;
    return data as FlutterWaveMobileNetwork[];
  }

  async listBanks(currencyCode = 'NG'): Promise<FlutterWaveBank[]> {
    const payload = await this.get(`/banks/${currencyCode.toUpperCase()}`);
    const data = payload.data;

    if (!Array.isArray(data)) {
      return [];
    }

    return data
      .map((item) => this.asRecord(item))
      .map((bank) => ({
        id: Number(this.scalarText(bank.id) ?? 0),
        code: this.scalarText(bank.code) ?? '',
        name: this.scalarText(bank.name) ?? '',
      }))
      .filter((bank) => bank.code && bank.name);
  }

  async resolveAccount(
    accountNumber: string,
    bankCode: string,
  ): Promise<FlutterWaveResolvedAccount> {
    const normalizedNumber = accountNumber.trim();
    const normalizedBankCode = this.normalizeBankCode(bankCode);

    const payload = await this.post('/accounts/resolve', {
      account_number: normalizedNumber,
      account_bank: normalizedBankCode,
    });
    const data = this.asRecord(payload.data);

    const resolvedName = this.pickString(data.account_name);
    const resolvedNumber =
      this.pickString(data.account_number) ?? normalizedNumber;

    if (!resolvedName) {
      throw new BadGatewayException('Unable to resolve bank account details');
    }

    return {
      accountNumber: resolvedNumber,
      accountName: resolvedName,
    };
  }

  /**
   * Clean strings by removing special characters, case, and generic words
   * like 'plc', 'ltd', 'bank', etc. to improve matching accuracy.
   */
  normalizeBankName(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .replace(
        /\b(plc|limited|ltd|mfb|microfinance|mobile|bank|services)\b/g,
        '',
      )
      .trim();
  }

  /**
   * Find the closest matching bank object from your bank list.
   */
  async findBank(
    bankInfoName: string,
    currencyCode: string,
  ): Promise<{ id: number; code: string; name: string } | null> {
    if (!bankInfoName) return null;

    const target = this.normalizeBankName(bankInfoName);
    if (!target) return null;

    const bankList = await this.listBanks(currencyCode);

    // 1. Exact string match (case-insensitive)
    const exactMatch = bankList.find(
      (b) => b.name.toLowerCase() === bankInfoName.toLowerCase(),
    );
    if (exactMatch) return exactMatch;

    // 2. Normalized match or prefix/substring match
    const matchedBank = bankList.find((b) => {
      const candidate = this.normalizeBankName(b.name);
      return (
        candidate === target ||
        candidate.includes(target) ||
        target.includes(candidate)
      );
    });

    return matchedBank || null;
  }

  async createVirtualAccount(input: {
    email: string;
    firstName: string;
    lastName: string;
    phoneNumber: string;
    txRef: string;
    countryCode: string;
    currency: string;
    narration?: string;
    bvn?: string;
    nin?: string;
  }): Promise<FlutterWaveVirtualAccount> {
    const countryCode = normalizeCountryCode(input.countryCode);

    if (!this.supportsVirtualAccount(countryCode)) {
      throw new BadRequestException(
        'FlutterWave does not support virtual accounts in your country',
      );
    }

    const flutterWaveCurrency = this.getVirtualAccountCurrency(countryCode);
    if (
      !flutterWaveCurrency ||
      input.currency.trim().toUpperCase() !== flutterWaveCurrency
    ) {
      throw new BadRequestException(
        `Virtual accounts in your country require ${flutterWaveCurrency ?? 'a supported'} currency`,
      );
    }

    if (countryCode === 'NG' && !input.bvn && !input.nin) {
      throw new BadGatewayException(
        'BVN or NIN is required to create a permanent virtual account in Nigeria',
      );
    }

    const body: FlutterWaveJson = {
      email: input.email,
      currency: flutterWaveCurrency,
      is_permanent: true,
      tx_ref: input.txRef,
      firstname: input.firstName,
      lastname: input.lastName,
      phonenumber: input.phoneNumber.replace(/^234/, '0'),
      narration: input.narration ?? 'TenCoinX virtual account',
    };

    if (input.bvn) {
      body.bvn = input.bvn;
    } else if (input.nin) {
      body.nin = input.nin;
    }

    const payload = await this.post('/virtual-account-numbers', body);
    const data = this.asRecord(payload.data);

    const accountNumber = this.pickString(data.account_number);
    if (!accountNumber) {
      throw new BadGatewayException(
        'FlutterWave did not return an account number',
      );
    }

    return {
      orderReference:
        this.pickString(data.order_ref, data.flw_ref) ?? input.txRef,
      accountNumber,
      accountName:
        this.pickString(data.note)?.split('to')[1] ||
        `${input.firstName} ${input.lastName}`.trim(),
      bankName: this.pickString(data.bank_name) ?? 'FlutterWave',
      flwRef: this.pickString(data.flw_ref),
      metaData: jsonObject(data),
    };
  }

  async initiateTransfer(
    input: FlutterWavePayoutRequestInput,
  ): Promise<FlutterWaveTransferResult> {
    return this.submitTransfer('/transfers', input, () => {
      const countryCode = normalizeCountryCode(input.countryCode);
      const currency = input.currency.trim().toUpperCase();
      const accountBank =
        input.type === FlutterWavePaymentMethodType.BANK_TRANSFER
          ? this.normalizeBankCode(input.bankCode ?? '')
          : this.resolveMobileMoneyBankCode(
              countryCode,
              input.mobileMoneyProvider ?? '',
            );

      const body: FlutterWaveJson = {
        account_bank: accountBank,
        account_number: input.accountNumber.trim(),
        amount: this.toTransferAmount(input.amount, input.type),
        currency,
        narration: input.narration,
        reference: input.reference,
        beneficiary_name: input.beneficiaryName.trim(),
        debit_currency: currency,
      };

      const callbackUrl = process.env.FLUTTERWAVE_TRANSFER_CALLBACK_URL?.trim();
      if (callbackUrl) {
        body.callback_url = callbackUrl;
      }

      if (
        input.type === FlutterWavePaymentMethodType.MOBILE_MONEY &&
        countryCode === 'KE'
      ) {
        body.meta = {
          sender: input.senderName ?? input.beneficiaryName,
          sender_country: input.senderCountry ?? countryCode,
          mobile_number: input.senderMobile ?? input.accountNumber,
        };
      }

      return body;
    });
  }

  async initiateDirectMobileMoneyTransfer(input: {
    amount: Prisma.Decimal;
    currency: string;
    destinationCurrency: string;
    narration?: string;
    reference: string;
    providerAccount: string;
    firstName: string;
    lastName: string;
    network: string;
    phoneNumber: string;
    countryCode: string;
  }): Promise<FlutterWaveTransferResult> {
    return this.submitTransfer('/direct-transfers', input, () => {
      const countryCode = normalizeCountryCode(input.countryCode);

      const body: FlutterWaveMobileMoneyTransferRequest = {
        action: 'instant',
        payment_instruction: {
          source_currency: countryCode,
          amount: {
            applies_to: 'source_currency',
            value: this.toTransferAmount(
              input.amount,
              FlutterWavePaymentMethodType.MOBILE_MONEY,
            ),
          },
          recipient: {
            name: {
              first: input.firstName,
              last: input.lastName,
            },
            mobile_money: {
              network: input.network,
              msisdn: input.phoneNumber,
            },
          },
          destination_currency: input.destinationCurrency,
        },
        type: FlutterWavePaymentMethodType.MOBILE_MONEY,
        narration: input.narration || 'TenCoinX Direct Transfer',
        reference: input.reference,
      };

      return body;
    });
  }

  /** Maps a provider label (e.g. "M-PESA") to the FlutterWave `account_bank` code for the country. */
  resolveMobileMoneyBankCode(countryCode: string, provider: string): string {
    const countryMap =
      FLUTTERWAVE_MOBILE_MONEY_BANK_CODES[normalizeCountryCode(countryCode)];
    if (!countryMap) {
      throw new BadRequestException(
        'Mobile money withdrawals are not configured for your country',
      );
    }

    const normalized = provider
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '');

    if (countryMap[normalized]) {
      return countryMap[normalized];
    }

    for (const [label, code] of Object.entries(countryMap)) {
      const normalizedLabel = label.replace(/[\s-]+/g, '');
      if (
        normalized.includes(normalizedLabel) ||
        normalizedLabel.includes(normalized)
      ) {
        return code;
      }
    }

    throw new BadRequestException(
      `Unsupported mobile money provider: ${provider}`,
    );
  }

  /**
   * Sends a payout. Throws ProviderRejectedException only when it was definitely not accepted; after any other error the
   * payout may still go through.
   *
   * `providerAccount` is the fingerprint recorded on the withdrawal before this call. If the keys changed in between, the
   * payout is refused unsent, so the account a withdrawal names is always the account it was sent to.
   */
  private async submitTransfer(
    path: '/transfers' | '/direct-transfers',
    {
      reference,
      providerAccount,
    }: { reference: string; providerAccount: string },
    buildBody: () => object,
  ): Promise<FlutterWaveTransferResult> {
    let body: object;
    let config: IFlutterWaveApiKeysConfig;
    try {
      body = buildBody();
      config = await this.getResolvedConfig();
      this.assertConfigured(config.secretKey);
      if (flutterWaveAccountFingerprint(config) !== providerAccount) {
        throw new ServiceUnavailableException(
          'Bank services were reconfigured. Please try again.',
        );
      }
    } catch (error) {
      // Nothing was sent.
      throw new ProviderRejectedException(
        error instanceof HttpException
          ? error.message
          : 'Unable to start this withdrawal. Please try again.',
        { cause: error },
      );
    }

    const payload = await this.send('POST', path, config, body);
    const data = this.asRecord(payload.data);
    const transferId = Number(data.id ?? 0);

    if (!transferId) {
      throw new BadGatewayException(
        'FlutterWave did not return a transfer reference',
      );
    }

    return {
      id: transferId,
      reference: this.pickString(data.reference) ?? reference,
      status: this.pickString(data.status) ?? 'NEW',
      fee: typeof data.fee === 'number' ? data.fee : undefined,
      data: payload.data,
    };
  }

  /**
   * The JSON number Flutterwave takes for a payout, equal to the amount debited (B46). Nothing is rounded: an amount that
   * is not positive, has more than 2 decimals (mobile money: any decimals), or does not survive the trip to a JSON number
   * exactly, is refused. It runs inside submitTransfer's body builder, so a refusal means nothing was sent and the
   * withdrawal is refunded. O(1).
   */
  private toTransferAmount(
    amount: Prisma.Decimal,
    type: FlutterWavePayoutRequestInput['type'],
  ): number {
    if (!amount.isPositive() || amount.isZero() || amount.decimalPlaces() > 2) {
      throw new BadRequestException('Invalid payout amount');
    }
    if (
      type === FlutterWavePaymentMethodType.MOBILE_MONEY &&
      !amount.isInteger()
    ) {
      throw new BadRequestException(
        'Mobile money payouts must be a whole amount',
      );
    }
    // Below 2^53 / 100 every 2-decimal value has a double whose shortest form prints back as that value.
    const value = Number(amount.toFixed(2));
    if (!Number.isFinite(value) || !new Prisma.Decimal(value).equals(amount)) {
      throw new BadRequestException('Payout amount cannot be sent exactly');
    }
    return value;
  }

  private normalizeBankCode(bankCode: string): string {
    const digits = bankCode.trim().replace(/\D/g, '');
    if (!digits) {
      throw new BadRequestException('bankCode is required');
    }
    return digits.padStart(3, '0');
  }

  private async get(path: string): Promise<FlutterWaveJson> {
    const config = await this.getResolvedConfig();
    this.assertConfigured(config.secretKey);
    return this.send('GET', path, config);
  }

  private async post(
    path: string,
    body: FlutterWaveJson,
  ): Promise<FlutterWaveJson> {
    const config = await this.getResolvedConfig();
    this.assertConfigured(config.secretKey);
    return this.send('POST', path, config, body);
  }

  private async send(
    method: 'GET' | 'POST',
    path: string,
    config: IFlutterWaveApiKeysConfig,
    body?: object,
  ): Promise<FlutterWaveJson> {
    const response = await fetch(`${config.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.secretKey}`,
        'Content-Type': 'application/json',
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    return this.parseResponse(response, path);
  }

  private assertConfigured(secretKey?: string): void {
    const key = secretKey;
    if (!key) {
      throw new ServiceUnavailableException(
        'Bank services are not configured. Please try again later.',
      );
    }
  }

  private async parseResponse(
    response: Response,
    path: string,
  ): Promise<FlutterWaveJson> {
    // A body that is not a JSON object (empty, an HTML error page, null) reads as {}: nothing in it is trusted.
    const payload = cleanJson(
      this.asRecord(await response.json().catch(() => null)),
    );
    const status = (this.pickString(payload.status) ?? '').toLowerCase();

    if (!response.ok || status === 'error') {
      this.logger.warn(
        `FlutterWave request failed (${response.status}) ${path}: ${redactForLog(payload)}`,
      );

      const message =
        this.pickString(payload.message) ??
        'Payment provider request failed. Please try again.';

      // Flutterwave's own refusals say status "error"; a proxy's 4xx page proves nothing. 429 is never processed.
      if (
        isDefiniteRefusal(response.status) &&
        (status === 'error' || response.status === 429)
      ) {
        throw new ProviderRejectedException(message);
      }

      if (response.status >= 400 && response.status < 500) {
        throw new BadRequestException(message);
      }

      throw new BadGatewayException(message);
    }

    return payload;
  }

  private asRecord(value: unknown): FlutterWaveJson {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as FlutterWaveJson)
      : {};
  }

  private asUnknownRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  }

  /** A string or a finite number as text; anything else (an object would print "[object Object]") is undefined. */
  private scalarText(value: unknown): string | undefined {
    if (typeof value === 'number' && Number.isFinite(value))
      return String(value);
    return this.pickString(value);
  }

  private pickString(...values: unknown[]): string | undefined {
    for (const value of values) {
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
    return undefined;
  }
}

/**
 * A record parsed from a Flutterwave JSON body, typed for a Prisma JSON column. Sound by construction: everything in it
 * came out of JSON.parse, so every value is a JSON value. The one cast here stands for that fact.
 */
function jsonObject(record: FlutterWaveJson): Prisma.InputJsonObject {
  return record as Prisma.InputJsonObject;
}
