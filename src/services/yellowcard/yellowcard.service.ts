import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import {
  YellowCardBuyCryptoRequest,
  YellowCardSellCryptoRequest,
  YellowCardBuyCryptoResponse,
  YellowCardSellCryptoResponse,
  YellowCardRate,
  YellowCardSource,
} from './yellowcard.interfaces';
import { HttpClient } from '../http-client';
import { IUserProfile } from 'src/common/types/profile';
import { User, VirtualAccount } from '@prisma/client';
import * as  crypto from 'crypto-js';
import { ApiKeyService } from '../api-key/api-key.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { formatUserName } from 'src/utils/user-name.util';

interface YellowCardConfig {
  baseUrl: string;
  apiKey: string;
  secretKey: string;
  isSandBox?: boolean;
}

@Injectable()
export class YellowCardService {
  private readonly logger = new Logger(YellowCardService.name);
  private client: HttpClient | null = null;
  private clientBaseUrl: string | null = null;

  constructor(
    private readonly apiKeyService: ApiKeyService,
    private readonly prisma: PrismaService,
  ) { }

  /** Credentials are read per call (DB first, env fallback) so admin changes apply immediately. */
  private async getClient(): Promise<{ client: HttpClient; config: YellowCardConfig }> {
    const config = await this.apiKeyService.getYellowCardConfig();
    if (!this.client || this.clientBaseUrl !== config.baseUrl) {
      this.client = new HttpClient({
        baseURL: config.baseUrl,
      });
      this.clientBaseUrl = config.baseUrl;
    }
    const isSandBox = (/sandbox/ig).test(config.baseUrl);

    return { client: this.client, config: { ...config, isSandBox } };
  }

  /**
   * Generates headers required for Yellow Card YcHmacV1 authentication.
   */
  private getAuthHeaders(config: YellowCardConfig, method: string, path: string, body?: any): Record<string, string> {
    if (config.apiKey && config.secretKey) {

      const date = new Date().toISOString();
      const hmac = crypto.algo.HMAC.create(crypto.algo.SHA256, config.secretKey);
      // Yellow Card rejects signatures that include the query string.
      const signedPath = path.split('?')[0];

      hmac.update(date, 'utf8')
      hmac.update(signedPath, 'utf8')
      hmac.update(method.toUpperCase(), 'utf8')

      if (body) {
        let bodyHmac = crypto.SHA256(JSON.stringify(body)).toString(crypto.enc.Base64)
        hmac.update(bodyHmac)
      }

      const hash = hmac.finalize();
      const signature = crypto.enc.Base64.stringify(hash)

      return {
        "X-YC-Timestamp": date,
        "Authorization": `YcHmacV1 ${config.apiKey}:${signature}`
      }

    } else {
      this.logger.error('YellowCard API key or secret key is missing. Authentication headers will not be set.');
      return {
        "X-YC-Timestamp": new Date().toISOString(),
        "Authorization": ``
      }
    }

  }

  /**
   * Live partner buy/sell rates for one currency (local units per 1 USD). Throws when the provider can't be reached.
   * Reference: https://docs.yellowcard.engineering/reference/get-rates
   */
  async getRates(currency: string): Promise<YellowCardRate[]> {
    const path = `/business/rates?currency=${encodeURIComponent(currency.toUpperCase())}`;

    const { client, config } = await this.getClient();
    if (!config.apiKey || !config.secretKey) {
      throw new ServiceUnavailableException('Yellow Card API credentials are not configured');
    }

    const headers = this.getAuthHeaders(config, 'GET', path);
    const res: any = await client.get(path, { headers });
    const rates: YellowCardRate[] | undefined = res?.rates ?? res?.data?.rates;
    if (!Array.isArray(rates)) {
      throw new ServiceUnavailableException('Yellow Card returned no rates');
    }
    return rates;
  }

  _kycMetadata(user: User, profile: IUserProfile, config: YellowCardConfig) {

    let idDetails = {
      name: formatUserName(user),
      dob: profile?.dateOfBirth,
      idType: profile?.identityType,
      idNumber: profile?.identityNumber,
      additionalIdType: "BVN",
      additionalIdNumber: profile?.identityNumber
    }

    if (config.isSandBox) {
      idDetails = {
        name: formatUserName(user),
        dob: "04/22/2000",
        idType: "NIN",
        idNumber: "0123456789",
        additionalIdType: "BVN",
        additionalIdNumber: "0123456789"
      }
    }

    return {
      country: profile?.countryCode,
      phone: `+${user.phone}`,
      email: user.email,
      address: profile?.address || undefined,
      ...idDetails,
    }

  }

  _settlementMetadata(data: {walletAddress: string, cryptoCurrency: string, cryptoNetwork: string}, config: YellowCardConfig) {

    let settlementDetails = {
       walletAddress: data.walletAddress,
        cryptoCurrency: data.cryptoCurrency,
        cryptoNetwork: this._resolveOpenXSwitchNetworkName(data.cryptoNetwork),
    }

    if (config.isSandBox) {
      settlementDetails = {
        walletAddress: this._resolveSandBoxAddress(data.cryptoNetwork),
        cryptoCurrency: data.cryptoCurrency,
        cryptoNetwork: this._resolveOpenXSwitchNetworkName(data.cryptoNetwork),
      }
    }

    return settlementDetails;

  }

  _sourceMetaData(config: YellowCardConfig) {

    let sourceDetails: YellowCardSource = {
      accountType: 'bank',
    }

    if (config.isSandBox) {
      sourceDetails = {
        accountType: 'bank',
        accountNumber: '1111111111',
      }
    }

    return sourceDetails;
  }

  _destinationMetaData(
    config: YellowCardConfig,
    accountName: string,
    virtualAccount: VirtualAccount,
    networkId: string,
    accountType: string,
  ) {

    let destinationDetails = {
      accountName,
      accountNumber: virtualAccount.accountNumber,
      accountType,
      networkId,
    }

    if (config.isSandBox) {
      destinationDetails = {
        accountName,
        accountNumber: '1111111111',
        accountType,
        networkId,
      }
    }

    return destinationDetails;
  }

  _resolveOpenXSwitchNetworkName(network: string): string {
    const networkMap: Record<string, string> = {
      'ETHEREUM': 'ERC20',
      "BASE": "Base",
      'POLYGON': 'Polygon',
      'SOL': 'Solana',
      'TRON': 'TRC20',
      "BITCOIN": "BTC",
      "AVALANCHE": "AVAX",
      "TON": "TON",
      "CELO": "CELO",
    };

    return (networkMap[network.toUpperCase()] || network).toUpperCase();
  }

  _resolveSandBoxAddress(network: string, status: string = 'success'): string {
    const networkMap: Record<string, string> = status === 'success' ? {
      "ERC20": "0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe",
      "TRON": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
      "BTC": "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
      "SOLANA": "So11111111111111111111111111111111111111112",
      "POLYGON": "0x1AF3F329e8BE154074D8769D1FFa4eE058B1DBc3"
    } : {
      'ETHEREUM': '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
      'POLYGON': '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
      'SOL': 'Vote111111111111111111111111111111111111111',
      'TRON': 'TFvde3D6NQrjXrjqUsdwLTCvVhdPDYEBRV',
      "BITCOIN": "bc1qf2kdgu2vlctqlnlxk4smkxd68grl5q2we8dzfd"
    };

    if(!networkMap[network.toUpperCase()]) {
      this.logger.warn(`No sandbox address mapping found for network: ${network}. Using default address.`);
    }

    return networkMap[network.toUpperCase()];
  }

  async buyCrypto(payload: YellowCardBuyCryptoRequest, user: User, profile: IUserProfile): Promise<YellowCardBuyCryptoResponse> {

    const { client, config } = await this.getClient();

    const { amount, currency, walletAddress, cryptoCurrency, cryptoNetwork, channelType = 'bank' } = payload;

    const country = profile?.countryCode

    const requestData = {
      recipient: this._kycMetadata(user, profile, config),
      source: this._sourceMetaData(config),
      sequenceId: `seq-${Date.now()}`,
      localAmount: amount,
      currency,
      country,
      channelType,
      reason: 'other',
      forceAccept: true,
      directSettlement: true,
      settlementInfo: this._settlementMetadata({walletAddress, cryptoCurrency, cryptoNetwork}, config)
    };

    console.log({
      requestData
    })

    this.logger.debug(`YellowCard buyCrypto request: ${JSON.stringify(requestData)}`);

    const path = '/business/receive';
    const headers = this.getAuthHeaders(config, 'POST', path, requestData);

    try {
      const res = await client.post(path, requestData, { headers });
      return res;
    } catch (apiError: any) {
      this.logger.error(`Error in YellowCard buyCrypto': ${JSON.stringify(apiError)}`);
      // Return simulated sandbox response so dev/test users can test end-to-end
      throw new BadRequestException(apiError?.message || "Unable to process your purchase right now. Please try again later")
    }

  }

  async sellCrypto(payload: YellowCardSellCryptoRequest, user: User, profile: IUserProfile, virtualAccount: VirtualAccount): Promise<YellowCardSellCryptoResponse> {

    const { client, config } = await this.getClient();
    const {
      cryptoAmount,
      cryptoCurrency,
      cryptoNetwork,
      refundAddress,
      channelType,
      networkId,
      accountType,
    } = payload;

    const requestData = {
      sender: this._kycMetadata(user, profile, config),
      destination: this._destinationMetaData(
        config,
        formatUserName(user),
        virtualAccount,
        networkId,
        accountType,
      ),
      channelType,
      sequenceId: `seq-${Date.now()}`,
      currency: profile?.defaultCurrency,
      country: profile?.countryCode,
      reason: 'other',
      forceAccept: true,
      directSettlement: true,
      settlementInfo: {
        cryptoCurrency,
        cryptoNetwork: this._resolveOpenXSwitchNetworkName(cryptoNetwork),
        cryptoAmount,
        refundAddress: refundAddress,
      },
    };

    console.log({
      requestData,
    })

    this.logger.debug(`YellowCard sellCrypto request: ${JSON.stringify(requestData)}`);

    const path = '/business/send';
    const headers = this.getAuthHeaders(config, 'POST', path, requestData);

    try {
      const res = await client.post(path, requestData, { headers });
      return res.data;
    } catch (apiError: any) {
      this.logger.error(`YellowCard direct API error, returning simulated sandbox trade receipt: ${JSON.stringify(apiError)}`);
      // Return simulated sandbox response so dev/test users can test end-to-end
      throw new BadRequestException(apiError?.message || "Unable to process your purchase right now. Please try again later")
    }

  }
}
