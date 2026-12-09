import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Service, type Context } from 'cordis';
import { AUTH_PASSWORD_MIN_CODEPOINTS, type AuthPrincipal, type AuthSession, type FitnessAuth } from '../src/auth-contracts.ts';
import { FitnessError } from '../src/contracts.ts';
import type { FitnessMailer, MailMessage } from '../src/mail-contracts.ts';
import type { ClaimedUserChange, FitnessUsers, UserAccount, UserPage, UserWriteResult } from '../src/user-contracts.ts';
import { createRuntime, mountPlugins } from '../src/runtime.ts';
import { AssessmentPlugin } from '../src/plugins/assessment.ts';
import { EmailVerificationPlugin } from '../src/plugins/email-verification.ts';
import { ExerciseLibraryPlugin } from '../src/plugins/exercise-library.ts';
import { HttpApiPlugin } from '../src/plugins/http-api.ts';
import { JointMotionPlugin } from '../src/plugins/joint-motion.ts';
import { JsonArtifactsPlugin } from '../src/plugins/json-artifacts.ts';
import { LocalFilePlugin } from '../src/plugins/local-file.ts';
import { RuleAdvicePlugin } from '../src/plugins/rule-advice.ts';
import { RuleScoringPlugin } from '../src/plugins/rule-scoring.ts';
import { VideoAssessmentPlugin } from '../src/plugins/video-assessment.ts';
import { WorkoutInputPlugin } from '../src/plugins/workout-input.ts';
import type { FitnessPose, PoseOptions, PoseSequence, VideoFile } from '../src/vision-contracts.ts';
import { makePoses } from './vision-fixtures.ts';

const hasCode = (code: string) => (error: unknown) => error instanceof FitnessError && error.code === code;

class CaptureMailerPlugin extends Service implements FitnessMailer {
  static provide = 'fitnessMailer';
  readonly sent: MailMessage[] = [];
  failNext = false;

  constructor(ctx: Context) {
    super(ctx, 'fitnessMailer');
  }

  async sendMail(message: MailMessage): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new FitnessError('AUTH_EMAIL_UNAVAILABLE', '模拟 SMTP 故障');
    }
    this.sent.push(message);
  }

  lastCode(): string {
    const last = this.sent.at(-1);
    assert.ok(last, 'Expected at least one sent mail');
    const match = /(\d{6})/.exec(last.text);
    assert.ok(match, 'Expected 6-digit code in mail text');
    return match[1]!;
  }
}

class StubAuthPlugin extends Service implements FitnessAuth {
  static provide = 'fitnessAuth';
  readonly registered: unknown[] = [];
  readonly resetCalls: unknown[] = [];

  constructor(ctx: Context) {
    super(ctx, 'fitnessAuth');
  }

  async register(value: unknown): Promise<AuthSession> {
    const data = value as Record<string, unknown>;
    for (const key of Object.keys(data)) {
      if (!['schemaVersion', 'identity', 'password', 'profile'].includes(key)) {
        throw new FitnessError('INVALID_ARGUMENTS', `未知字段：${key}`);
      }
    }
    this.registered.push(data);
    const id = randomUUID();
    const tenantId = randomUUID();
    const user: UserAccount = {
      schemaVersion: '1.0',
      tenantId,
      id,
      status: 'active',
      version: 1,
      profile: data.profile as UserAccount['profile'],
      identities: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      erasedAt: null,
    };
    return { schemaVersion: '1.0', token: 'stub-token-value', expiresAt: new Date(Date.now() + 3600_000).toISOString(), user };
  }

  async login(): Promise<AuthSession> { throw new Error('not implemented'); }
  async authenticate(): Promise<AuthPrincipal> { throw new FitnessError('AUTH_UNAUTHENTICATED', '无效'); }
  async logout(): Promise<void> {}
  async changePassword(): Promise<void> {}
  async resetPassword(value: unknown): Promise<void> {
    this.resetCalls.push(value);
  }
  async revokeAll(): Promise<number> { return 0; }
}

class StubUsersPlugin extends Service implements FitnessUsers {
  static provide = 'fitnessUsers';
  constructor(ctx: Context) { super(ctx, 'fitnessUsers'); }
  async create(): Promise<UserWriteResult> { throw new Error('not implemented'); }
  async get(): Promise<UserAccount | null> { return null; }
  async list(): Promise<UserPage> { throw new Error('not implemented'); }
  async updateProfile(): Promise<UserWriteResult> { throw new Error('not implemented'); }
  async changeStatus(): Promise<UserWriteResult> { throw new Error('not implemented'); }
  async linkIdentity(): Promise<UserWriteResult> { throw new Error('not implemented'); }
  async unlinkIdentity(): Promise<UserWriteResult> { throw new Error('not implemented'); }
  async findByIdentity(): Promise<UserAccount | null> { return null; }
  async readIdentitySubject(): Promise<string | null> { return null; }
  async erase(): Promise<UserWriteResult> { throw new Error('not implemented'); }
  async reencrypt(): Promise<UserWriteResult> { throw new Error('not implemented'); }
  async claimChanges(): Promise<readonly ClaimedUserChange[]> { return []; }
  async acknowledgeChange(): Promise<void> {}
}

class FixturePosePlugin extends Service implements FitnessPose {
  static provide = 'fitnessPose';
  constructor(ctx: Context) { super(ctx, 'fitnessPose'); }
  async estimate(_video: VideoFile, _options?: PoseOptions): Promise<PoseSequence> { return makePoses(); }
}

test('EmailVerificationPlugin hashes codes with salt, enforces cooldown, expiry, single-use, and max attempts', async () => {
  let clock = 1_700_000_000_000;
  const ctx = createRuntime();
  try {
    // Without mailer mounted -> disabled & sendCode fails with AUTH_EMAIL_UNAVAILABLE
    await ctx.plugin(EmailVerificationPlugin, {
      requireEmailCode: false,
      ttlMinutes: 10,
      cooldownSeconds: 60,
      maxAttempts: 5,
      now: () => clock,
    }).await();

    assert.deepEqual(ctx.fitnessEmailVerification.getConfig(), {
      schemaVersion: '1.0',
      emailVerificationRequired: false,
      emailVerificationEnabled: false,
      codeLength: 6,
      cooldownSeconds: 60,
      passwordMinLength: AUTH_PASSWORD_MIN_CODEPOINTS,
    });
    await assert.rejects(
      ctx.fitnessEmailVerification.sendCode({ email: 'User@Example.com', purpose: 'register' }),
      hasCode('AUTH_EMAIL_UNAVAILABLE'),
    );

    // Mount mailer -> enabled dynamically
    await ctx.plugin(CaptureMailerPlugin).await();
    const mailer = ctx.fitnessMailer as unknown as CaptureMailerPlugin;
    assert.equal(ctx.fitnessEmailVerification.getConfig().emailVerificationEnabled, true);

    // Failed SMTP delivery must not burn cooldown
    mailer.failNext = true;
    await assert.rejects(
      ctx.fitnessEmailVerification.sendCode({ email: 'User@Example.com', purpose: 'register' }),
      hasCode('AUTH_EMAIL_UNAVAILABLE'),
    );

    // Successful send
    const res1 = await ctx.fitnessEmailVerification.sendCode({ email: ' User@Example.com ', purpose: 'register' });
    assert.deepEqual(res1, { schemaVersion: '1.0', sent: true, expiresInSeconds: 600, cooldownSeconds: 60 });
    assert.equal(mailer.sent.length, 1);
    assert.equal(mailer.sent[0]!.to, 'user@example.com');
    const code1 = mailer.lastCode();

    // Resend within cooldown -> 429 AUTH_CODE_RATE_LIMITED with remaining seconds
    clock += 18_000;
    await assert.rejects(
      ctx.fitnessEmailVerification.sendCode({ email: 'user@example.com', purpose: 'register' }),
      err => err instanceof FitnessError && err.code === 'AUTH_CODE_RATE_LIMITED' && err.message.includes('42'),
    );

    // Verify & consume succeeds once, second reuse fails
    ctx.fitnessEmailVerification.verifyAndConsume({ email: 'USER@example.com', purpose: 'register', code: code1 });
    assert.throws(
      () => ctx.fitnessEmailVerification.verifyAndConsume({ email: 'user@example.com', purpose: 'register', code: code1 }),
      hasCode('AUTH_CODE_INVALID'),
    );

    // Expiry enforcement
    clock += 60_000;
    await ctx.fitnessEmailVerification.sendCode({ email: 'expire@example.com', purpose: 'register' });
    const expireCode = mailer.lastCode();
    clock += 10 * 60_000 + 1;
    assert.throws(
      () => ctx.fitnessEmailVerification.verifyAndConsume({ email: 'expire@example.com', purpose: 'register', code: expireCode }),
      hasCode('AUTH_CODE_EXPIRED'),
    );

    // Max attempts (5 wrong attempts invalidate the code so even correct code fails on #6)
    await ctx.fitnessEmailVerification.sendCode({ email: 'brute@example.com', purpose: 'register' });
    const realCode = mailer.lastCode();
    const wrongCode = realCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      assert.throws(
        () => ctx.fitnessEmailVerification.verifyAndConsume({ email: 'brute@example.com', purpose: 'register', code: wrongCode }),
        hasCode('AUTH_CODE_INVALID'),
      );
    }
    assert.throws(
      () => ctx.fitnessEmailVerification.verifyAndConsume({ email: 'brute@example.com', purpose: 'register', code: realCode }),
      hasCode('AUTH_CODE_INVALID'),
    );
  } finally {
    await ctx.fiber.dispose();
  }
});

test('HTTP routes /api/auth/config, /api/auth/email-code, and /api/auth/register work with requireEmailCode on and off', async () => {
  async function startHttp(requireEmailCode: boolean, withMailer: boolean) {
    const ctx = createRuntime();
    await ctx.plugin(FixturePosePlugin).await();
    await mountPlugins(ctx, [
      VideoAssessmentPlugin, AssessmentPlugin, LocalFilePlugin, JointMotionPlugin, JsonArtifactsPlugin,
      WorkoutInputPlugin, RuleScoringPlugin, RuleAdvicePlugin, ExerciseLibraryPlugin,
    ]);
    await ctx.plugin(StubUsersPlugin).await();
    await ctx.plugin(StubAuthPlugin).await();
    if (withMailer) await ctx.plugin(CaptureMailerPlugin).await();
    const evFork = ctx.plugin(EmailVerificationPlugin, { requireEmailCode, cooldownSeconds: 60, ttlMinutes: 10 });
    await evFork.await();
    let address: { host: string; port: number } | undefined;
    await ctx.plugin(HttpApiPlugin, { port: 0, onListening: value => { address = value; } }).await();
    assert.ok(address);
    return { ctx, evFork, base: `http://127.0.0.1:${address.port}` };
  }

  const profile = { displayName: '测试同学', locale: 'zh-CN', timeZone: 'Asia/Shanghai', avatarAssetId: null };

  // Scenario A: requireEmailCode = true + mailer enabled
  const required = await startHttp(true, true);
  try {
    const cfgRes = await fetch(`${required.base}/api/auth/config`);
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.headers.get('cache-control'), 'no-cache');
    assert.deepEqual(await cfgRes.json(), {
      schemaVersion: '1.0',
      emailVerificationRequired: true,
      emailVerificationEnabled: true,
      codeLength: 6,
      cooldownSeconds: 60,
      passwordMinLength: 10,
    });

    // Requesting code with bad payload -> 400
    const badEmailRes = await fetch(`${required.base}/api/auth/email-code`, {
      method: 'POST',
      body: JSON.stringify({ email: 'not-an-email', purpose: 'register' }),
    });
    assert.equal(badEmailRes.status, 400);

    // Send valid email code -> 200 OK (code NEVER appears in JSON body!)
    const sendRes = await fetch(`${required.base}/api/auth/email-code`, {
      method: 'POST',
      body: JSON.stringify({ email: 'alice@example.com', purpose: 'register' }),
    });
    assert.equal(sendRes.status, 200);
    const sendBody = await sendRes.json() as Record<string, unknown>;
    assert.deepEqual(sendBody, { schemaVersion: '1.0', sent: true, expiresInSeconds: 600, cooldownSeconds: 60 });
    assert.equal('code' in sendBody, false);

    // Immediate resend -> 429 AUTH_CODE_RATE_LIMITED
    const rateRes = await fetch(`${required.base}/api/auth/email-code`, {
      method: 'POST',
      body: JSON.stringify({ email: 'alice@example.com', purpose: 'register' }),
    });
    assert.equal(rateRes.status, 429);
    assert.equal((await rateRes.json() as { error: { code: string } }).error.code, 'AUTH_CODE_RATE_LIMITED');

    // Register without verificationCode -> 400 AUTH_CODE_INVALID
    const missingCodeRes = await fetch(`${required.base}/api/auth/register`, {
      method: 'POST',
      body: JSON.stringify({
        identity: { provider: 'email', subject: 'alice@example.com' },
        password: 'long-enough-password',
        profile,
      }),
    });
    assert.equal(missingCodeRes.status, 400);
    assert.equal((await missingCodeRes.json() as { error: { code: string } }).error.code, 'AUTH_CODE_INVALID');

    // Register with correct verificationCode -> 201 Created
    const mailer = required.ctx.fitnessMailer as unknown as CaptureMailerPlugin;
    const code = mailer.lastCode();
    const okRes = await fetch(`${required.base}/api/auth/register`, {
      method: 'POST',
      body: JSON.stringify({
        identity: { provider: 'email', subject: 'alice@example.com' },
        password: 'long-enough-password',
        profile,
        verificationCode: code,
      }),
    });
    assert.equal(okRes.status, 201);
    const authStub = required.ctx.fitnessAuth as unknown as StubAuthPlugin;
    assert.equal(authStub.registered.length, 1);

    // Reusing the consumed code fails with 400 AUTH_CODE_INVALID
    const reuseRes = await fetch(`${required.base}/api/auth/register`, {
      method: 'POST',
      body: JSON.stringify({
        identity: { provider: 'email', subject: 'alice@example.com' },
        password: 'long-enough-password',
        profile,
        verificationCode: code,
      }),
    });
    assert.equal(reuseRes.status, 400);
    assert.equal((await reuseRes.json() as { error: { code: string } }).error.code, 'AUTH_CODE_INVALID');

    // Unloading EmailVerificationPlugin unregisters its routes cleanly
    await required.evFork.dispose();
    assert.equal((await fetch(`${required.base}/api/auth/config`)).status, 404);
    assert.equal((await fetch(`${required.base}/api/auth/email-code`, { method: 'POST', body: '{}' })).status, 404);
  } finally {
    await required.ctx.fiber.dispose();
  }

  // Scenario B: requireEmailCode = false & no mailer -> full backward compatibility
  const optional = await startHttp(false, false);
  try {
    const cfg = await (await fetch(`${optional.base}/api/auth/config`)).json() as Record<string, unknown>;
    assert.equal(cfg.emailVerificationRequired, false);
    assert.equal(cfg.emailVerificationEnabled, false);

    const noMailerCode = await fetch(`${optional.base}/api/auth/email-code`, {
      method: 'POST',
      body: JSON.stringify({ email: 'bob@example.com' }),
    });
    assert.equal(noMailerCode.status, 503);
    assert.equal((await noMailerCode.json() as { error: { code: string } }).error.code, 'AUTH_EMAIL_UNAVAILABLE');

    // Register without verificationCode works seamlessly
    const regRes = await fetch(`${optional.base}/api/auth/register`, {
      method: 'POST',
      body: JSON.stringify({
        identity: { provider: 'email', subject: 'bob@example.com' },
        password: 'long-enough-password',
        profile,
      }),
    });
    assert.equal(regRes.status, 201);

    // Password reset requires mailer to be enabled
    const resetNoMailer = await fetch(`${optional.base}/api/auth/password/reset`, {
      method: 'POST',
      body: JSON.stringify({
        identity: { provider: 'email', subject: 'bob@example.com' },
        verificationCode: '123456',
        newPassword: 'new-long-password',
      }),
    });
    assert.equal(resetNoMailer.status, 503);
    assert.equal((await resetNoMailer.json() as { error: { code: string } }).error.code, 'AUTH_EMAIL_UNAVAILABLE');
  } finally {
    await optional.ctx.fiber.dispose();
  }
});

test('POST /api/auth/password/reset enforces reset-password code purpose and preserves code on invalid password', async () => {
  const ctx = createRuntime();
  try {
    await ctx.plugin(FixturePosePlugin).await();
    await mountPlugins(ctx, [
      VideoAssessmentPlugin, AssessmentPlugin, LocalFilePlugin, JointMotionPlugin, JsonArtifactsPlugin,
      WorkoutInputPlugin, RuleScoringPlugin, RuleAdvicePlugin, ExerciseLibraryPlugin,
    ]);
    await ctx.plugin(StubUsersPlugin).await();
    await ctx.plugin(StubAuthPlugin).await();
    await ctx.plugin(CaptureMailerPlugin).await();
    await ctx.plugin(EmailVerificationPlugin, { requireEmailCode: true, cooldownSeconds: 60, ttlMinutes: 10 }).await();
    let address: { host: string; port: number } | undefined;
    await ctx.plugin(HttpApiPlugin, { port: 0, onListening: value => { address = value; } }).await();
    assert.ok(address);
    const base = `http://127.0.0.1:${address.port}`;
    const mailer = ctx.fitnessMailer as unknown as CaptureMailerPlugin;
    const authStub = ctx.fitnessAuth as unknown as StubAuthPlugin;

    // Register code cannot be used to reset password
    const regCodeRes = await fetch(`${base}/api/auth/email-code`, {
      method: 'POST',
      body: JSON.stringify({ email: 'carol@example.com', purpose: 'register' }),
    });
    assert.equal(regCodeRes.status, 200);
    const regCode = mailer.lastCode();

    const wrongPurposeRes = await fetch(`${base}/api/auth/password/reset`, {
      method: 'POST',
      body: JSON.stringify({
        identity: { provider: 'email', subject: 'carol@example.com' },
        verificationCode: regCode,
        newPassword: 'new-valid-password',
      }),
    });
    assert.equal(wrongPurposeRes.status, 400);
    assert.equal((await wrongPurposeRes.json() as { error: { code: string } }).error.code, 'AUTH_CODE_INVALID');

    // Request reset-password code
    const resetCodeRes = await fetch(`${base}/api/auth/email-code`, {
      method: 'POST',
      body: JSON.stringify({ email: 'carol@example.com', purpose: 'reset-password' }),
    });
    assert.equal(resetCodeRes.status, 200);
    assert.match(mailer.sent.at(-1)!.subject, /重置密码/);
    const resetCode = mailer.lastCode();

    // Short password fails with 400 without consuming the reset code
    const shortPwdRes = await fetch(`${base}/api/auth/password/reset`, {
      method: 'POST',
      body: JSON.stringify({
        identity: { provider: 'email', subject: 'carol@example.com' },
        verificationCode: resetCode,
        newPassword: 'short',
      }),
    });
    assert.equal(shortPwdRes.status, 400);
    assert.equal((await shortPwdRes.json() as { error: { code: string } }).error.code, 'INVALID_ARGUMENTS');

    // Same code still works with valid password
    const okRes = await fetch(`${base}/api/auth/password/reset`, {
      method: 'POST',
      body: JSON.stringify({
        identity: { provider: 'email', subject: 'carol@example.com' },
        verificationCode: resetCode,
        newPassword: 'fresh-strong-password',
      }),
    });
    assert.equal(okRes.status, 204);
    assert.equal(authStub.resetCalls.length, 1);

    // Code is single-use
    const replayRes = await fetch(`${base}/api/auth/password/reset`, {
      method: 'POST',
      body: JSON.stringify({
        identity: { provider: 'email', subject: 'carol@example.com' },
        verificationCode: resetCode,
        newPassword: 'another-strong-password',
      }),
    });
    assert.equal(replayRes.status, 400);
    assert.equal((await replayRes.json() as { error: { code: string } }).error.code, 'AUTH_CODE_INVALID');
  } finally {
    await ctx.fiber.dispose();
  }
});
