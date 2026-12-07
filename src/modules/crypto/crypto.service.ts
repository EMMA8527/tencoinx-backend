import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { GetAssetsDto, GetTokensDto, GetWalletsDto } from './dto/wallets.dto';
import { OpenXSwitchLib } from './lib/openxswitchlib';
import { PrismaService } from 'src/prisma/prisma.service';
import { EstimateWithdrawFeeDto, GetWithdrawAssetsDto } from './dto/withdraw.dto';
import { OpenXSwitchFeeEstimate } from './lib/types';
import { BuyCryptoDto, SellCryptoDto, GetTradeQuoteDto, GetTradeRatesDto } from './dto/crypto-trade.dto';
import { CryptoTransactionHistoryQueryDto } from './dto/crypto-transaction.dto';
import { formatCryptoTransactionHistoryItem } from './utils/crypto-transaction-history.util';
import { applyPlatformFeeToRate } from './utils/trade-rate.util';
import {
    CryptoTradeTransaction,
    GenericStatus,
    PaymentMethodType,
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
import { WithdrawalRateLimitService } from 'src/common/interceptor/withdrawal-rate-limit.service';
import { QuidaxService } from 'src/services/quidax/quidax.service';
import {
    QuidaxOffRampConfirmation,
    QuidaxOnRampConfirmation,
    QuidaxPayoutAccount,
    QuidaxRampResponse,
    QuidaxRampTransaction,
} from 'src/services/quidax/quidax.interfaces';
import { createHash, randomUUID } from 'node:crypto';

export interface CryptoPortfolioAsset {
    tokenName: string;
    tokenSymbol: string;
    balance: string;
    balanceInUsd: string;
}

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
        private readonly withdrawalRateLimit: WithdrawalRateLimitService,
    ) { }

    async getAssets(req: AuthRequest, payload: GetAssetsDto) {
        return {
            data: await this.getPortfolio(req.user.id),
        }
    }

    /** Crypto holdings grouped by token, valued at live USD prices. */
    async getPortfolio(userId: string): Promise<{ assets: CryptoPortfolioAsset[]; totalInUsd: number }> {

        // Define Aggregation Pipeline
        const pipeline = [
            // Stage 1: Filter by userId and optional fields
            {
                $match: {
                    userId: { $oid: userId },
                }
            },
            // Stage 2: Group by tokenSymbol and sum balance
            {
                $group: {
                    _id: "$tokenSymbol",
                    tokenName: { $first: "$tokenName" }, // Returns tokenName without including it in group key
                    totalBalance: {
                        $sum: { $toDouble: "$balance" } // Use $toDecimal for higher precision if supported
                    }
                }
            },
            // Stage 3: Project clean result shape
            {
                $project: {
                    _id: 0,
                    tokenSymbol: "$_id",
                    tokenName: 1,
                    balance: { $toString: "$totalBalance" }, // Convert back to string if needed
                }
            }
        ];

        // Execute Pipeline (Mongoose example)
        const result = (await this.prisma.cryptoWalletAsset.aggregateRaw({
            pipeline: pipeline,
        })) as any;

        // Fetch live fiat prices from OpenXSwitch
        const fiatPricesRes = await this.openXSwitchService.getFiatPrices({ baseCurrency: 'USD' }).catch(() => null);
        const livePrices = fiatPricesRes?.data || {};

        const assetsWithUsdBalance: CryptoPortfolioAsset[] = (result ?? []).map((r: any) => {
            const sym = r?.tokenSymbol?.toUpperCase() || 'USD';
            let unitPrice = 0;
            if (livePrices[sym]) {
                unitPrice = Number(livePrices[sym]) || 0;
            } else if (['USDT', 'USDC', 'USD'].includes(sym)) {
                unitPrice = 1;
            }
            const balanceInUsd = String(Number(r.balance || 0) * unitPrice);
            return {
                ...r,
                balanceInUsd,
            };
        });

        return {
            assets: assetsWithUsdBalance,
            totalInUsd: assetsWithUsdBalance.reduce((acc, asset) => acc + Number(asset.balanceInUsd), 0),
        }
    }

    async getWallets(req: AuthRequest, payload: GetWalletsDto) {
        const user = req.user;

        const userId = user.id

        let wallet = await this.prisma.cryptoWallet.findFirst({
            where: {
                userId,
                chain: {
                    equals: payload.chain,
                    mode: "insensitive"
                }
            }
        })

        if (!wallet) {

            wallet = await this.createWallet(user, payload)

        }

        return {
            data: wallet
        }

    }

    async createWallet(user: User, payload: GetWalletsDto) {
        const userId = user?.id;
        const refId = user?.walletRefId;

        const _wallet = await this.openXSwitchLib.createWallet({
            refId: refId,
            blockchain: payload.chain
        })

        const wallet = await this.prisma.cryptoWallet.create({
            data: {
                refId: refId,
                walletId: _wallet.id,
                chain: payload.chain,
                name: _wallet.name,
                isEvmCompatible: _wallet.isEvmCompatible,
                protocol: _wallet.protocol,
                address: _wallet.address,
                userId
            }
        })

        await logUserActivity(this.prisma, {
            userId,
            action: USER_ACTIVITY.CRYPTO_WALLET_CREATED,
            description: `${payload.chain} wallet created (${wallet.address})`,
        });

        return wallet;
    }

    async getWithdrawableAssets(req: AuthRequest) {
        const user = req.user;

        const assets = await this.prisma.cryptoWalletAsset.findMany({
            where: {
                userId: user.id,
                balance: {
                    not: "0",
                },
            },
        });

        // Group by symbol to extract distinct tokens and their blockchains
        const tokensMap = new Map<string, any>();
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
            const isBlockchainAlreadyAdded = token?.blockchains?.find((x: any) => x?.name === asset?.chain);
            if (!isBlockchainAlreadyAdded) {
                token?.blockchains?.push({ name: asset.chain, balance: asset.balance });
            }
        }

        return {
            data: Array.from(tokensMap.values())
        }

    }

    async withdrawAssets(req: AuthRequest, payload: GetWithdrawAssetsDto) {

        const user = req.user;

        const tokenSymbol = payload.token?.toUpperCase();
        const blockchain = payload.chain?.toUpperCase();
        const address = payload.address;
        const amount = payload.amount;
        const idempotencyKey = payload.idempotencyKey;
        const note = payload.note;

        const txExist = await this.prisma.cryptoTransaction.findFirst({
            where: {
                idempotencyKey: {
                    equals: idempotencyKey,
                    mode: "insensitive"
                },
            }
        });

        if (txExist) {
            throw new BadRequestException('Duplicate transaction');
        }

        const wallet = await this.prisma.cryptoWallet.findFirst({
            where: {
                userId: user.id,
                chain: {
                    equals: blockchain,
                    mode: "insensitive"
                },
            }
        });

        if (!wallet) throw new BadRequestException('Wallet not found');

        const whereAsset: Prisma.CryptoWalletAssetWhereInput = {
            cryptoWalletId: wallet.id,
            tokenSymbol: {
                equals: payload.token,
                mode: "insensitive"
            },
            chain: {
                equals: blockchain,
                mode: "insensitive"
            }
        };

        const asset = await this.prisma.cryptoWalletAsset.findFirst({
            where: whereAsset
        });

        if (!asset) {
            throw new BadRequestException('Insufficient balance');
        }

        if (Number(asset.balance) < Number(amount)) {
            throw new BadRequestException('Insufficient balance');
        }

        const tokenName = asset.tokenName;
        let withdrawalReference = '';

        try {

            const txData = await this.openXSwitchLib.withdrawCrypto({
                idempotencyKey,
                walletId: wallet.walletId,
                address: payload.address,
                amount: payload.amount,
                tokenSymbol,
                blockchain: payload.chain
            })

            await this.withdrawalRateLimit.recordSuccessfulWithdrawal(
                user.id,
                'crypto',
            );

            const ticker = `${tokenName}_${blockchain}`;

            const newTxData = {
                reference: txData.refId,
                idempotencyKey: txData.idempotencyKey,

                tokenName: tokenName,
                tokenSymbol: tokenSymbol,
                tokenTicker: ticker,
                blockchain: blockchain,
                protocol: wallet.protocol,
                contractAddress: asset.contractAddress,
                isNative: asset.isNative,
                decimals: asset.decimals,

                fromAddress: wallet.address,
                toAddress: address,
                amount: String(amount),
                hash: txData.txHash,
                note: note,

                environment: txData.environment,
                network: txData.network,
                type: TransactionType.WITHDRAW,

                totalFee: String(txData?.totalFee?.formatted || 0),

                transactionMetaData: txData as any,

                confirmation: "0",

                status: "pending",

                createdAt: new Date(),

                userId: wallet.userId,
                cryptoWalletId: wallet.id,
            }

            await this.prisma.cryptoTransaction.create({
                data: newTxData
            });

            await logUserActivity(this.prisma, {
                userId: wallet.userId,
                action: USER_ACTIVITY.CRYPTO_WITHDRAWAL_REQUESTED,
                description: `Withdrawal of ${amount} ${tokenSymbol} on ${blockchain} to ${address}`,
                meta: { reference: newTxData.reference, hash: newTxData.hash },
            });
            withdrawalReference = newTxData.reference;

        } catch (error: any) {
            const msg = error?.response?.message || error?.message || "Failed to withdraw assets";
            throw new BadRequestException(msg);
        }

        await this.notifications.withdrawCrypto({
            userId: user.id,
            amount: String(amount),
            currency: tokenSymbol,
            network: blockchain,
            address,
            reference: withdrawalReference,
        });

        return {
            data: {}
        }
    }

    async estimateWithdrawFee(req: AuthRequest, payload: EstimateWithdrawFeeDto) {
        const tokenSymbol = payload.token.toUpperCase();
        const amount = Number(payload.amount);
        if (!(amount > 0)) throw new BadRequestException('Amount must be greater than zero');

        const wallet = await this.prisma.cryptoWallet.findFirst({
            where: {
                userId: req.user.id,
                chain: { equals: payload.chain, mode: 'insensitive' },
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
                blockchain: payload.chain,
            });
        } catch (error: any) {
            const msg = error?.message?.message || error?.message || 'Unable to estimate the network fee';
            throw new BadRequestException(typeof msg === 'string' ? msg : 'Unable to estimate the network fee');
        }

        const fee = Number(estimate?.fee) || 0;
        const feeToken = (estimate?.token || tokenSymbol).toUpperCase();
        // The fee is taken out of the amount sent, so the recipient gets less only when it is charged in the same token
        const receiveAmount = feeToken === tokenSymbol ? Math.max(0, amount - fee) : amount;

        return {
            data: {
                token: tokenSymbol,
                chain: payload.chain,
                amount,
                fee,
                feeToken,
                feeInUsd: Number(estimate?.feeInUSD) || 0,
                receiveAmount,
                totalDeduction: amount,
            },
        };
    }

    async getSupportedTokens(payload: GetTokensDto) {

        const result = await this.openXSwitchLib.getSupportTokensWithBlockchain({});

        return {
            data: result
        }

    }

    async getTradeQuote(req: AuthRequest, query: GetTradeQuoteDto) {
        const user = req.user;
        const userProfile = await this.prisma.userProfile.findUnique({
            where: { userId: user.id },
        });

        const currency = (query.currency || userProfile?.defaultCurrency || 'NGN').toUpperCase();
        const amountType = query.amountType || (query.action === 'buy' ? 'fiat' : 'crypto');
        if ((query.action === 'buy' && amountType !== 'fiat') ||
            (query.action === 'sell' && amountType !== 'crypto')) {
            throw new BadRequestException('Quidax buy quotes require a fiat amount and sell quotes require a crypto amount');
        }
        if (!query.network) throw new BadRequestException('Network is required for a Quidax quote');

        const { asset, chain } = await this.tradeableAssetService.assertTradeable(
            query.token,
            query.network,
            query.action,
        );
        const amount = Number(query.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
            throw new BadRequestException('Quote amount must be greater than zero');
        }

        const token = asset.symbol;
        const network = chain.blockchain;
        const action = query.action === 'buy' ? TransactionType.BUY_CRYPTO : TransactionType.SELL_CRYPTO;
        const quoteCutoff = new Date(Date.now() - 10 * 60 * 1000);

        await this.prisma.quidaxRampQuote.deleteMany({
            where: { userId: user.id, createdAt: { lt: quoteCutoff } },
        });

        let walletAddress: string | null = null;

        if (query.action === 'buy') {
            const wallet = await this.prisma.cryptoWallet.findFirst({
                where: {
                    userId: user.id,
                    chain: { equals: network, mode: 'insensitive' },
                },
            }) ?? await this.createWallet(user, { chain: network } as GetWalletsDto);
            walletAddress = wallet.address;
        }

        let quote = await this.prisma.quidaxRampQuote.findFirst({
            where: {
                userId: user.id,
                action,
                token,
                network,
                currency,
                amount: String(amount),
                walletAddress,
                usedAt: null,
                createdAt: { gte: quoteCutoff },
            },
            orderBy: { createdAt: 'desc' },
        });

        if (!quote) {
            const merchantReference = this.getMerchantReference(
                user.id,
                query.action,
                `quote:${randomUUID()}`,
            );
            let quidaxResponse: QuidaxRampResponse;

            if (query.action === 'buy') {
                if (!walletAddress) {
                    throw new BadRequestException('A wallet address is required for a buy quote');
                }
                quidaxResponse = await this.quidaxService.initiateBuy({
                    amount,
                    currency,
                    token,
                    network,
                    walletAddress,
                    merchantReference,
                }, user);
            } else {
                quidaxResponse = await this.quidaxService.initiateSell({
                    amount,
                    currency,
                    token,
                    network,
                    merchantReference,
                }, user);
            }

            quote = await this.storeQuidaxQuote({
                userId: user.id,
                action,
                token,
                network,
                currency,
                amount: String(amount),
                walletAddress,
                response: quidaxResponse,
            });
        }

        const isBuy = query.action === 'buy';
        const fiatAmount = Number(isBuy ? quote.fromAmount : quote.toAmount);
        const cryptoAmount = Number(isBuy ? quote.toAmount : quote.fromAmount);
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
                netReceived: isBuy ? cryptoAmount : fiatAmount,
                merchantReference: quote.merchantReference,
            },
        };
    }

    async getTradeRates(req: AuthRequest, query: GetTradeRatesDto) {
        const user = req.user;
        const userProfile = await this.prisma.userProfile.findUnique({
            where: { userId: user.id },
        });

        const currency = (query.currency || userProfile?.defaultCurrency || 'NGN').toUpperCase();
        const rate = await this.exchangeRateService.getRate(currency);
        const { cryptoBuyFeePercent, cryptoSellFeePercent } = req.platformSettings;

        return {
            data: {
                ...rate,
                buy: applyPlatformFeeToRate(rate.buy, cryptoBuyFeePercent, 'buy'),
                sell: applyPlatformFeeToRate(rate.sell, cryptoSellFeePercent, 'sell'),
            }
        };
    }

    async buyCrypto(req: AuthRequest, payload: BuyCryptoDto) {

        const { user } = req;
        const userId = user.id;
        const userProfile = user.profile;

        if (!userProfile) throw new BadRequestException('User not found');

        const { asset, chain } = await this.tradeableAssetService.assertTradeable(payload.token, payload.network, 'buy');
        const token = asset.symbol;
        const network = chain.blockchain;

        const currency = (userProfile.defaultCurrency || 'NGN').toUpperCase();

        const { cryptoBuyMin, cryptoBuyMax } = req.platformSettings;

        this.assertWithinLimit(payload.amount, cryptoBuyMin, cryptoBuyMax, currency);

        const wallet = await this.prisma.cryptoWallet.findFirst({
            where: {
                userId,
                chain: { equals: network, mode: 'insensitive' }
            }
        }) ?? await this.createWallet(user, { chain: network } as GetWalletsDto);
        const walletAddress = payload.walletAddress || wallet.address;

        const idempotencyReference = this.getMerchantReference(userId, 'buy', payload.idempotencyKey);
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

        let quote = await this.findRecentQuidaxQuote(
            userId,
            TransactionType.BUY_CRYPTO,
            token,
            network,
            currency,
            String(payload.amount),
            walletAddress,
        );
        let quidaxResponse: QuidaxRampResponse;
        if (quote) {
            quidaxResponse = this.toQuidaxRampResponse(quote);
        } else {
            quidaxResponse = await this.quidaxService.initiateBuy({
                amount: payload.amount,
                currency,
                token,
                network,
                walletAddress,
                merchantReference: idempotencyReference,
            }, user);
            quote = await this.storeQuidaxQuote({
                userId,
                action: TransactionType.BUY_CRYPTO,
                token,
                network,
                currency,
                amount: String(payload.amount),
                walletAddress,
                response: quidaxResponse,
            });
        }
        const transaction = quidaxResponse.data;
        const confirmation = await this.quidaxService.confirmBuy(transaction.merchant_reference);
        const confirmationJson = this.toOnRampConfirmationJson(confirmation.data);
        const bankInfo: Prisma.InputJsonObject = {
            accountName: confirmation.data.account_name,
            accountNumber: confirmation.data.account_number,
            name: confirmation.data.bank_name,
            amountExpected: confirmation.data.amount_expected,
            reference: confirmation.data.reference,
        };

        const newTradeData: Prisma.CryptoTradeTransactionCreateInput = {
            reference: transaction.reference,
            transactionGroupReference: idempotencyReference,
            sequenceId: transaction.merchant_reference,
            transactionId: transaction.public_id,
            provider: 'QUIDAX',
            type: TransactionType.BUY_CRYPTO,
            status: 'PENDING',
            fiatAmount: confirmation.data.amount || transaction.from_amount,
            fiatCurrency: transaction.from_currency.toUpperCase(),
            fee: confirmation.data.processor_fee || '0',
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

        const trade = await this.prisma.cryptoTradeTransaction.create({
            data: newTradeData
        });
        if (quote) {
            await this.prisma.quidaxRampQuote.update({
                where: { id: quote.id },
                data: { usedAt: new Date() },
            });
        }

        await logUserActivity(this.prisma, {
            userId,
            action: USER_ACTIVITY.CRYPTO_BUY_PLACED,
            description: `Buy order for ${trade.cryptoAmount} ${token} on ${network} (${trade.fiatAmount} ${trade.fiatCurrency})`,
            meta: { reference: trade.reference },
        });

        await this.notifications.buyCryptoNotiification({
            userId,
            fiatAmount: trade.fiatAmount,
            fiatCurrency: trade.fiatCurrency,
            cryptoAmount: trade.cryptoAmount,
            cryptoCurrency: trade.cryptoCurrency,
            cryptoNetwork: trade.cryptoNetwork,
            reference: trade.reference,
        });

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

    async sellCrypto(req: AuthRequest, payload: SellCryptoDto) {
        const user = req.user;
        const userId = user.id;
        const userProfile = user.profile;

        if (!userProfile) throw new BadRequestException('User not found');

        const { asset, chain } = await this.tradeableAssetService.assertTradeable(payload.token, payload.network, 'sell');
        const token = asset.symbol;

        const network = chain.blockchain;
        const currency = (userProfile.defaultCurrency || 'NGN').toUpperCase();

        const { cryptoSellMin, cryptoSellMax } = req.platformSettings;

        const fiatPricesRes = await this.openXSwitchService.getFiatPrices({ baseCurrency: 'USD', coins: token }).catch(() => null);
        const tokenUsdPrice = Number(fiatPricesRes?.data?.[token] || 1);

        this.assertWithinLimit(payload.amount * tokenUsdPrice, cryptoSellMin, cryptoSellMax, 'USD');

        const wallet = await this.prisma.cryptoWallet.findFirst({
            where: {
                userId: user.id,
                chain: {
                    equals: payload.network,
                    mode: "insensitive"
                }
            }
        });

        if (!wallet) throw new BadRequestException('User does not have a wallet for this network');

        const heldAsset = await this.prisma.cryptoWalletAsset.findFirst({
            where: {
                userId: user.id,
                tokenSymbol: { equals: token, mode: 'insensitive' },
                chain: { equals: payload.network, mode: 'insensitive' },
            },
        });

        if (!heldAsset || Number(heldAsset.balance) < payload.amount) {
            throw new BadRequestException('Insufficient balance');
        }

        const walletAddress = wallet.address;
        const idempotencyReference = this.getMerchantReference(userId, 'sell', payload.idempotencyKey);
        const existingTrade = await this.prisma.cryptoTradeTransaction.findFirst({
            where: {
                userId,
                type: TransactionType.SELL_CRYPTO,
                transactionGroupReference: idempotencyReference,
            },
        });
        if (existingTrade) {
            return {
                message: 'Sell crypto initiated successfully',
                data: this.toTradeResponse(existingTrade),
            };
        }

        const payoutAccount = await this.prisma.payoutAccount.findFirst({
            where: {
                userId,
                status: GenericStatus.ACTIVE,
                methodType: PaymentMethodType.BANK_TRANSFER,
                isVerified: true,
                OR: [
                    { currencyCode: { equals: currency, mode: 'insensitive' } },
                    { currencyCode: null },
                ],
            },
            orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
        });
        if (!payoutAccount?.bankName || !payoutAccount.accountNumber) {
            throw new BadRequestException('Add a Nigerian bank payout account before selling crypto');
        }

        const bankCode = await this.quidaxService.resolveBankCode(
            payoutAccount.bankName,
            payoutAccount.bankCode,
        );
        let quote = await this.findRecentQuidaxQuote(
            userId,
            TransactionType.SELL_CRYPTO,
            token,
            network,
            currency,
            String(payload.amount),
            null,
        );
        let quidaxResponse: QuidaxRampResponse;
        if (quote) {
            quidaxResponse = this.toQuidaxRampResponse(quote);
        } else {
            quidaxResponse = await this.quidaxService.initiateSell({
                amount: payload.amount,
                currency,
                token,
                network,
                merchantReference: idempotencyReference,
            }, user);
            quote = await this.storeQuidaxQuote({
                userId,
                action: TransactionType.SELL_CRYPTO,
                token,
                network,
                currency,
                amount: String(payload.amount),
                walletAddress: null,
                response: quidaxResponse,
            });
        }
        const transaction = quidaxResponse.data;
        const payoutResponse = await this.quidaxService.addOffRampBankAccount(
            transaction.merchant_reference,
            bankCode,
            payoutAccount.accountNumber,
        );
        const confirmation = await this.quidaxService.confirmSell(transaction.merchant_reference);
        const confirmationJson = this.toOffRampConfirmationJson(confirmation.data);

        const newTradeData: Prisma.CryptoTradeTransactionCreateInput = {
            reference: transaction.reference,
            transactionGroupReference: idempotencyReference,
            sequenceId: transaction.merchant_reference,
            transactionId: transaction.public_id,
            provider: 'QUIDAX',
            type: TransactionType.SELL_CRYPTO,
            status: 'PENDING',
            fiatAmount: transaction.to_amount,
            fiatCurrency: transaction.to_currency.toUpperCase(),
            fee: '0',
            totalFeeUSD: '0',
            networkFee: '0',
            networkFeeUSD: '0',
            platformFee: '0',
            platformFeeUSD: '0',
            cryptoAmount: transaction.from_amount,
            cryptoCurrency: transaction.from_currency.toUpperCase(),
            cryptoNetwork: network?.toUpperCase(),
            walletAddress,
            settlementAddress: confirmation.data.address,
            paymentMethod: PaymentMethodType.BANK_TRANSFER,
            bankInfo: this.toPayoutAccountJson(payoutResponse.data),
            settlementInfo: {
                ...this.toQuidaxTransactionJson(transaction),
                address: confirmation.data.address,
                network: confirmation.data.network,
                tag: confirmation.data.tag,
                currency: confirmation.data.currency,
                addressStatus: confirmation.data.status,
            },
            cryptoResponse: confirmationJson,
            tradeResponse: {
                initiate: this.toQuidaxResponseJson(quidaxResponse),
                bankAccount: this.toPayoutAccountJson(payoutResponse.data),
                confirm: confirmationJson,
            },
            user: { connect: { id: userId } },
        };

        const trade = await this.prisma.cryptoTradeTransaction.create({
            data: newTradeData
        });
        if (quote) {
            await this.prisma.quidaxRampQuote.update({
                where: { id: quote.id },
                data: { usedAt: new Date() },
            });
        }

        await logUserActivity(this.prisma, {
            userId,
            action: USER_ACTIVITY.CRYPTO_SELL_PLACED,
            description: `Sell order for ${trade.cryptoAmount} ${token} on ${trade.cryptoNetwork} (${trade.fiatAmount} ${trade.fiatCurrency})`,
            meta: { reference: trade.reference },
        });

        return {
            message: 'Sell crypto initiated successfully',
            data: {
                ...this.toTradeResponse(trade),
                settlementAddress: confirmation.data.address,
                settlementNetwork: confirmation.data.network,
                destinationTag: confirmation.data.tag,
                cryptoCurrency: confirmation.data.currency.toUpperCase(),
            },
        };
    }

    private getMerchantReference(userId: string, type: 'buy' | 'sell', idempotencyKey: string): string {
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
                blockchainFee: transaction.blockchain_fee,
            },
        });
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
                from_amount: quote.fromAmount,
                to_amount: quote.toAmount,
                status: quote.status,
                ...(quote.blockchainFee === null
                    ? {}
                    : { blockchain_fee: quote.blockchainFee }),
            },
        };
    }

    private toQuidaxTransactionJson(transaction: QuidaxRampTransaction): Prisma.InputJsonObject {
        return {
            public_id: transaction.public_id,
            reference: transaction.reference,
            merchant_reference: transaction.merchant_reference,
            from_currency: transaction.from_currency,
            to_currency: transaction.to_currency,
            from_amount: transaction.from_amount,
            to_amount: transaction.to_amount,
            status: transaction.status,
            ...(transaction.network === undefined ? {} : { network: transaction.network }),
            ...(transaction.blockchain_fee === undefined ? {} : { blockchain_fee: transaction.blockchain_fee }),
            ...(transaction.created_at === undefined ? {} : { created_at: transaction.created_at }),
            ...(transaction.updated_at === undefined ? {} : { updated_at: transaction.updated_at }),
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

    private toPayoutAccountJson(account: QuidaxPayoutAccount): Prisma.InputJsonObject {
        return {
            public_id: account.public_id,
            metadata: {
                account_number: account.metadata.account_number,
                bank_code: account.metadata.bank_code,
                account_name: account.metadata.account_name,
            },
            status: account.status,
            ...(account.created_at === undefined ? {} : { created_at: account.created_at }),
            ...(account.updated_at === undefined ? {} : { updated_at: account.updated_at }),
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

    private toQuidaxResponseJson(response: QuidaxRampResponse): Prisma.InputJsonObject {
        return {
            status: response.status,
            message: response.message,
            data: this.toQuidaxTransactionJson(response.data),
        };
    }

    private assertWithinLimit(value: number, min: number, max: number, unit: string) {
        const _value = Math.round(value);
        if (_value >= min && _value <= max) return;

        throw new BadRequestException(
            `Amount must be between ${min.toLocaleString()} ${unit} and ${max.toLocaleString()} ${unit}.`,
        );
    }

    private toTradeResponse(trade: CryptoTradeTransaction) {
        return {
            reference: trade.reference,
            type: trade.type,
            status: trade.status,
            fiatAmount: trade.fiatAmount,
            fiatCurrency: trade.fiatCurrency,
            fee: trade.fee,
            cryptoAmount: trade.cryptoAmount,
            cryptoCurrency: trade.cryptoCurrency,
            cryptoNetwork: trade.cryptoNetwork,
            rate: trade.rate,
            createdAt: trade.createdAt,
            bankInfo: trade.bankInfo,
            settlementAddress: trade.settlementAddress,
            settlementInfo: trade.settlementInfo,
        };
    }

    private getPeriodStartDate(period?: string): Date | null {
        if (!period || period === 'all') return null;
        const now = new Date();
        if (period === 'week') {
            const start = new Date(now);
            const day = start.getDay();
            const daysSinceMonday = day === 0 ? 6 : day - 1;
            start.setDate(start.getDate() - daysSinceMonday);
            start.setHours(0, 0, 0, 0);
            return start;
        }
        if (period === 'month') {
            return new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0);
        }
        if (period === 'year') {
            return new Date(now.getFullYear(), 0, 1, 0, 0, 0);
        }
        return null;
    }

    async getTransactions(req: AuthRequest, query: CryptoTransactionHistoryQueryDto = {}) {
        const userId = req.user.id;
        const limit = Math.min(query.limit ?? 10, 100);

        const where: Prisma.CryptoTransactionWhereInput = { userId };

        const periodStart = this.getPeriodStartDate(query.period);
        if (periodStart) {
            where.createdAt = { gte: periodStart };
        }

        if (query.type) {
            where.type = query.type.toUpperCase() as any;
        }

        if (query.status && query.status !== 'all') {
            const s = query.status.toLowerCase();
            if (s === 'completed') {
                where.status = { in: ['completed', 'complete', 'success', 'confirmed', 'SUCCESS'] };
            } else if (s === 'processing') {
                where.status = { in: ['processing', 'in_progress'] };
            } else if (s === 'failed') {
                where.status = { in: ['failed', 'failure', 'cancelled', 'rejected'] };
            } else {
                where.status = { equals: query.status, mode: 'insensitive' };
            }
        }

        if (query.blockchain) {
            where.blockchain = {
                equals: query.blockchain,
                mode: 'insensitive',
            };
        }

        if (query.tokenSymbol) {
            where.tokenSymbol = {
                equals: query.tokenSymbol,
                mode: 'insensitive',
            };
        }

        if (query.search?.trim()) {
            const q = query.search.trim();
            where.OR = [
                { reference: { contains: q, mode: 'insensitive' } },
                { tokenSymbol: { contains: q, mode: 'insensitive' } },
                { tokenName: { contains: q, mode: 'insensitive' } },
                { blockchain: { contains: q, mode: 'insensitive' } },
                { fromAddress: { contains: q, mode: 'insensitive' } },
                { toAddress: { contains: q, mode: 'insensitive' } },
                { hash: { contains: q, mode: 'insensitive' } },
                { note: { contains: q, mode: 'insensitive' } },
            ];
        }

        const page = Math.max(1, Number(query.page) || 1);
        const skip = (page - 1) * limit;

        const [transactions, total, allPeriodTxs] = await Promise.all([
            this.prisma.cryptoTransaction.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                take: limit,
                skip,
            }),
            this.prisma.cryptoTransaction.count({ where }),
            this.prisma.cryptoTransaction.findMany({
                where: {
                    userId,
                    ...(periodStart ? { createdAt: { gte: periodStart } } : {}),
                },
                select: {
                    amount: true,
                    type: true,
                    status: true,
                },
            }),
        ]);

        let totalSent = 0;
        let totalReceived = 0;
        for (const tx of allPeriodTxs) {
            const amt = Math.abs(parseFloat(tx.amount || '0')) || 0;
            const isOutgoing =
                tx.type === TransactionType.WITHDRAW ||
                tx.type === TransactionType.SEND ||
                tx.type === TransactionType.SELL_CRYPTO;
            if (isOutgoing) {
                totalSent += amt;
            } else {
                totalReceived += amt;
            }
        }

        const items = transactions.map((tx) =>
            formatCryptoTransactionHistoryItem(tx),
        );

        return {
            data: {
                items,
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit),
                analytics: {
                    totalSent,
                    totalReceived,
                    netFlow: totalReceived - totalSent,
                    txCount: allPeriodTxs.length,
                },
            },
        };
    }

    async getTransactionByReference(req: AuthRequest, reference: string) {
        const userId = req.user.id;
        const transaction = await this.prisma.cryptoTransaction.findFirst({
            where: { userId, reference },
        });

        if (!transaction) {
            throw new NotFoundException('Crypto transaction not found');
        }

        return {
            data: formatCryptoTransactionHistoryItem(transaction),
        };
    }

    async getTradeTransactions(req: AuthRequest, query: { type?: string; status?: string; period?: string; search?: string; limit?: number; page?: number } = {}) {
        const userId = req.user.id;
        const limit = Math.min(query.limit ?? 10, 100);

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
            if (Object.values(TransactionStatus).includes(s as any)) {
                where.status = s as TransactionStatus;
            }
        }

        if (query.search?.trim()) {
            const q = query.search.trim();
            where.OR = [
                { reference: { contains: q, mode: 'insensitive' } },
                { cryptoCurrency: { contains: q, mode: 'insensitive' } },
                { fiatCurrency: { contains: q, mode: 'insensitive' } },
                { walletAddress: { contains: q, mode: 'insensitive' } },
            ];
        }

        const page = Math.max(1, Number(query.page) || 1);
        const skip = (page - 1) * limit;

        const [trades, total, periodTrades] = await Promise.all([
            this.prisma.cryptoTradeTransaction.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                take: limit,
                skip,
            }),
            this.prisma.cryptoTradeTransaction.count({ where }),
            this.prisma.cryptoTradeTransaction.findMany({
                where: {
                    userId,
                    ...(periodStart ? { createdAt: { gte: periodStart } } : {}),
                },
                select: {
                    type: true,
                    fiatAmount: true,
                },
            }),
        ]);

        let totalSent = 0;
        let totalReceived = 0;
        for (const trade of periodTrades) {
            const amount = Math.abs(parseFloat(trade.fiatAmount || '0')) || 0;
            if (trade.type === TransactionType.BUY_CRYPTO) {
                totalSent += amount;
            } else if (trade.type === TransactionType.SELL_CRYPTO) {
                totalReceived += amount;
            }
        }

        const items = trades.map((trade) => ({
            id: trade.id,
            refId: trade.reference,
            reference: trade.reference,
            type: trade.type === TransactionType.BUY_CRYPTO ? 'buy' : 'sell',
            txType: trade.type === TransactionType.BUY_CRYPTO ? 'incoming' : 'outgoing',
            icon: trade.type === TransactionType.BUY_CRYPTO ? 'buy' : 'sell',
            title: trade.type === TransactionType.BUY_CRYPTO ? `Bought ${trade.cryptoCurrency}` : `Sold ${trade.cryptoCurrency}`,
            sub: `${trade.cryptoAmount} ${trade.cryptoCurrency} @ ${trade.fiatCurrency} ${trade.rate}`,
            status: trade.status.toLowerCase(),
            statusLabel: trade.status,
            amount: trade.cryptoAmount,
            amountLocal: trade.fiatAmount,
            totalAmount: trade.fiatAmount,
            fee: trade.fee,
            direction: trade.type === TransactionType.BUY_CRYPTO ? 'credit' : 'debit',
            currency: trade.cryptoCurrency,
            symbol: trade.cryptoCurrency,
            tokenSymbol: trade.cryptoCurrency,
            tokenName: trade.cryptoCurrency,
            blockchain: trade.cryptoNetwork,
            network: trade.cryptoNetwork,
            fromAddress: trade.type === TransactionType.BUY_CRYPTO ? trade.walletAddress : trade.settlementAddress,
            toAddress: trade.type === TransactionType.BUY_CRYPTO ? trade.walletAddress : trade.settlementAddress,
            formattedAmount: `${trade.type === TransactionType.BUY_CRYPTO ? '+' : '-'}${trade.cryptoAmount} ${trade.cryptoCurrency}`,
            date: trade.createdAt.toISOString().split('T')[0],
            time: trade.createdAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            createdAt: trade.createdAt.toISOString(),
            rate: trade.rate,
            cryptoUsdPrice: trade.cryptoUsdPrice,
            fiatCurrency: trade.fiatCurrency,
            fiatAmount: trade.fiatAmount,
            cryptoAmount: trade.cryptoAmount,
            cryptoCurrency: trade.cryptoCurrency,
        }));

        return {
            data: {
                items,
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit),
                analytics: {
                    totalSent,
                    totalReceived,
                    netFlow: totalReceived - totalSent,
                    txCount: periodTrades.length,
                },
            },
        };
    }

}
