import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { User } from '@prisma/client';
import { redactForLog } from '../../utils/text.util';
import { ApiKeyService } from '../api-key/api-key.service';
import { HttpClient } from '../http-client';
import {
  QuidaxBankListResponse,
  QuidaxCustomer,
  QuidaxNetwork,
  QuidaxOffRampConfirmation,
  QuidaxOnRampConfirmation,
  QuidaxOnRampLookup,
  QuidaxOnRampRecord,
  QuidaxPayoutAccount,
  QuidaxResourceResponse,
  QuidaxRampResponse,
} from './quidax.interfaces';

const QUIDAX_BASE_URL = 'https://ramp-be.quidax.io';

const OPENXSWITCH_NETWORKS: Record<string, QuidaxNetwork> = {
  ETH: QuidaxNetwork.ERC20,
  ETHEREUM: QuidaxNetwork.ERC20,
  BSC: QuidaxNetwork.BEP20,
  BNB_SMART_CHAIN: QuidaxNetwork.BEP20,
  TRON: QuidaxNetwork.TRC20,
  TRX: QuidaxNetwork.TRC20,
  POLYGON: QuidaxNetwork.POLYGON,
  MATIC: QuidaxNetwork.POLYGON,
  SOL: QuidaxNetwork.SOLANA,
  SOLANA: QuidaxNetwork.SOLANA,
  BTC: QuidaxNetwork.BITCOIN,
  BITCOIN: QuidaxNetwork.BITCOIN,
  BASE: QuidaxNetwork.BASE,
  AVAX: QuidaxNetwork.AVALANCHE,
  AVALANCHE: QuidaxNetwork.AVALANCHE,
  TON: QuidaxNetwork.TON,
  CELO: QuidaxNetwork.CELO,
};

interface QuidaxConfig {
  privateKey: string;
}

/**
 * The webhook re-fetches the order before it answers, and Quidax gives a webhook 10 seconds (docs.quidax.io, ramp
 * webhooks). Bounded below that, so a slow lookup ends as "unclear" (503, Quidax retries) rather than a timed-out delivery.
 */
const ON_RAMP_LOOKUP_TIMEOUT_MS = 7_000;

@Injectable()
export class QuidaxService {
  private readonly logger = new Logger(QuidaxService.name);
  private readonly client = new HttpClient({ baseURL: QUIDAX_BASE_URL });

  constructor(private readonly apiKeyService: ApiKeyService) {}

  resolveNetwork(blockchain: string): QuidaxNetwork {
    const network = OPENXSWITCH_NETWORKS[blockchain.trim().toUpperCase()];
    if (!network) {
      throw new BadRequestException(
        `The ${blockchain} network is not supported by Quidax`,
      );
    }
    return network;
  }

  async initiateBuy(
    input: {
      amount: number;
      currency: string;
      token: string;
      network: string;
      walletAddress: string;
      merchantReference: string;
    },
    user: User,
  ): Promise<QuidaxRampResponse> {
    this.assertNgnCurrency(input.currency);
    return this.initiate(
      '/api/v1/merchants/custodial/on_ramp_transactions/initiate',
      {
        from_currency: input.currency.toLowerCase(),
        to_currency: input.token.toLowerCase(),
        from_amount: String(input.amount),
        merchant_reference: input.merchantReference,
        customer: this.customerDetails(user),
        wallet_address: {
          address: input.walletAddress,
          network: this.resolveNetwork(input.network),
        },
      },
    );
  }

  async initiateSell(
    input: {
      amount: number;
      token: string;
      currency: string;
      network: string;
      merchantReference: string;
    },
    user: User,
  ): Promise<QuidaxRampResponse> {
    this.assertNgnCurrency(input.currency);
    return this.initiate(
      '/api/v1/merchants/custodial/off_ramp_transactions/initiate',
      {
        from_currency: input.token.toLowerCase(),
        to_currency: input.currency.toLowerCase(),
        from_amount: String(input.amount),
        network: this.resolveNetwork(input.network),
        customer: this.customerDetails(user),
        merchant_reference: input.merchantReference,
      },
    );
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
   * Re-fetches a buy order by our merchant reference (B70). The documented requery path is
   * GET /api/v1/merchants/on_ramp_transaction/{merchant_reference} (singular, no `custodial` segment, unlike initiate and
   * confirm): docs.quidax.io/reference/fetch-on-ramp-transaction and the NGN on-ramp guide both give it.
   *
   * Never throws: a 404 with Quidax's own `not_found` body is "not-found"; any other failure, or an answer missing a field
   * we act on, is "unclear" and is looked at again later. O(1) beyond the one call.
   */
  async getOnRampTransaction(
    merchantReference: string,
  ): Promise<QuidaxOnRampLookup> {
    let config: QuidaxConfig;
    try {
      config = await this.getConfig();
    } catch {
      return { kind: 'unclear', reason: 'quidax-key-not-configured' };
    }
    let payload: unknown;
    try {
      payload = await this.client.get<unknown>(
        `/api/v1/merchants/on_ramp_transaction/${encodeURIComponent(merchantReference)}`,
        { headers: this.headers(config), timeout: ON_RAMP_LOOKUP_TIMEOUT_MS },
      );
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
      isRecord(payload) && payload.status === 'ok'
        ? parseOnRampRecord(payload.data)
        : null;
    if (!record) return { kind: 'unclear', reason: 'unreadable-order' };
    if (record.merchantReference !== merchantReference) {
      // The path names the order; any other answer is not this order's.
      return { kind: 'unclear', reason: 'a-different-order-came-back' };
    }
    return { kind: 'found', record };
  }

  async getBanks(): Promise<QuidaxBankListResponse> {
    const response = await this.request<QuidaxBankListResponse>(
      'GET',
      '/api/v1/merchants/custodial/banks?country=NG',
    );
    this.assertSuccess(response);
    if (!Array.isArray(response.data)) {
      throw new BadGatewayException(
        'Quidax returned an invalid supported bank list',
      );
    }
    return response;
  }

  async resolveBankCode(
    bankName: string,
    existingBankCode?: string | null,
  ): Promise<string> {
    const banks = (await this.getBanks()).data;
    const normalizedName = this.normalizeBankName(bankName);
    const bank =
      banks.find(
        (candidate) =>
          this.normalizeBankName(candidate.name) === normalizedName,
      ) ?? banks.find((candidate) => candidate.code === existingBankCode);

    if (!bank) {
      throw new BadRequestException(
        `Quidax does not support the payout bank "${bankName}"`,
      );
    }
    return bank.code;
  }

  async addOffRampBankAccount(
    merchantReference: string,
    bankCode: string,
    accountNumber: string,
  ): Promise<QuidaxResourceResponse<QuidaxPayoutAccount>> {
    const response = await this.request<
      QuidaxResourceResponse<QuidaxPayoutAccount>
    >(
      'POST',
      `/api/v1/merchants/custodial/off_ramp_transactions/${encodeURIComponent(merchantReference)}/bank_account`,
      {
        currency_code: 'ngn',
        bank_code: bankCode,
        account_number: accountNumber,
      },
    );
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

  private customerDetails(user: User): QuidaxCustomer {
    return {
      email: user.email,
      first_name: user.firstName,
      last_name: user.lastName,
    };
  }

  private assertNgnCurrency(currency: string): void {
    if (currency.toLowerCase() !== 'ngn') {
      throw new BadRequestException(
        'Quidax Ramp currently supports NGN transactions only',
      );
    }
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
  ): Promise<T> {
    const config = await this.getConfig();
    try {
      const requestConfig = { headers: this.headers(config) };

      return method === 'GET'
        ? await this.client.get<T>(path, requestConfig)
        : await this.client.post<T>(path, body, requestConfig);
    } catch (error: unknown) {
      const message = this.getErrorMessage(error) || 'Quidax request failed';
      this.logger.error(
        `Quidax ${method} request failed: ${redactForLog(message)}`,
      );
      throw new BadGatewayException(message);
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
      const message =
        response?.message || 'Quidax returned an invalid response';
      this.logger.error(`Quidax response invalid: ${redactForLog(message)}`);
      throw new BadGatewayException(message);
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
    if (!config.privateKey) {
      throw new ServiceUnavailableException(
        'Quidax private key is not configured',
      );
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
  };
}
