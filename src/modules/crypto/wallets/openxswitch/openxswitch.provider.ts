import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, WalletProviderId } from '@prisma/client';
import {
  isDefiniteRefusal,
  ProviderRejectedException,
} from '../../../../common/errors/provider-rejected.exception';
import { parseDecimal } from '../../../../utils/decimal.util';
import { redactForLog } from '../../../../utils/text.util';
import { WALLET_PROVIDER_NAMES } from '../../lib/wallet-provider-keys';
import type {
  CreateAddressRequest,
  CreatedAddress,
  EstimateSendQuery,
  FindSendQuery,
  IncomingPage,
  ListIncomingQuery,
  SendEstimate,
  SendLookup,
  SendOrder,
  SendResult,
  TokenBalance,
  TokenBalanceQuery,
  WalletProvider,
  WalletTransaction,
  WebhookNotice,
} from '../wallet-provider';
import { OpenXSwitchChains } from './openxswitch-chains';
import { OpenXSwitchClient } from './openxswitch-client';
import {
  createdAtOf,
  parseApiTokenBalances,
  parseApiTransaction,
} from './openxswitch-transaction';

const INCOMING_PAGE_LIMIT = 100;

/** OpenXSwitch as a wallet company: every request, answer and error of its API is read here and in this folder only. */
@Injectable()
export class OpenXSwitchProvider implements WalletProvider {
  readonly id = WalletProviderId.OPENXSWITCH;
  readonly name = WALLET_PROVIDER_NAMES[WalletProviderId.OPENXSWITCH];

  constructor(
    private readonly client: OpenXSwitchClient,
    readonly chains: OpenXSwitchChains,
  ) {}

  accountRef(): Promise<string> {
    return this.client.accountFingerprint();
  }

  async createAddress(request: CreateAddressRequest): Promise<CreatedAddress> {
    const made = await this.client.createWallet({
      refId: request.refId,
      blockchain: request.chain,
      idempotencyKey: request.idempotencyKey,
    });
    return {
      walletId: made.id,
      address: made.address,
      name: made.name,
      protocol: made.protocol,
      isEvmCompatible: made.isEvmCompatible,
    };
  }

  async tokenBalances(query: TokenBalanceQuery): Promise<TokenBalance[]> {
    return parseApiTokenBalances(
      await this.client.getWalletTokenBalances({
        walletId: query.walletId,
        token: query.token,
        blockchain: query.chain,
      }),
    );
  }

  /** OpenXSwitch takes its fee out of the amount sent. */
  async estimateSend(query: EstimateSendQuery): Promise<SendEstimate> {
    try {
      const estimate = await this.client.estimateWithdrawFee({
        walletId: query.walletId,
        amount: query.amount,
        address: query.address,
        tokenSymbol: query.token,
        blockchain: query.chain,
      });
      return {
        kind: 'estimate',
        bearer: 'recipient',
        fee: estimate?.fee ?? null,
        feeInUsd: estimate?.feeInUSD ?? null,
        feeToken: estimate?.token ?? null,
      };
    } catch (error: unknown) {
      return { kind: 'unavailable', reason: errorText(error), error };
    }
  }

  async send(order: SendOrder): Promise<SendResult> {
    try {
      const tx = await this.client.withdrawCrypto({
        idempotencyKey: order.idempotencyKey,
        refId: order.refId,
        providerAccount: order.accountRef,
        walletId: order.walletId,
        address: order.address,
        amount: order.amount,
        tokenSymbol: order.token,
        blockchain: order.chain,
      });
      return {
        kind: 'accepted',
        transactionId: tx.id,
        hash: tx.txHash,
        environment: tx.environment,
        network: tx.network,
        fee: parseDecimal(tx.totalFee?.formatted),
        // JSON straight from the response body.
        raw: { ...tx } as unknown as Prisma.InputJsonObject,
      };
    } catch (error: unknown) {
      const refusal = withdrawalRefusal(error);
      return refusal
        ? { kind: 'refused', refusal, error }
        : { kind: 'unclear', error };
    }
  }

  /**
   * By OpenXSwitch's id when we have it; otherwise by our reference (sent as refId), keeping only the transaction whose
   * idempotencyKey is ours. A transaction for another wallet, token or direction is never ours: by id it is `foreign`, in
   * a list it makes the answer unclear (never `none`: the list was not empty).
   */
  async findSend(query: FindSendQuery): Promise<SendLookup> {
    const isOurs = (tx: WalletTransaction) =>
      tx.outgoing &&
      tx.tokenSymbol.toUpperCase() === query.token.toUpperCase() &&
      (tx.walletId === null || tx.walletId === query.walletId) &&
      (tx.idempotencyKey === query.idempotencyKey ||
        (query.transactionId !== null && tx.id === query.transactionId));

    try {
      if (query.transactionId) {
        const transaction = await this.fetchTransaction(query.transactionId);
        if (!transaction) {
          return { kind: 'unclear', reason: 'unreadable-transaction' };
        }
        return isOurs(transaction)
          ? { kind: 'found', transaction }
          : { kind: 'foreign' };
      }

      // "No record" is an account's word, so the keys must be one account's from before the question to after the answer.
      const accountRef = await this.accountRef();
      const listed: unknown = await this.client.listOutgoingTransactionsByRef({
        walletId: query.walletId,
        refId: query.refId,
      });
      if (!Array.isArray(listed)) {
        return { kind: 'unclear', reason: 'list-has-no-data-array' };
      }
      if (listed.length === 0) {
        return (await this.accountRef()) === accountRef
          ? { kind: 'none', accountRef }
          : { kind: 'unclear', reason: 'keys-changed-during-lookup' };
      }

      const ours = listed
        .map(parseApiTransaction)
        .filter((tx): tx is WalletTransaction => tx !== null && isOurs(tx));
      if (ours.length === 1) return { kind: 'found', transaction: ours[0] };
      return {
        kind: 'unclear',
        reason: `${listed.length}-listed-${ours.length}-ours`,
      };
    } catch (error) {
      return {
        kind: 'unclear',
        reason: `lookup-error:${redactForLog(error).replace(/\s+/g, '-')}`,
      };
    }
  }

  async fetchTransaction(
    providerTransactionId: string,
  ): Promise<WalletTransaction | null> {
    return parseApiTransaction(
      await this.client.getTransaction(providerTransactionId),
    );
  }

  /** The body is { requestId, method, params }; only params.id is read from params. */
  readWebhook(body: unknown): WebhookNotice {
    const root = asRecord(body);
    const params = asRecord(root?.params);
    const method = typeof root?.method === 'string' ? root.method.trim() : '';
    if (!method || !params) {
      throw new BadRequestException(
        'Invalid webhook payload — body must include method and params',
      );
    }
    if (!/^wallets:(deposit|withdraw)\./.test(method)) {
      return { kind: 'ignored', event: method };
    }
    const { id } = params;
    const transactionId =
      typeof id === 'number'
        ? String(id)
        : typeof id === 'string'
          ? id.trim()
          : '';
    if (!transactionId) {
      throw new BadRequestException('Invalid webhook payload: id');
    }
    return { kind: 'transaction', transactionId };
  }

  /**
   * GET /v2/transactions/list has no time filter, so pages are read newest first until one holds only transactions older
   * than `since`. An undated item never ends the reading, so it costs requests and not deposits. Throws on a body that is
   * not a page, or is another page than the one asked for.
   */
  async listIncoming({
    since,
    cursor,
  }: ListIncomingQuery): Promise<IncomingPage> {
    const pageNo = cursor === null ? 1 : Number(cursor);
    const body = asRecord(
      await this.client.listIncomingTransactions({
        pageNo,
        pageLimit: INCOMING_PAGE_LIMIT,
      }),
    );
    const items: unknown = body?.data;
    if (!Array.isArray(items)) {
      throw new Error('OpenXSwitch returned no incoming transactions list');
    }
    if (body?.pageNo !== undefined && Number(body.pageNo) !== pageNo) {
      throw new Error(
        `OpenXSwitch answered another page when asked for page ${pageNo}`,
      );
    }
    const transactions: WalletTransaction[] = [];
    let unreadable = 0;
    let reachedOlder = items.length > 0;
    for (const item of items as unknown[]) {
      const createdAt = createdAtOf(item);
      const isOlder = createdAt !== null && createdAt < since;
      if (!isOlder) reachedOlder = false;
      const transaction = parseApiTransaction(item);
      if (!transaction) unreadable += 1;
      else if (!isOlder && !transaction.outgoing)
        transactions.push(transaction);
    }
    // The end is an empty page: no page count or size it reports is trusted to end a search for missed money.
    const isLast = items.length === 0 || reachedOlder;
    return {
      transactions,
      unreadable,
      next: isLast ? null : String(pageNo + 1),
    };
  }
}

/** HttpClient rejects with { status, message }, where message is the response body, or a text when there was none. */
function errorParts(error: unknown): { status?: number; message?: unknown } {
  return asRecord(error) ?? {};
}

/** The error to show when OpenXSwitch definitely refused the withdrawal; null when the result is unclear. */
function withdrawalRefusal(error: unknown): ProviderRejectedException | null {
  if (error instanceof ProviderRejectedException) return error;

  const { status, message: body } = errorParts(error);
  const isProviderAnswer = typeof body === 'object' && body !== null;
  if (!isDefiniteRefusal(status) || (!isProviderAnswer && status !== 429)) {
    return null;
  }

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

/** OpenXSwitch's own words in an error, or null. */
function errorText(error: unknown): string | null {
  const { message } = errorParts(error);
  const text = asRecord(message)?.message ?? message;
  return typeof text === 'string' && text ? text : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
