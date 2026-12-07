import { HttpClient, httpMethods } from "src/services/http-client";
import { CryptoWalletBalanceEntity, CryptoWalletEntity, EndUserEntity, OpenXSwitchFeeEstimate, OpenXSwitchTransactionObject, OpenXSwitchWebhookEvent } from "./types";
import { hash, randomUUID } from "crypto";
import { PrismaService } from "src/prisma/prisma.service";
import { Logger } from "@nestjs/common";
import { Prisma, TransactionType } from "@prisma/client";
import { logUserActivity, USER_ACTIVITY } from 'src/utils/user-activity.util';
import { NotificationService } from 'src/services/notification/notification.service';

export type OpenXSwitchConfig = { API_KEY: string; ACCOUNT_ID: string };
export type OpenXSwitchConfigResolver = () => Promise<OpenXSwitchConfig>;

export class OpenXSwitchLib {

    API_KEY: string = '';
    ACCOUNT_ID: string = '';
    http: HttpClient;
    private resolver?: OpenXSwitchConfigResolver;

    constructor(config: { API_KEY?: string; ACCOUNT_ID?: string } | OpenXSwitchConfigResolver) {
        if (typeof config === 'function') {
            this.resolver = config;
            this.http = new HttpClient({
                baseURL: "https://api.openxswitch.com",
                headers: {
                    "Content-Type": "application/json",
                },
            });
        } else {
            this.API_KEY = config.API_KEY || '';
            this.ACCOUNT_ID = config.ACCOUNT_ID || '';
            this.http = new HttpClient({
                baseURL: "https://api.openxswitch.com",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${this.API_KEY}`,
                },
            });
        }
    }

    private async ensureConfig(): Promise<void> {
        if (this.resolver) {
            const resolved = await this.resolver();
            this.API_KEY = resolved.API_KEY;
            this.ACCOUNT_ID = resolved.ACCOUNT_ID;
            this.http = new HttpClient({
                baseURL: "https://api.openxswitch.com",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${this.API_KEY}`,
                },
            });
        }
    }

    async createUser(payload: { email: string; name?: string; }): Promise<{ data: EndUserEntity }> {
        await this.ensureConfig();

        const urlPath = "/v2/users";
        const body = {
            email: payload.email,
            displayName: payload.name,
        }

        const res = await this.http.post(urlPath, body)

        return res.data;

    }

    async getUserWallets(payload: { userId: string; }): Promise<{ data: CryptoWalletEntity[] }> {
        await this.ensureConfig();

        const urlPath = "/v2/users/wallets";
        const body = {
            userId: payload.userId,
        }

        const res = await this.http.get(urlPath, { params: body })

        return res.data;

    }

    async createWallet(payload: { refId: string; blockchain: string; }): Promise<CryptoWalletEntity> {
        await this.ensureConfig();

        const urlPath = "/v2/wallets";
        const body = {
            idempotencyKey: randomUUID(),
            accountId: this.ACCOUNT_ID,
            refId: payload.refId,
            blockchain: payload.blockchain,
        }

        const res = await this.http.post(urlPath, body)

        return res.data;

    }

    async getUserWalletBalances(payload: { userId: string; }): Promise<{ totalBalanceInUsd: string; data: CryptoWalletBalanceEntity[]; }> {
        await this.ensureConfig();

        const urlPath = "/v2/users/wallets/balances";
        const body = {
            userId: payload.userId,
        }

        const res = await this.http.post(urlPath, body)

        return res.data;

    }

    async getSupportTokensWithBlockchain(payload: { chain?: string; }): Promise<{ data: any }> {
        await this.ensureConfig();

        const urlPath = `/v2/chains/tokens-with-chains${payload.chain ? `?blockchain=${payload.chain}` : ''}`

        const res = await this.http.get(urlPath)

        return res.data;

    }

    async withdrawCrypto(payload: { idempotencyKey: string; walletId: string; address: string; amount: string; tokenSymbol: string; blockchain: string; }): Promise<OpenXSwitchTransactionObject> {
        await this.ensureConfig();

        const urlPath = "/v2/transactions/withdraw";
        const body = {
            idempotencyKey: payload.idempotencyKey,
            walletId: payload.walletId,
            amount: payload.amount,
            withdrawalAddress: payload.address,
            token: payload.tokenSymbol,
            blockchain: payload.blockchain,
        }

        const res = await this.http.post(urlPath, body)

        return res.data;

    }

    /** Network fee for a withdrawal; OpenXSwitch deducts it from the amount sent. */
    async estimateWithdrawFee(payload: { walletId: string; amount: string; address: string; tokenSymbol: string; blockchain: string; }): Promise<OpenXSwitchFeeEstimate> {
        await this.ensureConfig();

        const urlPath = "/v2/transactions/estimate-fee";
        const params = {
            walletId: payload.walletId,
            token: payload.tokenSymbol,
            blockchain: payload.blockchain,
            amount: payload.amount,
            toAddress: payload.address,
        }

        const res = await this.http.get(urlPath, { params })

        return res.data;

    }

    async getFiatPrices(payload?: { baseCurrency?: string; coins?: string }): Promise<{ success: boolean; baseCurrency?: string; data: Record<string, string> }> {
        await this.ensureConfig();

        const base = payload?.baseCurrency || 'USD';
        const urlPath = `/v1/markets/prices?baseCurrency=${encodeURIComponent(base)}${payload?.coins ? `&coins=${encodeURIComponent(payload.coins)}` : ''}`;
        const res: any = await this.http.get(urlPath);
        const data = res?.data || (typeof res === 'object' && !res?.success ? res : {});
        return { success: true, baseCurrency: base, data };
    }

    async handleWebhooks(
        prisma: PrismaService,
        logger: Logger,
        data: OpenXSwitchWebhookEvent,
        notifications?: NotificationService,
    ) {

        const { params } = data;

        const { wallet } = params;

        if (!wallet) return logger.warn('No wallet found in crypto webhook payload');

        const blockchain = wallet.token.blockchain;

        const cryptoWallet = await prisma.cryptoWallet.findFirst({
            where: {
                walletId: wallet?.id,
                chain: {
                    equals: blockchain,
                    mode: "insensitive"
                }
            },
            include: {
                user: true
            }
        });

        if (!cryptoWallet) return logger.warn('No crypto wallet found in crypto webhook payload');

        const { txType, status } = data.params;

        const token = wallet.token;
        const transactionType = txType == "incoming" ? TransactionType.DEPOSIT : TransactionType.WITHDRAW;

        // Create Transaction record
        const txExist = await prisma.cryptoTransaction.findFirst({
            where: {
                hash: {
                    equals: params.txHash,
                    mode: "insensitive"
                },
                type: transactionType,
            }
        });

        const confirmData = {
            status,
            confirmed: status?.toLowerCase() === 'success',
            completedAt: status?.toLowerCase() === 'success' ? new Date() : null,
        }
        const isSuccessful = confirmData.confirmed;

        if (txExist) {

            if (txExist.confirmed && txExist.updatedAt) {
                return logger.warn("Transaction already confirmed");
            }

            await prisma.cryptoTransaction.update({
                where: {
                    id: txExist.id,
                },
                data: confirmData,
            });

        } else {

            const newTxData: Prisma.CryptoTransactionCreateInput = {
                reference: params.refId,
                idempotencyKey: params.idempotencyKey,

                tokenName: token.name,
                tokenSymbol: token.symbol,
                tokenTicker: params.tokenTicker,
                blockchain: token.blockchain,
                protocol: params.protocol,
                contractAddress: token.tokenAddress,
                isNative: token.isNative,
                decimals: token.decimals,

                fromAddress: params.fromAddress,
                toAddress: params.toAddress,
                amount: String(params?.amount?.value),
                totalAmount: String(params?.totalAmount?.value || params?.amount?.value),
                hash: params.txHash,
                note: params.note,

                environment: params.environment,
                network: params.network,
                type: transactionType,

                // Fee
                totalFee: params?.totalFee?.value || "0",
                // networkFee: params.networkFee,
                // platformFee: params.platformFee,

                confirmation: params.confirmation,

                ...confirmData,

                webhookMetaData: params as any,

                createdAt: new Date(),

                user: { connect: { id: cryptoWallet.userId } },
                cryptoWallet: { connect: { id: cryptoWallet.id } },
            };

            const created = await prisma.cryptoTransaction.create({
                data: newTxData
            });

            if (transactionType === TransactionType.DEPOSIT) {
                await logUserActivity(prisma, {
                    userId: cryptoWallet.userId,
                    action: USER_ACTIVITY.CRYPTO_DEPOSIT_RECEIVED,
                    description: `Deposit of ${created.amount} ${token.symbol} on ${token.blockchain} received`,
                    meta: { reference: created.reference, hash: created.hash },
                });
            }
        }

        // Update wallet balance
        const asset = await prisma.cryptoWalletAsset.findFirst({
            where: {
                cryptoWalletId: cryptoWallet.id,
                tokenSymbol: {
                    equals: token.symbol,
                    mode: "insensitive"
                },
                chain: {
                    equals: token.blockchain,
                    mode: "insensitive"
                }
            }
        });

        if (!asset) {

            await prisma.cryptoWalletAsset.create({
                data: {
                    ticker: `${token.symbol}-${token.blockchain}`,
                    cryptoWalletId: cryptoWallet.id,
                    tokenName: token.name,
                    tokenSymbol: token.symbol,
                    chain: token.blockchain,
                    contractAddress: token.tokenAddress,
                    decimals: token.decimals,
                    isNative: token.isNative,
                    balance: String(token.balance.value),
                    userId: cryptoWallet.userId,
                },
            });
        } else {

            await prisma.cryptoWalletAsset.update({
                where: {
                    id: asset.id,
                },
                data: {
                    balance: String(token.balance.value),
                },
            });

        }

        if (
            isSuccessful &&
            transactionType === TransactionType.DEPOSIT &&
            notifications
        ) {
            await notifications.depositCryptoNotification({
                userId: cryptoWallet.userId,
                amount: String(params?.amount?.value || 0),
                currency: token.symbol,
                network: token.blockchain,
                reference: params.refId,
            });
        }

        return { message: 'Webhook processed successfully' };
    }

}

