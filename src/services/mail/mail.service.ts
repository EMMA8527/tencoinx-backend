import { Injectable, Logger } from '@nestjs/common';
import nodemailer, { type Transporter } from 'nodemailer';
import { redactForLog } from '../../utils/text.util';
import {
  MAIL_FROM,
  SMTP_HOST,
  SMTP_PASSWORD,
  SMTP_PORT,
  SMTP_USER,
} from 'src/common/constants/general';

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transporter: Transporter | null = null;

  async sendPasswordResetCode(
    email: string,
    code: string,
    displayName: string,
  ): Promise<void> {
    const subject = 'TenCoinX password reset code';
    const text = [
      `Hi ${displayName},`,
      '',
      `Your password reset code is ${code}.`,
      'It expires in 10 minutes.',
      '',
      'If you did not request this, you can ignore this email.',
    ].join('\n');

    await this.sendEmail(email, subject, text, 'password reset');
  }

  async sendPinResetCode(
    email: string,
    code: string,
    displayName: string,
  ): Promise<void> {
    const subject = 'TenCoinX PIN reset code';
    const text = [
      `Hi ${displayName},`,
      '',
      `Your PIN reset code is ${code}.`,
      'It expires in 10 minutes.',
      '',
      'If you did not request this, you can ignore this email.',
    ].join('\n');

    await this.sendEmail(email, subject, text, 'pin reset');
  }

  async sendSignInCode(
    email: string,
    code: string,
    displayName: string,
  ): Promise<void> {
    const subject = 'TenCoinX sign-in verification code';
    const text = [
      `Hi ${displayName},`,
      '',
      `Your sign-in verification code is ${code}.`,
      'It expires in 10 minutes.',
      '',
      'If you did not request this, you can ignore this email.',
    ].join('\n');

    await this.sendEmail(email, subject, text, 'sign-in');
  }

  /** D-034. The link works once and carries a secret, so it is in the email and nowhere else. False: email is not set up. */
  async sendAdminLink(
    email: string,
    displayName: string,
    link: {
      kind: 'invitation' | 'password reset';
      url: string;
      expiresIn: string;
    },
  ): Promise<boolean> {
    const invitation = link.kind === 'invitation';
    const text = [
      `Hi ${displayName},`,
      '',
      invitation
        ? 'You have been invited to the TenCoinX admin. Choose your password here:'
        : 'Choose a new password for the TenCoinX admin here:',
      link.url,
      '',
      `The link works once and expires in ${link.expiresIn}.`,
      invitation
        ? 'If you did not expect this, do not open the link.'
        : 'If you did not ask for this, ignore this email and tell your team: your password has not changed.',
    ].join('\n');
    return this.sendEmail(
      email,
      invitation
        ? 'Your invitation to the TenCoinX admin'
        : 'Reset your TenCoinX admin password',
      text,
      `admin ${link.kind}`,
    );
  }

  /** A security alert (notification-content.ts writes the text). Throws when it could not be sent. */
  async sendSecurityAlert(
    email: string,
    displayName: string,
    subject: string,
    body: string,
  ): Promise<void> {
    const text = [`Hi ${displayName},`, '', body].join('\n');

    await this.sendEmail(email, `TenCoinX: ${subject}`, text, 'security alert');
  }

  /** D-039: to a frozen customer, whom no push reaches. Says that there is an answer, nothing of it and nothing of the account. */
  async sendSupportAnswerNotice(
    email: string,
    displayName: string,
    ticketNumber: string,
  ): Promise<boolean> {
    const text = [
      `Hi ${displayName},`,
      '',
      `There is an answer to your support request ${ticketNumber}. Open the TenCoinX app to read it.`,
    ].join('\n');

    return this.sendEmail(
      email,
      `TenCoinX: an answer to your support request ${ticketNumber}`,
      text,
      'support answer',
    );
  }

  /** False when email is not set up, so nothing was sent. Throws when sending failed. */
  private async sendEmail(
    to: string,
    subject: string,
    text: string,
    purpose: string,
  ): Promise<boolean> {
    const from = MAIL_FROM;
    const transporter = this.getSmtpTransporter();

    if (transporter && from) {
      try {
        await transporter.sendMail({ from, to, subject, text });
        return true;
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'unknown SMTP error';
        this.logger.error(
          `failed to send ${purpose} email: ${redactForLog(message)}`,
        );
        throw new Error(`could not send ${purpose} email`);
      }
    }

    this.logger.warn(
      `[dev mail] ${purpose} email was not sent (configure SMTP_* and MAIL_FROM to send via Mailtrap)`,
    );
    return false;

    /*
    // Resend API (disabled — using Mailtrap SMTP instead)
    const apiKey = process.env.RESEND_API_KEY;
    if (apiKey && from) {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ from, to: [to], subject, text }),
      });

      if (!response.ok) {
        const errorBody = await response.text();
        this.logger.error(`failed to send ${purpose} email to ${to}: ${errorBody}`);
        throw new Error(`could not send ${purpose} code`);
      }

      return;
    }
    */
  }

  private getSmtpTransporter(): Transporter | null {
    if (this.transporter) {
      return this.transporter;
    }

    const host = SMTP_HOST;
    const user = SMTP_USER;
    const pass = SMTP_PASSWORD;
    const port = SMTP_PORT;

    if (!host || !user || !pass) {
      return null;
    }

    this.transporter = nodemailer.createTransport({
      host,
      port: Number.isFinite(port) ? port : 2525,
      // secure: 'false',
      auth: { user, pass },
      // nodemailer waits minutes by default; the codes are sent while the customer waits.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });

    return this.transporter;
  }
}
