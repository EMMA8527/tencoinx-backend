import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { CountryPaymentConfigService } from '../country-payment/country-payment-config.service';
import {
  ApiKeyService,
  IFlutterWaveApiKeysConfig,
} from '../api-key/api-key.service';
import {
  FlutterWaveJson,
  FlutterWavePaymentMethodType,
  FlutterWaveVirtualAccountResponseData,
  FlutterWaveVerifiedTransaction,
  FlutterWaveTransferData,
  type FlutterWaveBank,
  type FlutterWaveMobileMoneyTransferRequest,
  type FlutterWaveMobileNetwork,
  type FlutterWavePayoutRequestInput,
  type FlutterWaveResolvedAccount,
  type FlutterWaveTransferResult,
  type FlutterWaveVirtualAccount,
} from './flutterwave.types';
import { FLUTTERWAVE_MOBILE_MONEY_BANK_CODES, normalizeCountryCode } from './flutterwave.constants';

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

  async verifyTransaction(
    transactionId: number,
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

    return {
      id: data.id,
      tx_ref: data.tx_ref,
      flw_ref: data.flw_ref,
      amount: data.amount,
      currency: data.currency,
      status: data.status,
    };
  }

  async getTransfer(
    transferId: number,
  ): Promise<FlutterWaveTransferData> {
    const payload: unknown = await this.get(
      `/transfers/${encodeURIComponent(String(transferId))}`,
    );
    const payloadRecord = this.asUnknownRecord(payload);
    const data = this.asUnknownRecord(payloadRecord?.data);

    if (
      !data ||
      typeof data.id !== 'number' ||
      !Number.isSafeInteger(data.id)
    ) {
      throw new BadGatewayException(
        'FlutterWave returned incomplete transfer verification data',
      );
    }

    return data as unknown as FlutterWaveTransferData;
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
        id: Number(bank.id ?? 0),
        code: String(bank.code ?? ''),
        name: String(bank.name ?? ''),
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

    const payload: { data: FlutterWaveVirtualAccountResponseData } =
      await this.post('/virtual-account-numbers', body);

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
        payload?.data?.note?.split('to')[1] ||
        `${input.firstName} ${input.lastName}`.trim(),
      bankName: this.pickString(data.bank_name) ?? 'FlutterWave',
      flwRef: this.pickString(data.flw_ref),
      metaData: payload.data,
    };
  }

  async initiateTransfer(
    input: FlutterWavePayoutRequestInput,
  ): Promise<FlutterWaveTransferResult> {
    const countryCode = normalizeCountryCode(input.countryCode);
    const currency = input.currency.trim().toUpperCase();
    const accountBank =
      input.type === 'bank_transfer'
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

    if (input.type === 'mobile_money' && countryCode === 'KE') {
      body.meta = {
        sender: input.senderName ?? input.beneficiaryName,
        sender_country: input.senderCountry ?? countryCode,
        mobile_number: input.senderMobile ?? input.accountNumber,
      };
    }

    console.log('FlutterWave transfer request:', body);

    const payload = await this.post('/transfers', body);
    const data = this.asRecord(payload.data);
    const transferId = Number(data.id ?? 0);

    if (!transferId) {
      throw new BadGatewayException(
        'FlutterWave did not return a transfer reference',
      );
    }

    return {
      id: transferId,
      reference: this.pickString(data.reference) ?? input.reference,
      status: this.pickString(data.status) ?? 'NEW',
      fee: typeof data.fee === 'number' ? data.fee : undefined,
      data: payload.data,
    };
  }

  async initiateDirectMobileMoneyTransfer(input: {
    amount: number;
    currency: string;
    destinationCurrency: string;
    narration?: string;
    reference: string;
    firstName: string;
    lastName: string;
    network: string;
    phoneNumber: string;
    countryCode: string;
  }): Promise<FlutterWaveTransferResult> {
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

    const payload = await this.post('/direct-transfers', body as any);
    const data = this.asRecord(payload.data);
    const transferId = Number(data.id ?? 0);

    if (!transferId) {
      throw new BadGatewayException(
        'FlutterWave did not return a transfer reference',
      );
    }

    return {
      id: transferId,
      reference: this.pickString(data.reference) ?? input.reference,
      status: this.pickString(data.status) ?? 'NEW',
      fee: typeof data.fee === 'number' ? data.fee : undefined,
      data: payload.data,
    };
  }

  async initiateDirectBankTransfer(input: {
    amount: number;
    currency: string;
    destinationCurrency: string;
    narration?: string;
    reference: string;
    firstName: string;
    lastName: string;
    network: string;
    phoneNumber: string;
    countryCode: string;
  }): Promise<FlutterWaveTransferResult> {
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

    const payload = await this.post('/direct-transfers', body as any);
    const data = this.asRecord(payload.data);
    const transferId = Number(data.id ?? 0);

    if (!transferId) {
      throw new BadGatewayException(
        'FlutterWave did not return a transfer reference',
      );
    }

    return {
      id: transferId,
      reference: this.pickString(data.reference) ?? input.reference,
      status: this.pickString(data.status) ?? 'NEW',
      fee: typeof data.fee === 'number' ? data.fee : undefined,
      data: payload.data,
    };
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

  private toTransferAmount(
    amount: number,
    type: FlutterWavePayoutRequestInput['type'],
  ): number {
    const value = Math.round(amount * 100) / 100;
    if (type === 'mobile_money') {
      return Math.round(value);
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

    const response = await fetch(`${config.baseUrl}${path}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${config.secretKey}`,
        'Content-Type': 'application/json',
      },
    });

    return this.parseResponse(response, path);
  }

  private async post(path: string, body: FlutterWaveJson): Promise<any> {
    const config = await this.getResolvedConfig();
    this.assertConfigured(config.secretKey);

    const response = await fetch(`${config.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.secretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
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
    const payload = (await response
      .json()
      .catch(() => ({}))) as FlutterWaveJson;
    const status = String(payload.status ?? '').toLowerCase();

    if (!response.ok || status === 'error') {
      this.logger.warn(
        `FlutterWave request failed (${response.status}) ${path}: ${JSON.stringify(payload)}`,
      );

      const message =
        this.pickString(payload.message) ??
        'Payment provider request failed. Please try again.';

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

  private pickString(...values: unknown[]): string | undefined {
    for (const value of values) {
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
    return undefined;
  }
}
