import { Injectable, Logger } from '@nestjs/common';
import axios, { type AxiosInstance } from 'axios';
import { setTimeout as sleep } from 'node:timers/promises';
import { yellowCardServerEnvironment } from '../../config/env.config';
import { ApiKeyService } from '../api-key/api-key.service';
import {
  readAccount,
  readBankAccount,
  readChannels,
  readCryptoChannels,
  readError,
  readFeeConfig,
  readMomoAccount,
  readNetworks,
  readQuote,
  readRates,
  readReceiveOrder,
  readSendOrder,
  UnreadableAnswer,
} from './yellowcard-answers';
import {
  resolveYellowCardConnection,
  type YellowCardConnection,
  type YellowCardEnvironment,
  type YellowCardProblem,
  YellowCardUnavailableException,
} from './yellowcard-environment';
import { CAN_READ_EXACT_JSON, parseExactJson } from './yellowcard-json';
import {
  bankAccountBody,
  feeConfigBody,
  InvalidInput,
  momoAccountBody,
  query,
  quoteBody,
  receiveBody,
  sendBody,
} from './yellowcard-requests';
import { yellowCardHeaders } from './yellowcard-signature';
import {
  type AccountBalance,
  type ActionResult,
  type Channel,
  type CryptoChannel,
  type FeeConfig,
  type FeeConfigInput,
  type LookupResult,
  type Network,
  type OrderId,
  type PlaceResult,
  type Quote,
  type QuoteInput,
  type Rate,
  type ReadResult,
  type ReceiveInput,
  type ReceiveOrder,
  type Refusal,
  type ResolvedBankAccount,
  type ResolvedMomoAccount,
  type SendInput,
  type SendOrder,
  type SequenceId,
  type Unclear,
  type UnclearReason,
  YELLOW_CARD_ERROR_STATUS,
  type YellowCardErrorCode,
} from './yellowcard.types';

/** Whole-call limits, from connecting to the last byte of the answer. */
const READ_TIMEOUT_MS = 10_000;
const ORDER_TIMEOUT_MS = 30_000;
/** Waits before the second and third try of a read. Order calls are never tried again. */
const READ_RETRY_DELAYS_MS = [250, 1_000] as const;
/** The channel and network lists are the largest answers. */
const MAX_ANSWER_BYTES = 10 * 1024 * 1024;

/**
 * The codes that are a definite "no" per kind of call, from docs/errors-api and the reference page of each call. Only
 * these, each with its documented HTTP status, count as one: anything else leaves the outcome open.
 */
const REFUSES_ANY = ['AuthenticationError', 'PermissionError'] as const;
const REFUSES_READ: readonly YellowCardErrorCode[] = [
  ...REFUSES_ANY,
  'ValidationError',
  // A quote answers with the next two: the first for an amount (too small after fees), the second for the rest.
  'PaymentValidationError',
  'WidgetQuoteValidationError',
  'InvalidRequestBody',
  'InvalidPhoneNumberFormat',
  'ResolveAccountError',
];
const REFUSES_PLACE: readonly YellowCardErrorCode[] = [
  ...REFUSES_ANY,
  'ValidationError',
  'PaymentValidationError',
  'InvalidPhoneNumberFormat',
];
const REFUSES_ACTION: readonly YellowCardErrorCode[] = [
  ...REFUSES_ANY,
  'ValidationError',
  'PaymentValidationError',
  'PaymentExpired',
  'PaymentInvalidState',
  'PaymentNotFound',
  'CollectionNotFoundError',
];
/** docs/errors-api names the first two; the reference pages of the lookups show the third. */
const NOT_FOUND: readonly YellowCardErrorCode[] = [
  'PaymentNotFound',
  'CollectionNotFoundError',
  'NotFoundError',
];

/**
 * A repeated sequenceId answers 400 PaymentValidationError, "sequenceId already used", whatever the body (sandbox,
 * 2026-12-13): the same code as "nothing was placed, the body is wrong". So a refusal that mentions one means an order
 * exists, which is the opposite of "nothing exists". Wider than the exact words, which are not documented.
 */
const SPEAKS_OF_A_DUPLICATE = /sequence[\s_-]*id|duplicate|already/i;

interface Call {
  method: 'GET' | 'POST';
  /** Without the query string; ids in it come from SequenceId and OrderId, which are path-safe. */
  path: string;
  query?: string;
  /** Built only when the call is made, so an invalid input is refused before anything is sent. */
  body?: () => object;
  /** For the logs: the route, and our or Yellow Card's id of the order. Never anything else. */
  label: string;
}

type Answer =
  | { kind: 'success'; body: unknown; httpStatus: number }
  | {
      kind: 'error';
      code: YellowCardErrorCode;
      message: string;
      httpStatus: number;
    }
  | Unclear;

type Outcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'error'; code: YellowCardErrorCode }
  | { kind: 'invalid'; field: string }
  | Unclear;

const unclear = (
  reason: UnclearReason,
  httpStatus: number | null = null,
): Unclear => ({ kind: 'unclear', reason, httpStatus });

/**
 * Yellow Card's HTTP API (YC2, docs-yellowcard-design.md sections 2.1, 4 and 9.5). No customer route uses the order
 * methods yet.
 *
 * - Every method returns a result; none throws for anything Yellow Card does. The one exception thrown is
 *   YellowCardUnavailableException (503), always before anything is sent: no agreed environment, or no keys.
 * - Reads are tried up to three times. Placing, accepting, denying, cancelling and refunding are sent once, ever.
 * - No method is for use inside a database transaction.
 * - Logs hold the route, the order's id, the HTTP status and a documented error code. Never a key, a signature, a
 *   request, an answer or Yellow Card's own text.
 */
@Injectable()
export class YellowCardService {
  private readonly logger = new Logger(YellowCardService.name);
  /** axios, not HttpClient: that one parses numbers into doubles and logs the provider's text. */
  private readonly http: AxiosInstance = axios.create({
    responseType: 'text',
    // The text as it came: the exact digits of the amounts are read from it.
    transformResponse: [(data: unknown) => data],
    validateStatus: () => true,
    maxRedirects: 0,
    maxContentLength: MAX_ANSWER_BYTES,
  });
  private readonly timing = {
    readTimeoutMs: READ_TIMEOUT_MS,
    orderTimeoutMs: ORDER_TIMEOUT_MS,
    readRetryDelaysMs: READ_RETRY_DELAYS_MS as readonly number[],
  };

  /** What callableEnvironment last logged; undefined before the first look. */
  private knownProblem: YellowCardProblem | null | undefined = undefined;

  constructor(private readonly apiKeyService: ApiKeyService) {}

  /**
   * Which environment a call would go to, or null when none can be made. For scheduled work, where "not set up" is an
   * ordinary state and not an error: it is logged when it starts and when it ends, never once per run. Sends nothing.
   */
  async callableEnvironment(): Promise<YellowCardEnvironment | null> {
    const resolved = await this.resolveConnection();
    const problem = resolved.ok ? null : resolved.problem;
    if (problem !== this.knownProblem) {
      if (problem) {
        this.logger.warn(
          `Yellow Card is not set up (${problem}): its catalog and rates are not synced until it is`,
        );
      } else {
        this.logger.log('Yellow Card is set up: its catalog and rates sync');
      }
      this.knownProblem = problem;
    }
    return resolved.ok ? resolved.connection.environment : null;
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Reads
  // ------------------------------------------------------------------------------------------------------------------

  /** GET /business/channels */
  channels(country?: string): Promise<ReadResult<Channel[]>> {
    return this.read(
      this.reading('/business/channels', query({ country })),
      readChannels,
    );
  }

  /** GET /business/networks */
  networks(
    filter: { country?: string; channelId?: string } = {},
  ): Promise<ReadResult<Network[]>> {
    const { country, channelId } = filter;
    return this.read(
      this.reading('/business/networks', query({ country, channelId })),
      readNetworks,
    );
  }

  /**
   * GET /business/channels/crypto: coins, chains and limits for buys and sells. (GET /business/vaults/config has the same
   * shape, but its page says it describes custody vaults, which we do not use.)
   */
  cryptoChannels(): Promise<ReadResult<CryptoChannel[]>> {
    return this.read(
      this.reading('/business/channels/crypto'),
      readCryptoChannels,
    );
  }

  /** GET /business/rates: every rate for the currency, one per country that uses it. */
  rates(currency: string): Promise<ReadResult<Rate[]>> {
    return this.read(
      this.reading(
        '/business/rates',
        query({ currency: currency.toUpperCase() }),
      ),
      readRates,
    );
  }

  /** POST /business/fees/get-config, for direct settlement */
  feeConfig(input: FeeConfigInput): Promise<ReadResult<FeeConfig>> {
    return this.read(
      this.asking('/business/fees/get-config', () => feeConfigBody(input)),
      readFeeConfig,
    );
  }

  /** POST /business/api/quote. Places nothing. */
  quote(input: QuoteInput): Promise<ReadResult<Quote>> {
    return this.read(
      this.asking('/business/api/quote', () => quoteBody(input)),
      (answer) => {
        const { quote, asked } = readQuote(answer);
        return asked.direction === input.direction &&
          asked.currency === input.currency &&
          asked.coin === input.coin &&
          asked.network === input.network &&
          (asked.channelId === null || asked.channelId === input.channelId)
          ? quote
          : null;
      },
    );
  }

  /** POST /business/details/bank. The docs: Nigeria only. A refusal with ResolveAccountError means no such account. */
  resolveBank(input: {
    accountNumber: string;
    networkId: string;
  }): Promise<ReadResult<ResolvedBankAccount>> {
    return this.read(
      this.asking('/business/details/bank', () => bankAccountBody(input)),
      (answer) => {
        const { accountNumber, ...account } = readBankAccount(answer);
        return accountNumber === input.accountNumber ? account : null;
      },
    );
  }

  /** POST /business/details/momo. The docs: Ghana only, and it names the operator, not the owner. */
  resolveMomo(phone: string): Promise<ReadResult<ResolvedMomoAccount>> {
    return this.read(
      this.asking('/business/details/momo', () => momoAccountBody(phone)),
      (answer) => {
        const { accountNumber, ...account } = readMomoAccount(answer);
        // With or without the "+": the docs' own example has neither it nor the country code.
        return accountNumber.replace(/^\+/, '') === phone.replace(/^\+/, '')
          ? account
          : null;
      },
    );
  }

  /** GET /business/account: our balances at Yellow Card. */
  account(): Promise<ReadResult<AccountBalance[]>> {
    return this.read(this.reading('/business/account'), readAccount);
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Receive: the customer buys crypto
  // ------------------------------------------------------------------------------------------------------------------

  /** POST /business/receive. Save the sequenceId first; after `unclear`, use getReceiveBySequenceId and never this again. */
  submitReceive(input: ReceiveInput): Promise<PlaceResult<ReceiveOrder>> {
    return this.place(
      '/business/receive',
      input.sequenceId,
      () => receiveBody(input),
      readReceiveOrder,
    );
  }

  /** GET /business/receive/{id} */
  getReceive(id: OrderId): Promise<LookupResult<ReceiveOrder>> {
    return this.lookup(
      this.reading(`/business/receive/${id}`),
      readReceiveOrder,
      (order) => order.id === id,
    );
  }

  /** GET /business/receive/sequence-id/{id} */
  getReceiveBySequenceId(id: SequenceId): Promise<LookupResult<ReceiveOrder>> {
    return this.lookup(
      this.reading(`/business/receive/sequence-id/${id}`),
      readReceiveOrder,
      (order) => order.sequenceId === id,
    );
  }

  /** POST /business/receive/{id}/accept */
  acceptReceive(id: OrderId): Promise<ActionResult<ReceiveOrder>> {
    return this.act(`/business/receive/${id}/accept`, id, readReceiveOrder);
  }

  /** POST /business/receive/{id}/deny */
  denyReceive(id: OrderId): Promise<ActionResult<ReceiveOrder>> {
    return this.act(`/business/receive/${id}/deny`, id, readReceiveOrder);
  }

  /** POST /business/receive/{id}/cancel. The docs: Nigeria only, while pending or processing. */
  cancelReceive(id: OrderId): Promise<ActionResult<ReceiveOrder>> {
    return this.act(`/business/receive/${id}/cancel`, id, readReceiveOrder);
  }

  /** POST /business/receive/{id}/refund. The docs: Nigeria only, when complete or cancelled. `done` means it started. */
  refundReceive(id: OrderId): Promise<ActionResult<ReceiveOrder>> {
    return this.act(`/business/receive/${id}/refund`, id, readReceiveOrder);
  }

  // ------------------------------------------------------------------------------------------------------------------
  // Send: the customer sells crypto
  // ------------------------------------------------------------------------------------------------------------------

  /** POST /business/send. Save the sequenceId first; after `unclear`, use getSendBySequenceId and never this again. */
  submitSend(input: SendInput): Promise<PlaceResult<SendOrder>> {
    return this.place(
      '/business/send',
      input.sequenceId,
      () => sendBody(input),
      readSendOrder,
    );
  }

  /** GET /business/send/{id} */
  getSend(id: OrderId): Promise<LookupResult<SendOrder>> {
    return this.lookup(
      this.reading(`/business/send/${id}`),
      readSendOrder,
      (order) => order.id === id,
    );
  }

  /** GET /business/send/sequence-id/{id} */
  getSendBySequenceId(id: SequenceId): Promise<LookupResult<SendOrder>> {
    return this.lookup(
      this.reading(`/business/send/sequence-id/${id}`),
      readSendOrder,
      (order) => order.sequenceId === id,
    );
  }

  /** POST /business/send/{id}/accept, within 10 minutes of submitting (the events page says 5 in production). */
  acceptSend(id: OrderId): Promise<ActionResult<SendOrder>> {
    return this.act(`/business/send/${id}/accept`, id, readSendOrder);
  }

  /** POST /business/send/{id}/deny */
  denySend(id: OrderId): Promise<ActionResult<SendOrder>> {
    return this.act(`/business/send/${id}/deny`, id, readSendOrder);
  }

  // ------------------------------------------------------------------------------------------------------------------
  // The four kinds of call
  // ------------------------------------------------------------------------------------------------------------------

  private reading(path: string, queryString = ''): Call {
    return {
      method: 'GET',
      path,
      query: queryString,
      label: `GET ${path}`,
    };
  }

  private asking(path: string, body?: () => object): Call {
    return { method: 'POST', path, body, label: `POST ${path}` };
  }

  /** `parse` returns null when the answer is well formed but about something else. */
  private async read<T>(
    call: Call,
    parse: (answer: unknown) => T | null,
  ): Promise<ReadResult<T>> {
    const outcome = await this.run(call, parse, {
      definite: REFUSES_READ,
      retry: true,
    });
    switch (outcome.kind) {
      case 'ok':
      case 'unclear':
        return outcome;
      default:
        return { kind: 'refused', refusal: refusalOf(outcome) };
    }
  }

  private async lookup<T>(
    call: Call,
    parse: (answer: unknown) => T,
    isTheOne: (order: T) => boolean,
  ): Promise<LookupResult<T>> {
    const outcome = await this.run(
      call,
      (answer) => {
        const order = parse(answer);
        return isTheOne(order) ? order : null;
      },
      { definite: NOT_FOUND, retry: true },
    );
    switch (outcome.kind) {
      case 'ok':
        return { kind: 'found', order: outcome.value };
      case 'error':
        return { kind: 'not_found' };
      case 'unclear':
        return outcome;
      case 'invalid': // A lookup has no input beyond its typed id.
        return unclear('unexpected-answer');
    }
  }

  private async place<T extends { sequenceId: string }>(
    path: string,
    sequenceId: SequenceId,
    body: () => object,
    parse: (answer: unknown) => T,
  ): Promise<PlaceResult<T>> {
    const outcome = await this.run(
      {
        method: 'POST',
        path,
        body,
        label: `POST ${path} (sequenceId ${sequenceId})`,
      },
      (answer) => {
        const order = parse(answer);
        return order.sequenceId === sequenceId ? order : null;
      },
      { definite: REFUSES_PLACE, retry: false },
    );
    switch (outcome.kind) {
      case 'ok':
        return { kind: 'placed', order: outcome.value };
      case 'unclear':
        return outcome;
      default:
        return { kind: 'refused', refusal: refusalOf(outcome) };
    }
  }

  private async act<T extends { id: OrderId }>(
    path: string,
    id: OrderId,
    parse: (answer: unknown) => T,
  ): Promise<ActionResult<T>> {
    const outcome = await this.run(
      this.asking(path),
      (answer) => {
        const order = parse(answer);
        return order.id === id ? order : null;
      },
      { definite: REFUSES_ACTION, retry: false },
    );
    switch (outcome.kind) {
      case 'ok':
        return { kind: 'done', order: outcome.value };
      case 'unclear':
        return outcome;
      default:
        return { kind: 'refused', refusal: refusalOf(outcome) };
    }
  }

  /** One logical call: the connection, the body, the tries, and what the last answer means. */
  private async run<T>(
    call: Call,
    parse: (answer: unknown) => T | null,
    rules: { definite: readonly YellowCardErrorCode[]; retry: boolean },
  ): Promise<Outcome<T>> {
    const connection = await this.connect();

    let body: Buffer | null = null;
    try {
      // These bytes are both signed and sent: signing one text and sending another is the classic 401.
      if (call.body) body = Buffer.from(JSON.stringify(call.body()), 'utf8');
    } catch (error) {
      if (!(error instanceof InvalidInput)) throw error;
      this.logger.warn(`${call.label} not sent: invalid ${error.field}`);
      return { kind: 'invalid', field: error.field };
    }

    const { readTimeoutMs, orderTimeoutMs, readRetryDelaysMs } = this.timing;
    let answer = await this.attempt(
      connection,
      call,
      body,
      rules.retry ? readTimeoutMs : orderTimeoutMs,
    );
    if (rules.retry) {
      for (const delay of readRetryDelaysMs) {
        if (!mayPass(answer)) break;
        await sleep(delay * (1 + Math.random() / 2));
        answer = await this.attempt(connection, call, body, readTimeoutMs);
      }
    }

    const outcome = this.interpret(call, answer, parse, rules.definite);
    if (outcome.kind === 'unclear') {
      this.logger.warn(
        `${call.label} unclear: ${outcome.reason}, HTTP ${outcome.httpStatus ?? 'none'}`,
      );
    }
    return outcome;
  }

  private interpret<T>(
    call: Call,
    answer: Answer,
    parse: (answer: unknown) => T | null,
    definite: readonly YellowCardErrorCode[],
  ): Outcome<T> {
    if (answer.kind === 'unclear') return answer;
    if (answer.kind === 'error') {
      const { code, httpStatus } = answer;
      if (code === 'AuthenticationError' || code === 'PermissionError') {
        this.logger.error(
          `Yellow Card refused our key (${code}): it is wrong for this environment, switched off, or this server's address is not whitelisted`,
        );
      }
      if (!definite.includes(code)) {
        return unclear('unexpected-answer', httpStatus);
      }
      if (
        definite === REFUSES_PLACE &&
        SPEAKS_OF_A_DUPLICATE.test(answer.message)
      ) {
        return unclear('possible-duplicate', httpStatus);
      }
      this.logger.warn(`${call.label} refused: ${code}`);
      return { kind: 'error', code };
    }
    try {
      const value = parse(answer.body);
      return value === null
        ? unclear('answer-for-another-order', answer.httpStatus)
        : { kind: 'ok', value };
    } catch (error) {
      // Whatever went wrong here, the call was made: a throw would lose an order that may exist.
      const where =
        error instanceof UnreadableAnswer ? error.field : 'not understood';
      this.logger.error(`${call.label} unreadable answer: ${where}`);
      return unclear('unreadable-answer', answer.httpStatus);
    }
  }

  /** One signed HTTP request. Never throws. */
  private async attempt(
    connection: YellowCardConnection,
    call: Call,
    body: Buffer | null,
    timeoutMs: number,
  ): Promise<Answer> {
    const signal = AbortSignal.timeout(timeoutMs);
    let httpStatus: number;
    let text: unknown;
    try {
      const response = await this.http.request<unknown>({
        method: call.method,
        url: `${connection.origin}${call.path}${call.query ?? ''}`,
        data: body ?? undefined,
        signal,
        headers: {
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...yellowCardHeaders({
            apiKey: connection.apiKey,
            secretKey: connection.secretKey,
            timestamp: new Date().toISOString(),
            method: call.method,
            path: call.path,
            body,
          }),
        },
      });
      httpStatus = response.status;
      text = response.data;
    } catch {
      // The axios error holds the keys' headers and the body. It is dropped here, unlogged.
      return unclear(signal.aborted ? 'timeout' : 'network');
    }

    let parsed: unknown;
    try {
      parsed = typeof text === 'string' ? parseExactJson(text) : undefined;
    } catch {
      parsed = undefined;
    }
    if (httpStatus === 200 || httpStatus === 201) {
      return parsed === undefined
        ? unclear('unreadable-answer', httpStatus)
        : { kind: 'success', body: parsed, httpStatus };
    }
    const error = readError(parsed);
    return error &&
      isDocumentedCode(error.code) &&
      YELLOW_CARD_ERROR_STATUS[error.code] === httpStatus
      ? { kind: 'error', code: error.code, message: error.message, httpStatus }
      : unclear('unexpected-answer', httpStatus);
  }

  /** Settings are read on every call, so a change applies at once. Throws a 503 when there is nothing safe to call. */
  private async connect(): Promise<YellowCardConnection> {
    const resolved = await this.resolveConnection();
    if (!resolved.ok) {
      this.logger.error(`Yellow Card is not callable: ${resolved.problem}`);
      throw new YellowCardUnavailableException(resolved.problem);
    }
    return resolved.connection;
  }

  private async resolveConnection(): Promise<
    | { ok: true; connection: YellowCardConnection }
    | { ok: false; problem: YellowCardProblem }
  > {
    if (!CAN_READ_EXACT_JSON) return { ok: false, problem: 'runtime-too-old' };
    const stored = await this.apiKeyService.getYellowCardConfig();
    return resolveYellowCardConnection({
      keysEnvironment: stored.environment,
      serverEnvironment: yellowCardServerEnvironment(),
      apiKey: stored.apiKey,
      secretKey: stored.secretKey,
      production: process.env.NODE_ENV === 'production',
    });
  }
}

function isDocumentedCode(code: string): code is YellowCardErrorCode {
  return Object.hasOwn(YELLOW_CARD_ERROR_STATUS, code);
}

function refusalOf(
  outcome:
    | { kind: 'error'; code: YellowCardErrorCode }
    | { kind: 'invalid'; field: string },
): Refusal {
  return outcome.kind === 'invalid'
    ? { by: 'us', field: outcome.field }
    : { by: 'yellow-card', code: outcome.code };
}

/** Worth trying a read again: no answer, a server error, or "too many requests". Never a refused key. */
function mayPass(answer: Answer): boolean {
  if (answer.kind !== 'unclear') return false;
  const { httpStatus } = answer;
  return httpStatus === null || httpStatus === 429 || httpStatus >= 500;
}
