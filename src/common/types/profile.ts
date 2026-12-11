import { KycStatus, PaymentMethodType, User } from "@prisma/client";

export type LinkedPaymentMethod = {
    id: string;
    methodType: PaymentMethodType;
};

export interface IUserProfile {
    id: string;

    avatar: string | null;
    gender: string | null;
    dateOfBirth: string | null;

    defaultCurrency: string;
    currencyCode: string;
    countryCode: string;

    state: string | null;
    city: string | null;
    address: string | null;
    zipCode: string | null;
    country: string | null;

    kycLevel: number;
    kycStatus: KycStatus;
    vipLevel: number;

    tradingVolume30d: string;
    totalDeposits: string;
    totalWithdrawals: string;

    invitationCode: string | null;
    profileUpdated: boolean;

    phoneVerified: boolean;
    idVerificationMsg: string | null;
    idVerificationUrl: string | null;
    idVerificationIsProcessing: boolean;

    identityVerified: boolean;
    identityVerifiedAt: Date | null;
    identityType: string | null;
    identityNumber: string | null;
    identityVerifiedName: string | null;
    identityVerifiedFirstName: string | null;
    identityVerifiedMiddleName: string | null;
    identityVerifiedLastName: string | null;
    identityVerifiedPhone: string | null;
    identityVerifiedDob: string | null;

    notificationToken: string | null;
    pushNotificationToken: string | null;

    pushNotificationEnable: boolean;
    emailNotificationEnable: boolean;
    transactionNotificationEnable: boolean;
    loginNotificationEnable: boolean;

    isUnderReview: boolean;
    reviewMessage: string | null;

    payTermsAccepted: boolean;
    cardTermsAccepted: boolean;

    hasVirtualAccount: boolean;
    hasMobileMoneyAccount: boolean;

    createdAt: Date;
    updatedAt: Date | null;

    userId: string;

    kycTierId: string | null;
    fiatCurrencyConfigId: string | null;
    virtualAccountId: string | null;
}

