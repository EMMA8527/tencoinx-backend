export const KYC_ID_TYPES = {
  BVN: 'BVN',
  NIN: 'NIN',
  INTERNATIONAL_PASSPORT: 'INTERNATIONAL_PASSPORT',
  DRIVERS_LICENSE: 'DRIVERS_LICENSE',
  VOTERS_CARD: 'VOTERS_CARD',
} as const;

export type KycIdType = (typeof KYC_ID_TYPES)[keyof typeof KYC_ID_TYPES];

export type KycCountry = {
  code: string;
  name: string;
  currency: string;
};

export type KycDocumentTypeOption = {
  type: KycIdType;
  label: string;
  description: string;
  requiresIdNumber: boolean;
  requiresDocumentUpload: boolean;
  requiresBackImage: boolean;
  estimatedMinutes: string;
  recommended?: boolean;
};

export const KYC_COUNTRIES: KycCountry[] = [
  { code: 'NG', name: 'Nigeria', currency: 'NGN' },
  { code: 'GH', name: 'Ghana', currency: 'GHS' },
  { code: 'KE', name: 'Kenya', currency: 'KES' },
  { code: 'ZA', name: 'South Africa', currency: 'ZAR' },
  { code: 'EG', name: 'Egypt', currency: 'EGP' },
];

const NIGERIA_DOCUMENT_TYPES: KycDocumentTypeOption[] = [
  {
    type: KYC_ID_TYPES.BVN,
    label: 'BVN Verification',
    description: 'Bank Verification Number (11 digits)',
    requiresIdNumber: true,
    requiresDocumentUpload: false,
    requiresBackImage: false,
    estimatedMinutes: 'Instant',
    recommended: true,
  },
  {
    type: KYC_ID_TYPES.NIN,
    label: 'National ID (NIN)',
    description: 'National Identification Number slip or card',
    requiresIdNumber: true,
    requiresDocumentUpload: false,
    requiresBackImage: false,
    estimatedMinutes: '1-2 min',
  },
  {
    type: KYC_ID_TYPES.INTERNATIONAL_PASSPORT,
    label: 'International Passport',
    description: 'Valid Nigerian passport',
    requiresIdNumber: false,
    requiresDocumentUpload: true,
    requiresBackImage: true,
    estimatedMinutes: '2-5 min',
  },
  {
    type: KYC_ID_TYPES.DRIVERS_LICENSE,
    label: "Driver's License",
    description: 'Valid Nigerian driving license',
    requiresIdNumber: false,
    requiresDocumentUpload: true,
    requiresBackImage: true,
    estimatedMinutes: '2-5 min',
  },
  {
    type: KYC_ID_TYPES.VOTERS_CARD,
    label: "Voter's Card",
    description: 'Permanent voter card (PVC)',
    requiresIdNumber: false,
    requiresDocumentUpload: true,
    requiresBackImage: true,
    estimatedMinutes: '2-5 min',
  },
];

const GENERIC_DOCUMENT_TYPES: KycDocumentTypeOption[] = [
  {
    type: KYC_ID_TYPES.INTERNATIONAL_PASSPORT,
    label: 'International Passport',
    description: 'Valid international passport',
    requiresIdNumber: false,
    requiresDocumentUpload: true,
    requiresBackImage: true,
    estimatedMinutes: '2-5 min',
  },
  {
    type: KYC_ID_TYPES.DRIVERS_LICENSE,
    label: "Driver's License",
    description: 'Valid driving license',
    requiresIdNumber: false,
    requiresDocumentUpload: true,
    requiresBackImage: true,
    estimatedMinutes: '2-5 min',
  },
  {
    type: KYC_ID_TYPES.NIN,
    label: 'National ID',
    description: 'National identification document',
    requiresIdNumber: false,
    requiresDocumentUpload: true,
    requiresBackImage: true,
    estimatedMinutes: '2-5 min',
  },
];

export const KYC_DOCUMENT_TYPES_BY_COUNTRY: Record<string, KycDocumentTypeOption[]> =
  {
    NG: NIGERIA_DOCUMENT_TYPES,
    GH: GENERIC_DOCUMENT_TYPES,
    KE: GENERIC_DOCUMENT_TYPES,
    ZA: GENERIC_DOCUMENT_TYPES,
    EG: GENERIC_DOCUMENT_TYPES,
  };

export function getDocumentTypeOption(
  countryCode: string,
  idType: string,
): KycDocumentTypeOption | undefined {
  return KYC_DOCUMENT_TYPES_BY_COUNTRY[countryCode.toUpperCase()]?.find(
    (option) => option.type === idType,
  );
}

export function getLivenessThreshold(): number {
  const value = Number(process.env.DOJAH_LIVENESS_THRESHOLD ?? 50);
  return Number.isFinite(value) ? value : 50;
}

export function getSelfieMatchThreshold(): number {
  const value = Number(process.env.DOJAH_SELFIE_MATCH_THRESHOLD ?? 90);
  return Number.isFinite(value) ? value : 90;
}
