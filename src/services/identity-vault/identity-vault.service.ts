import {
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Prisma, UserProfile } from '@prisma/client';
import { identityKeysFromEnv } from '../../config/env.config';
import { PrismaService } from '../../prisma/prisma.service';
import {
  decryptIdentityNumber,
  encryptIdentityNumber,
  identityHash,
  IdentitySealError,
} from '../../utils/identity-crypto';

/** The customer sees this; the log says why. */
const IDENTITY_UNREADABLE =
  'We could not read your verified identity just now. Please try again later or contact support.';
const IDENTITY_CHECK_UNAVAILABLE =
  'Identity verification is briefly unavailable. Please try again later.';

/** How many rows with a plain number the uniqueness check reads at a time. */
const PLAIN_PAGE = 1_000;

/** Prisma `select` for readNumber. */
export const IDENTITY_NUMBER_SELECT = {
  userId: true,
  identityNumber: true,
  identityNumberEnc: true,
} as const;

/** What an approval writes for an ID number. */
export type SealedIdentity = Pick<
  Prisma.UserProfileUpdateInput,
  | 'identityNumber'
  | 'identityNumberEnc'
  | 'identityNumberHash'
  | 'bvnNumber'
  | 'bvnNumberEnc'
  | 'ninNumber'
  | 'ninNumberEnc'
>;

/**
 * B92: the only code that reads or writes a customer's ID number, and the only code that compares one with another's (B86).
 * A number is never a bound parameter, in a log or in an error: the database sees the encrypted value and the keyed hash.
 *
 * Reads both forms (expand, AGENTS.md §8): rows written before B92 hold a plain number until
 * scripts/encrypt-identity-numbers.js has run. Writes the encrypted form only; a database trigger refuses any other.
 * The keys are read once, when the app starts, and a missing or malformed one stops it there.
 */
@Injectable()
export class IdentityVault implements OnModuleInit {
  private readonly logger = new Logger(IdentityVault.name);
  private readonly keys = identityKeysFromEnv();

  constructor(private readonly prisma: PrismaService) {}

  /** Says so early, when the hash key is not the one the stored hashes were made with. Approvals then refuse themselves. */
  async onModuleInit(): Promise<void> {
    if (await this.hasHashesOfAnotherKey(this.prisma)) {
      this.logger.error(
        'IDENTITY_HASH_KEY is not the key some stored ID hashes were made with: nobody can be verified until it is put back, or scripts/encrypt-identity-numbers.js --apply has finished with the new one',
      );
    }
  }

  /** The columns for a newly verified ID. `type` as stored: lower case. */
  seal(userId: string, type: string, number: string): SealedIdentity {
    return {
      identityNumber: null,
      identityNumberEnc: encryptIdentityNumber(
        this.keys,
        number,
        userId,
        'identity_number',
      ),
      identityNumberHash: identityHash(this.keys, type, number),
      ...(type === 'bvn'
        ? {
            bvnNumber: null,
            bvnNumberEnc: encryptIdentityNumber(
              this.keys,
              number,
              userId,
              'bvn_number',
            ),
          }
        : {}),
      ...(type === 'nin'
        ? {
            ninNumber: null,
            ninNumberEnc: encryptIdentityNumber(
              this.keys,
              number,
              userId,
              'nin_number',
            ),
          }
        : {}),
    };
  }

  /** A keyed hash that says whether two records name the same ID, and nothing else about it. Null: the text names none. */
  fingerprint(type: string, number: string): string | null {
    return this.plainHash(type, number);
  }

  /**
   * The customer's ID number, or null when none is stored. One that does not open is a 503, logged with the reason and the
   * user id: the caller must never go on as if there were none.
   */
  readNumber(
    profile: Pick<
      UserProfile,
      'userId' | 'identityNumber' | 'identityNumberEnc'
    >,
  ): string | null {
    if (profile.identityNumberEnc === null) return profile.identityNumber;
    try {
      return decryptIdentityNumber(
        this.keys,
        profile.identityNumberEnc,
        profile.userId,
        'identity_number',
      );
    } catch (error) {
      const why =
        error instanceof IdentitySealError ? error.problem : 'unexpected';
      this.logger.error(
        `The stored ID number of user ${profile.userId} cannot be read: ${why}`,
      );
      throw new ServiceUnavailableException(IDENTITY_UNREADABLE);
    }
  }

  /**
   * Takes the lock of one ID, then says whether another account has it verified (B86). Two accounts verifying one ID take
   * turns: the lock is held until `tx` ends, and the partial unique index on the hash is the backstop.
   *
   * Lock order: step 7 of utils/row-locks.util.ts, after the customer's profile row. Nothing else takes a `kyc-identity:`
   * lock. The key is the keyed hash, so a statement log says nothing about the number.
   *
   * Plain rows are looked at BEFORE the hashes: the backfill may move a row between the two reads, and in this order it is
   * seen in one or the other. Their numbers are hashed here rather than bound. O(1), plus O(plain verified rows) until the
   * backfill has run (none after, by an index that is then empty).
   */
  async lockAndFindOtherHolder(
    tx: Prisma.TransactionClient,
    userId: string,
    type: string,
    number: string,
  ): Promise<boolean> {
    const hash = identityHash(this.keys, type, number);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`kyc-identity:${hash}`}, 0))`;
    // A hash of another key can be this very ID and would not match. Refused until every row is under one key.
    if (await this.hasHashesOfAnotherKey(tx)) {
      this.logger.error(
        'An identity approval was refused: some stored ID hashes were made with another IDENTITY_HASH_KEY',
      );
      throw new ServiceUnavailableException(IDENTITY_CHECK_UNAVAILABLE);
    }
    if (await this.isHeldInPlainText(tx, userId, hash)) return true;
    const holder = await tx.userProfile.findFirst({
      where: {
        identityVerified: true,
        identityNumberHash: hash,
        userId: { not: userId },
      },
      select: { id: true },
    });
    return holder !== null;
  }

  private async isHeldInPlainText(
    tx: Prisma.TransactionClient,
    userId: string,
    hash: string,
  ): Promise<boolean> {
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const rows = await tx.$queryRaw<
        { id: string; user_id: string; type: string | null; number: string }[]
      >`
        SELECT id, user_id, identity_type AS type, identity_number AS number
        FROM user_profiles
        WHERE identity_number IS NOT NULL AND identity_verified AND id > ${after}::uuid
        ORDER BY id LIMIT ${PLAIN_PAGE}`;
      const held = rows.some(
        (row) =>
          row.user_id !== userId &&
          this.plainHash(row.type, row.number) === hash,
      );
      if (held) return true;
      const last = rows.at(-1);
      if (!last || rows.length < PLAIN_PAGE) return false;
      after = last.id;
    }
  }

  /** Null for a stored value that names no ID (blank): it equals nothing. */
  private plainHash(type: string | null, number: string): string | null {
    try {
      return identityHash(this.keys, type ?? '', number);
    } catch {
      return null;
    }
  }

  /** O(log rows): two reads at the ends of the unique index, whose order is byte order (the column is COLLATE "C"). */
  private async hasHashesOfAnotherKey(
    db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  ): Promise<boolean> {
    const { id } = this.keys.hash;
    const [row] = await db.$queryRaw<{ found: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM user_profiles WHERE identity_verified AND identity_number_hash < ${`${id}:`})
          OR EXISTS (SELECT 1 FROM user_profiles WHERE identity_verified AND identity_number_hash >= ${`${id};`}) AS found`;
    return row.found;
  }
}
