import { Injectable } from '@nestjs/common';
import { ApproveKyc } from '../kyc/kyc-proposal';
import {
  CloseReview,
  CreditDeposit,
  ReturnWithdrawal,
} from '../reviews/review-proposals';
import type { ProposalHandler, ProposalKind } from './proposal-kinds';

/** Which handler runs which kind. A kind without one does not compile. */
@Injectable()
export class ProposalHandlers {
  readonly byKind: Readonly<Record<ProposalKind, ProposalHandler>>;

  constructor(
    credit: CreditDeposit,
    giveBack: ReturnWithdrawal,
    close: CloseReview,
    approveKyc: ApproveKyc,
  ) {
    this.byKind = {
      CREDIT_DEPOSIT: credit,
      RETURN_WITHDRAWAL: giveBack,
      CLOSE: close,
      APPROVE_KYC: approveKyc,
    };
  }
}
