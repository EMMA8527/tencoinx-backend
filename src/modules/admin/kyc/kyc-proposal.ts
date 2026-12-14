import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  type HeldJudgement,
  type HeldRecord,
  HeldVerifications,
} from '../../../services/dojah/held-verifications.service';
import {
  type Executed,
  idIn,
  type Inspection,
  type PreparedAction,
  type ProposalHandler,
} from '../proposals/proposal-kinds';
import { conflict } from '../shared/admin-errors';

export const KYC_RESOURCE = 'KYC';

/** Approves an identity check held for review, through the webhook's own approved path, on what Dojah says now. */
@Injectable()
export class ApproveKyc implements ProposalHandler {
  constructor(private readonly held: HeldVerifications) {}

  async prepare(input: Prisma.JsonObject): Promise<PreparedAction> {
    const customerId = idIn(input, 'customerId');
    const record = await this.held.fetch(customerId);
    if (!record) throw conflict('This customer has no identity check.');
    return {
      resource: KYC_RESOURCE,
      resourceId: customerId,
      input: { customerId },
      customerId,
      inspect: (tx) => this.inspect(tx, customerId, record),
      run: (tx) => this.run(tx, customerId, record),
    };
  }

  private async inspect(
    tx: Prisma.TransactionClient,
    customerId: string,
    record: HeldRecord,
  ): Promise<Inspection> {
    const { reasons, attempt, identity } = await this.approvable(
      tx,
      customerId,
      record,
    );
    const held = [...reasons].sort();
    return {
      summary: 'Approve an identity check held for review',
      changes: [
        { field: 'status', before: 'REVIEW', after: 'VERIFIED' },
        { field: 'reasons', before: held, after: [] },
      ],
      snapshot: { attempt, idType: identity.type, reasons: held },
    };
  }

  private async run(
    tx: Prisma.TransactionClient,
    customerId: string,
    record: HeldRecord,
  ): Promise<Executed> {
    const judged = await this.approvable(tx, customerId, record);
    await this.held.approve(tx, customerId, record, judged);
    return {
      audit: {
        action: 'kyc.approved',
        resource: 'customer',
        resourceId: customerId,
        description: 'Approved an identity check held for review',
        changes: [{ field: 'status', before: 'REVIEW', after: 'VERIFIED' }],
      },
    };
  }

  private async approvable(
    tx: Prisma.TransactionClient,
    customerId: string,
    record: HeldRecord,
  ): Promise<
    Extract<HeldJudgement, { kind: 'held' }> & {
      identity: NonNullable<
        Extract<HeldJudgement, { kind: 'held' }>['identity']
      >;
    }
  > {
    const judged = await this.held.judge(tx, customerId, record);
    switch (judged.kind) {
      case 'not-held':
        throw conflict('This identity check is not under review any more.');
      case 'not-finished':
        throw conflict(
          judged.outcome === 'failed'
            ? 'Dojah now says this identity check failed.'
            : 'The customer has started another identity check.',
        );
      case 'held': {
        const { identity } = judged;
        if (judged.unapprovable.length > 0 || !identity) {
          throw conflict(
            `This identity check cannot be approved: ${judged.unapprovable.join(', ') || 'no identity on the record'}.`,
          );
        }
        return { ...judged, identity };
      }
    }
  }
}
