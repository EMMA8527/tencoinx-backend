import { Injectable } from '@nestjs/common';
import { ApproveKyc } from '../kyc/kyc-proposal';
import {
  CloseReview,
  CreditDeposit,
  ReturnWithdrawal,
} from '../reviews/review-proposals';
import { RecoverPayment } from '../reviews/recover-payment';
import { CloseCase } from '../compliance/close-case';
import type { ProposalHandler, ProposalKind } from './proposal-kinds';

/** Which handler runs which kind. A kind without one does not compile. */
@Injectable()
export class ProposalHandlers {
  readonly byKind: Readonly<Record<ProposalKind, ProposalHandler>>;

  constructor(
    credit: CreditDeposit,
    giveBack: ReturnWithdrawal,
    recover: RecoverPayment,
    close: CloseReview,
    approveKyc: ApproveKyc,
    closeCase: CloseCase,
  ) {
    this.byKind = {
      CREDIT_DEPOSIT: credit,
      RETURN_WITHDRAWAL: giveBack,
      RECOVER_PAYMENT: recover,
      CLOSE: close,
      APPROVE_KYC: approveKyc,
      CLOSE_CASE: closeCase,
    };
  }
}
