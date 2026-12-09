/** The fields of a signed Dojah webhook the handler uses; see modules/webhook/dto/webhook.dto.ts. */
export type DojahWebhook = {
  referenceId: string | null;
  verificationUrl: string | null;
};

export interface DojahWebhookPayload {
  reference_id?: string;
  referenceId?: string;
  verification_status?: string;
  verification_type?: string;
  verification_url?: string;
  selfie_url?: string;
  verification_value?: string;
  status?: boolean | string;
  id_type?: string;
  value?: string;
  message?: string;
  data?: {
    user_data?: DojahCheck<DojahUserData>;
    selfie?: DojahCheck<{
      confidence?: number;
      selfie_url?: string;
    }>;
    id?: DojahCheck<{ id_data?: DojahIdentityRecord }>;
    government_data?: DojahCheck<DojahIdentityRecord>;
    [key: string]: unknown;
  };
  metadata?: {
    userId?: string;
    reference_id?: string;
    ipinfo?: {
      country?: string;
      city?: string;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

type DojahCheck<T> = {
  status?: boolean;
  message?: string;
  data?: T;
};

type DojahUserData = {
  first_name?: string;
  last_name?: string;
  dob?: string;
  date_of_birth?: string;
  email?: string;
  phone_number?: string;
  id_number?: string;
  document_number?: string;
  [key: string]: unknown;
};

type DojahIdentityRecord = DojahUserData;
