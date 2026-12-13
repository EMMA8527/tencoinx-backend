import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { IdentityVault } from '../../../services/identity-vault/identity-vault.service';
import type { OrderCustomer } from '../../../services/yellowcard/yellowcard.types';
import {
  buildYellowCardCustomer,
  type CustomerRefusal,
  YELLOW_CARD_CUSTOMER_SELECT,
  type YellowCardCustomer,
} from './yellowcard-customer';

const ASK_SUPPORT =
  'We cannot offer this with the identity details on your account. Please contact support.';

/** What the customer is told. What they can fix is named; what they cannot sends them to support. */
const CUSTOMER_REFUSED: Record<CustomerRefusal, string> = {
  'identity-not-verified': 'Verify your identity before trading crypto',
  'phone-not-verified': 'Verify your phone number before trading crypto',
  'verified-name-unreadable': ASK_SUPPORT,
  'identity-country-unknown': ASK_SUPPORT,
  'identity-country-differs':
    'Your verified ID is from a different country than your account. Please contact support.',
  'birth-date-unclear': ASK_SUPPORT,
  'id-type-not-accepted':
    'Trading is not available with the type of ID you verified. Please contact support.',
  'id-number-missing': ASK_SUPPORT,
};

/** Whom a Yellow Card order names (YC4, B226). Asked for on every new trade on one of its routes, and on no other. */
@Injectable()
export class YellowCardCustomers {
  private readonly logger = new Logger(YellowCardCustomers.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly vault: IdentityVault,
  ) {}

  /** Read from the database each time, never from the session: a trade must see the record as it is now. One read. */
  async find(userId: string): Promise<YellowCardCustomer> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: YELLOW_CARD_CUSTOMER_SELECT,
    });
    const number = user.profile ? this.vault.readNumber(user.profile) : null;
    return buildYellowCardCustomer(user, number, new Date());
  }

  /** The details, or a 400 the customer can read. The log has the reason and the user id, nothing about the person. */
  async require(userId: string): Promise<OrderCustomer> {
    const found = await this.find(userId);
    if (found.ok) return found.customer;
    this.logger.warn(
      `Yellow Card trade refused for user ${userId}: ${found.reason}`,
    );
    throw new BadRequestException(CUSTOMER_REFUSED[found.reason]);
  }
}
