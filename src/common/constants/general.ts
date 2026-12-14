export const APP_ENV = process.env.APP_ENV || 'dev';

/** The support address the app shows (tencoinx-mobile-app constants/contact-info.ts) and the admin's default. */
export const SUPPORT_EMAIL = 'support@tencoinx.com';

// Mailtrap SMTP
export const MAIL_FROM = process.env.MAIL_FROM?.trim() || '';
export const SMTP_HOST = process.env.SMTP_HOST?.trim() || '';
export const SMTP_USER = process.env.SMTP_USER?.trim() || '';
export const SMTP_PASSWORD = process.env.SMTP_PASSWORD?.trim() || '';
export const SMTP_PORT = Number(process.env.SMTP_PORT ?? 2525);
