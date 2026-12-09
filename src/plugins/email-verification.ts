import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { Service, type Context } from 'cordis';
import { AUTH_PASSWORD_MIN_CODEPOINTS } from '../auth-contracts.ts';
import { FitnessError } from '../contracts.ts';
import { jsonResponse, type HttpRequest, type HttpResponse } from '../http-contracts.ts';
import {
  EMAIL_VERIFICATION_CODE_LENGTH,
  EMAIL_VERIFICATION_PURPOSES,
  type AuthPublicConfig,
  type EmailCodeSendInput,
  type EmailCodeSendResult,
  type EmailCodeVerifyInput,
  type EmailVerificationPurpose,
  type FitnessEmailVerification,
  type FitnessMailer,
} from '../mail-contracts.ts';
import { identity as validateIdentity } from '../user-validation.ts';

/**
 * Email verification code plugin (`fitnessEmailVerification`).
 *
 * Generates 6-digit numeric codes via `crypto.randomInt`, stores only
 * per-code random-salted SHA-256 digests in a bounded in-memory map (zero
 * plaintext codes stored or logged, zero database migration required),
 * enforces resend cooldowns, expiry TTLs, and max failed attempts, and
 * registers public `GET /api/auth/config` and `POST /api/auth/email-code`
 * on the shared HTTP entry point.
 */

export interface EmailVerificationConfig {
  readonly requireEmailCode?: boolean;
  readonly ttlMinutes?: number;
  readonly cooldownSeconds?: number;
  readonly maxAttempts?: number;
  readonly maxEntries?: number;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
}

interface StoredCodeRecord {
  readonly salt: Buffer;
  readonly digest: Buffer;
  readonly sentAtMs: number;
  readonly expiresAtMs: number;
  attempts: number;
}

const DEFAULT_TTL_MINUTES = 10;
const DEFAULT_COOLDOWN_SECONDS = 60;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_MAX_ENTRIES = 10_000;
const CODE_PATTERN = /^\d{6}$/;

function parseBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return fallback;
}

function parseIntSetting(value: unknown, fallback: number, min: number, max: number, name: string): number {
  const raw = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isInteger(raw) || raw < min || raw > max) {
    throw new FitnessError('INVALID_ARGUMENTS', `${name} 必须是 ${min}–${max} 的整数`);
  }
  return raw;
}

function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new FitnessError('INVALID_ARGUMENTS', '邮箱地址必须是字符串');
  }
  try {
    return validateIdentity({ provider: 'email', subject: raw, verified: false }).subject;
  } catch (error) {
    if (error instanceof FitnessError && error.code === 'USER_INVALID') {
      throw new FitnessError('INVALID_ARGUMENTS', '邮箱格式无效');
    }
    throw error;
  }
}

function validatePurpose(raw: unknown): EmailVerificationPurpose {
  if (typeof raw !== 'string' || !(EMAIL_VERIFICATION_PURPOSES as readonly string[]).includes(raw)) {
    throw new FitnessError('INVALID_ARGUMENTS', `purpose 仅支持 ${EMAIL_VERIFICATION_PURPOSES.join(' 或 ')}`);
  }
  return raw as EmailVerificationPurpose;
}

function hashCode(salt: Buffer, purpose: EmailVerificationPurpose, email: string, code: string): Buffer {
  return createHash('sha256')
    .update(salt)
    .update(`:${purpose}:${email}:${code}`, 'utf8')
    .digest();
}

function buildVerificationEmail(
  purpose: EmailVerificationPurpose,
  code: string,
  ttlMinutes: number,
): { subject: string; text: string; html: string } {
  const isReset = purpose === 'reset-password';
  const subject = isReset ? '【体适能管家】重置密码验证码' : '【体适能管家】注册邮箱验证码';
  const title = isReset ? '体适能管家 · 重置密码验证' : '体适能管家 · 邮箱验证';
  const actionText = isReset
    ? '您正在重置「体适能管家」账号的登录密码'
    : '您正在注册「体适能管家」账号';
  const tailText = isReset
    ? '如果这不是您本人的操作，请勿泄露此验证码并尽快检查账号安全。'
    : '如果这不是您本人的操作，请忽略此邮件。';
  const text = [
    '您好！',
    '',
    `${actionText}，本次邮箱验证码为：${code}`,
    `验证码在 ${ttlMinutes} 分钟内有效，请勿泄露给他人。`,
    '',
    tailText,
  ].join('\n');
  const html = [
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2937;">',
    `<h2 style="margin:0 0 12px;font-size:20px;color:#0f766e;">${title}</h2>`,
    `<p style="margin:0 0 16px;font-size:14px;line-height:1.6;">${actionText}，请在应用内输入以下 6 位验证码：</p>`,
    `<div style="font-size:32px;font-weight:700;letter-spacing:8px;text-align:center;padding:16px 20px;background:#f0fdfa;border:1px solid #99f6e4;border-radius:12px;color:#0f766e;margin:16px 0;">${code}</div>`,
    `<p style="margin:16px 0 0;font-size:13px;color:#6b7280;">验证码将在 <strong>${ttlMinutes} 分钟</strong>内有效，且仅可使用一次。${tailText}</p>`,
    '</div>',
  ].join('');
  return { subject, text, html };
}

export class EmailVerificationPlugin extends Service implements FitnessEmailVerification {
  static provide = 'fitnessEmailVerification';

  private readonly requireEmailCode: boolean;
  private readonly ttlMinutes: number;
  private readonly cooldownSeconds: number;
  private readonly maxAttempts: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly records = new Map<string, StoredCodeRecord>();
  private closed = false;

  constructor(ctx: Context, config: EmailVerificationConfig = {}) {
    super(ctx, 'fitnessEmailVerification');
    this.requireEmailCode = parseBool(
      config.requireEmailCode ?? process.env.FITNESS_AUTH_REQUIRE_EMAIL_CODE,
      false,
    );
    this.ttlMinutes = parseIntSetting(
      config.ttlMinutes ?? process.env.FITNESS_EMAIL_CODE_TTL_MINUTES,
      DEFAULT_TTL_MINUTES,
      1,
      60,
      'FITNESS_EMAIL_CODE_TTL_MINUTES',
    );
    this.cooldownSeconds = parseIntSetting(
      config.cooldownSeconds ?? process.env.FITNESS_EMAIL_CODE_COOLDOWN_SECONDS,
      DEFAULT_COOLDOWN_SECONDS,
      5,
      600,
      'FITNESS_EMAIL_CODE_COOLDOWN_SECONDS',
    );
    this.maxAttempts = parseIntSetting(config.maxAttempts, DEFAULT_MAX_ATTEMPTS, 1, 20, 'maxAttempts');
    this.maxEntries = parseIntSetting(config.maxEntries, DEFAULT_MAX_ENTRIES, 10, 100_000, 'maxEntries');
    this.now = config.now ?? (() => Date.now());

    ctx.effect(() => () => {
      this.closed = true;
      this.records.clear();
    });

    ctx.inject(['fitnessHttp'], sub => {
      sub.effect(() => sub.fitnessHttp.register({
        method: 'GET',
        path: '/api/auth/config',
        handler: () => this.handleGetConfig(),
      }));
      sub.effect(() => sub.fitnessHttp.register({
        method: 'POST',
        path: '/api/auth/email-code',
        handler: request => this.handleSendCode(request),
      }));
    });
  }

  private mailer(): FitnessMailer | undefined {
    return this.ctx.reflect.get('fitnessMailer', true) as FitnessMailer | undefined;
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, entry] of this.records.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        this.records.delete(key);
      }
    }
  }

  getConfig(): AuthPublicConfig {
    const enabled = this.mailer() !== undefined;
    return Object.freeze({
      schemaVersion: '1.0' as const,
      emailVerificationRequired: this.requireEmailCode,
      emailVerificationEnabled: enabled,
      codeLength: EMAIL_VERIFICATION_CODE_LENGTH,
      cooldownSeconds: this.cooldownSeconds,
      passwordMinLength: AUTH_PASSWORD_MIN_CODEPOINTS,
    });
  }

  async sendCode(input: EmailCodeSendInput): Promise<EmailCodeSendResult> {
    if (this.closed) throw new FitnessError('CANCELLED', '邮箱验证插件已卸载');
    const email = normalizeEmail(input.email);
    const purpose = validatePurpose(input.purpose);
    const mailer = this.mailer();
    if (!mailer) {
      throw new FitnessError('AUTH_EMAIL_UNAVAILABLE', '服务端未启用邮箱验证码服务');
    }

    const nowMs = this.now();
    this.pruneExpired(nowMs);
    const key = `${purpose}:${email}`;
    const existing = this.records.get(key);
    if (existing) {
      const elapsedMs = nowMs - existing.sentAtMs;
      const cooldownMs = this.cooldownSeconds * 1000;
      if (elapsedMs < cooldownMs) {
        const remaining = Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 1000));
        throw new FitnessError('AUTH_CODE_RATE_LIMITED', `发送过于频繁，请 ${remaining} 秒后再试`);
      }
    }

    const code = String(randomInt(100_000, 1_000_000));
    const salt = randomBytes(16);
    const digest = hashCode(salt, purpose, email, code);
    const content = buildVerificationEmail(purpose, code, this.ttlMinutes);

    await mailer.sendMail({
      to: email,
      subject: content.subject,
      text: content.text,
      html: content.html,
    });

    if (this.closed) throw new FitnessError('CANCELLED', '邮箱验证插件已卸载');

    const sentAtMs = this.now();
    this.pruneExpired(sentAtMs);
    this.records.delete(key);
    while (this.records.size >= this.maxEntries) {
      const oldestKey = this.records.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      this.records.delete(oldestKey);
    }
    this.records.set(key, {
      salt,
      digest,
      sentAtMs,
      expiresAtMs: sentAtMs + this.ttlMinutes * 60 * 1000,
      attempts: 0,
    });

    return Object.freeze({
      schemaVersion: '1.0' as const,
      sent: true as const,
      expiresInSeconds: this.ttlMinutes * 60,
      cooldownSeconds: this.cooldownSeconds,
    });
  }

  verifyAndConsume(input: EmailCodeVerifyInput): void {
    if (this.closed) throw new FitnessError('CANCELLED', '邮箱验证插件已卸载');
    const email = normalizeEmail(input.email);
    const purpose = validatePurpose(input.purpose);
    if (typeof input.code !== 'string' || !CODE_PATTERN.test(input.code.trim())) {
      throw new FitnessError('AUTH_CODE_INVALID', '验证码必须是 6 位数字');
    }
    const code = input.code.trim();
    const nowMs = this.now();
    const key = `${purpose}:${email}`;
    const record = this.records.get(key);
    if (!record) {
      throw new FitnessError('AUTH_CODE_INVALID', '验证码无效或已使用，请重新获取');
    }
    if (nowMs > record.expiresAtMs) {
      this.records.delete(key);
      throw new FitnessError('AUTH_CODE_EXPIRED', '验证码已过期，请重新获取');
    }
    const candidate = hashCode(record.salt, purpose, email, code);
    const matched = candidate.length === record.digest.length && timingSafeEqual(candidate, record.digest);
    if (matched) {
      this.records.delete(key);
      return;
    }
    record.attempts += 1;
    if (record.attempts >= this.maxAttempts) {
      this.records.delete(key);
      throw new FitnessError('AUTH_CODE_INVALID', '验证码错误次数过多，已失效，请重新获取');
    }
    throw new FitnessError('AUTH_CODE_INVALID', '验证码错误，请核对后重试');
  }

  private handleGetConfig(): HttpResponse {
    return {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-cache',
      },
      body: JSON.stringify(this.getConfig()),
    };
  }

  private async handleSendCode(request: HttpRequest): Promise<HttpResponse> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(request.body);
    } catch {
      throw new FitnessError('INVALID_ARGUMENTS', '请求体必须是合法 JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new FitnessError('INVALID_ARGUMENTS', '请求体必须是 JSON 对象');
    }
    const body = parsed as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (key !== 'email' && key !== 'purpose') {
        throw new FitnessError('INVALID_ARGUMENTS', `未知字段：${key}`);
      }
    }
    const purpose = body.purpose === undefined ? 'register' : validatePurpose(body.purpose);
    const result = await this.sendCode({ email: body.email as string, purpose });
    return jsonResponse(200, result);
  }
}
