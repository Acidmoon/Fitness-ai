import type {} from 'cordis';

/**
 * Outbound mail transport and email verification code contracts.
 *
 * `fitnessMailer` owns SMTP transport only; `fitnessEmailVerification` owns
 * code generation, salted hashing, rate limiting, expiry, and HTTP exposure.
 * Neither stores nor logs plaintext verification codes or SMTP credentials.
 */

export interface MailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
}

export interface FitnessMailer {
  sendMail(message: MailMessage): Promise<void>;
}

export type EmailVerificationPurpose = 'register' | 'reset-password';

export const EMAIL_VERIFICATION_PURPOSES: readonly EmailVerificationPurpose[] = Object.freeze([
  'register',
  'reset-password',
]);
export const EMAIL_VERIFICATION_CODE_LENGTH = 6 as const;

export interface AuthPublicConfig {
  readonly schemaVersion: '1.0';
  readonly emailVerificationRequired: boolean;
  readonly emailVerificationEnabled: boolean;
  readonly codeLength: typeof EMAIL_VERIFICATION_CODE_LENGTH;
  readonly cooldownSeconds: number;
  readonly passwordMinLength: number;
}

export interface EmailCodeSendInput {
  readonly email: string;
  readonly purpose: EmailVerificationPurpose;
}

export interface EmailCodeSendResult {
  readonly schemaVersion: '1.0';
  readonly sent: true;
  readonly expiresInSeconds: number;
  readonly cooldownSeconds: number;
}

export interface EmailCodeVerifyInput {
  readonly email: string;
  readonly purpose: EmailVerificationPurpose;
  readonly code: string;
}

export interface FitnessEmailVerification {
  getConfig(): AuthPublicConfig;
  sendCode(input: EmailCodeSendInput): Promise<EmailCodeSendResult>;
  verifyAndConsume(input: EmailCodeVerifyInput): void;
}

declare module 'cordis' {
  interface Context {
    fitnessMailer: FitnessMailer;
    fitnessEmailVerification: FitnessEmailVerification;
  }
}
