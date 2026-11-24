import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Client } from 'pg';
import { FitnessError } from '../../src/contracts.ts';
import type { AuthPrincipal } from '../../src/auth-contracts.ts';
import type { UserMutationContext, UserProfile } from '../../src/user-contracts.ts';
import { createRuntime } from '../../src/runtime.ts';
import { AuthPlugin } from '../../src/plugins/auth.ts';
import { ExerciseLibraryPlugin } from '../../src/plugins/exercise-library.ts';
import { HttpApiPlugin } from '../../src/plugins/http-api.ts';
import { LocalFilePlugin } from '../../src/plugins/local-file.ts';
import { PostgresPlugin } from '../../src/plugins/postgres.ts';
import { RecommendationPlugin } from '../../src/plugins/recommendation.ts';
import { UserDataProtectionPlugin } from '../../src/plugins/user-data-protection.ts';
import { UserDatabasePlugin } from '../../src/plugins/user-database.ts';
import { WearablesPlugin } from '../../src/plugins/wearables.ts';
import { WorkoutHistoryPlugin } from '../../src/plugins/workout-history.ts';
import {
  grantUserDatabaseAccess,
  initializeUserLookupKey,
  migrateUserDatabase,
  provisionUserTenant,
} from '../../src/user-migrations.ts';
import { Service, type Context } from 'cordis';
import type { FitnessVideo, VideoAssessmentRequest, VideoAssessmentResult } from '../../src/vision-contracts.ts';

/**
 * Isolated PostgreSQL integration test for migration 007 (`student_profiles`,
 * `recommendation_events`, `workout_feedbacks`) and `RecommendationPlugin`.
 */

const adminUrl = process.env.FITNESS_TEST_ADMIN_DATABASE_URL;
const runtimeUrl = process.env.FITNESS_TEST_DATABASE_URL;
if (!adminUrl || !runtimeUrl) {
  throw new Error('Use pnpm test:database; an isolated PostgreSQL cluster is required.');
}

const DATABASE = 'fitness_recommendation_test';
const RUNTIME_ROLE = 'fitness_users_runtime';

function onOwnDatabase(connectionString: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${DATABASE}`;
  return url.toString();
}

const adminDatabaseUrl = onOwnDatabase(adminUrl);
const runtimeDatabaseUrl = onOwnDatabase(runtimeUrl);

const key1 = randomBytes(32).toString('base64url');
const key2 = randomBytes(32).toString('base64url');
const lookupKey = randomBytes(32).toString('base64url');
const cryptoConfig = { keys: { key1, key2 }, activeKeyId: 'key1', lookupKey };
const baseProfile: UserProfile = { displayName: '推荐集成测试同学', locale: 'zh-CN', timeZone: 'Asia/Shanghai', avatarAssetId: null };
const mutation = (): UserMutationContext => ({ actorId: 'system:recommendation-test', operationId: randomUUID() });
const hasCode = (code: string) => (error: unknown) => error instanceof FitnessError && error.code === code;

class StubVideoPlugin extends Service implements FitnessVideo {
  static provide = 'fitnessVideo';
  constructor(ctx: Context) { super(ctx, 'fitnessVideo'); }
  async assess(_request: VideoAssessmentRequest): Promise<VideoAssessmentResult> {
    throw new FitnessError('VIDEO_INVALID', 'stub');
  }
}

let owner: ReturnType<typeof createRuntime>;
let app: ReturnType<typeof createRuntime>;
let baseUrl = '';
const tenantA = randomUUID();
const tenantB = randomUUID();
let userA = '';
let userB = '';
let tokenA = '';

const principalFor = (tenantId: string, userId: string): AuthPrincipal =>
  ({ schemaVersion: '1.0', tenantId, userId, sessionId: randomUUID() });

before(async () => {
  const admin = new Client({ connectionString: adminUrl!, ssl: false });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DATABASE}`);
  } finally {
    await admin.end();
  }

  owner = createRuntime();
  await owner.plugin(PostgresPlugin, { connectionString: adminDatabaseUrl, tls: 'local' }).await();
  await owner.plugin(UserDataProtectionPlugin, cryptoConfig).await();
  assert.deepEqual(await migrateUserDatabase(owner.fitnessDatabase), { applied: 7, version: 7 });
  await grantUserDatabaseAccess(owner.fitnessDatabase, RUNTIME_ROLE);
  await initializeUserLookupKey(owner.fitnessDatabase, owner.fitnessUserDataProtection);
  await provisionUserTenant(owner.fitnessDatabase, tenantA, 'Campus Tenant A');
  await provisionUserTenant(owner.fitnessDatabase, tenantB, 'Campus Tenant B');

  app = createRuntime();
  await app.plugin(PostgresPlugin, { connectionString: runtimeDatabaseUrl, tls: 'local' }).await();
  await app.plugin(UserDataProtectionPlugin, cryptoConfig).await();
  await app.plugin(UserDatabasePlugin).await();
  await app.plugin(WorkoutHistoryPlugin).await();
  await app.plugin(WearablesPlugin).await();
  await app.plugin(ExerciseLibraryPlugin).await();
  await app.plugin(LocalFilePlugin).await();
  await app.plugin(StubVideoPlugin).await();
  await app.plugin(AuthPlugin, { tenantId: tenantA }).await();
  await app.plugin(RecommendationPlugin).await();
  await app.plugin(HttpApiPlugin, {
    host: '127.0.0.1',
    port: 0,
    onListening: ({ host, port }) => { baseUrl = `http://${host}:${port}`; },
  }).await();

  const registered = await app.fitnessAuth.register({
    schemaVersion: '1.0',
    identity: { provider: 'email', subject: 'student-a@campus.edu.cn' },
    password: 'StrongPassword#2026',
    profile: { displayName: '大一同学A', locale: 'zh-CN', timeZone: 'Asia/Shanghai', avatarAssetId: null },
  });
  userA = registered.user.id;
  tokenA = registered.token;

  const createdB = await app.fitnessUsers.create({
    schemaVersion: '1.0',
    tenantId: tenantB,
    profile: baseProfile,
    mutation: mutation(),
  });
  userB = createdB.user.id;
});

after(async () => {
  if (app) await app.fiber.dispose();
  if (owner) await owner.fiber.dispose();
});

test('migration 007 tables enforce row level security and seal sensitive payloads', async () => {
  const tables = await owner.fitnessDatabase.transaction(tx => tx.query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>(`SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'fitness_users'
        AND c.relname IN ('student_profiles', 'recommendation_events', 'workout_feedbacks')
      ORDER BY c.relname`));
  assert.deepEqual(
    tables.rows.map(row => [row.relname, row.relrowsecurity, row.relforcerowsecurity]),
    [
      ['recommendation_events', true, true],
      ['student_profiles', true, true],
      ['workout_feedbacks', true, true],
    ],
  );

  const principalA = principalFor(tenantA, userA);
  const principalB = principalFor(tenantB, userB);

  const saved = await app.fitnessRecommendation.upsertProfile(principalA, {
    schemaVersion: '1.0',
    sex: 'female',
    gradeGroup: 'freshman-sophomore',
    goal: 'campus-test',
    level: 'beginner',
    weeklyDays: 4,
    equipment: ['body only'],
    discomfortAreas: ['knee'],
    safetyCheck: { hasRiskFlag: false, confirmed: true },
  });
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.discomfortAreas, ['knee']);

  // Stale expectedVersion must be rejected with optimistic lock error.
  await assert.rejects(
    app.fitnessRecommendation.upsertProfile(principalA, {
      schemaVersion: '1.0',
      sex: 'female',
      gradeGroup: 'freshman-sophomore',
      goal: 'campus-test',
      level: 'beginner',
      weeklyDays: 4,
      equipment: ['body only'],
      discomfortAreas: [],
      safetyCheck: { hasRiskFlag: false, confirmed: true },
      expectedVersion: 0,
    }),
    hasCode('PROFILE_VERSION_CONFLICT'),
  );

  // Tenant B cannot see Tenant A's profile (even if spoofed with userA's id under tenantB).
  assert.equal(await app.fitnessRecommendation.getProfile(principalB), null);
  assert.equal(await app.fitnessRecommendation.getProfile(principalFor(tenantB, userA)), null);

  // Raw database ciphertext must not expose plaintext profile details.
  const rawProfile = await owner.fitnessDatabase.transaction(async tx => {
    await tx.query("SELECT set_config('fitness.tenant_id', $1, true)", [tenantA]);
    return tx.query<{ sealed_profile: string }>(
      'SELECT sealed_profile FROM fitness_users.student_profiles WHERE tenant_id = $1 AND user_id = $2',
      [tenantA, userA],
    );
  });
  const sealed = rawProfile.rows[0]?.sealed_profile ?? '';
  assert.ok(sealed.startsWith('v1.'));
  assert.equal(sealed.includes('knee'), false);
  assert.equal(sealed.includes('campus-test'), false);
});

test('HTTP routes serve profile, closed-loop recommendations, and feedback with auth protection', async () => {
  // Unauthenticated access is rejected with 401.
  const unauth = await fetch(`${baseUrl}/api/recommendations/today`);
  assert.equal(unauth.status, 401);

  const authHeaders = {
    authorization: `Bearer ${tokenA}`,
    'content-type': 'application/json',
  };

  // Update profile via PUT /api/profile/fitness (version 1 -> 2, clear knee discomfort).
  const putRes = await fetch(`${baseUrl}/api/profile/fitness`, {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({
      schemaVersion: '1.0',
      sex: 'male',
      gradeGroup: 'freshman-sophomore',
      goal: 'campus-test',
      level: 'beginner',
      weeklyDays: 3,
      equipment: ['body only'],
      discomfortAreas: [],
      safetyCheck: { hasRiskFlag: false, confirmed: true },
      expectedVersion: 1,
    }),
  });
  assert.equal(putRes.status, 200);
  const updatedProfile = await putRes.json() as { version: number; sex: string };
  assert.equal(updatedProfile.version, 2);
  assert.equal(updatedProfile.sex, 'male');

  // Record a recent plank workout with a hip-sag finding, then fetch today's recommendation.
  const principalA = principalFor(tenantA, userA);
  const savedWorkout = await app.fitnessWorkoutHistory.record(principalA, {
    schemaVersion: '1.0',
    sessionId: 'int-plank-1',
    exercise: 'plank',
    targetRepetitions: 60,
    observedRepetitions: 35,
    source: 'video',
    score: {
      policy: { id: 'demo-plank-score', version: '0.1.0', kind: 'heuristic' },
      total: 74,
      formScore: 76,
      formLevel: 'minor-flaw',
      formLabel: '基本到位，有小细节可微调',
      findings: [{
        code: 'plank-hip-sag',
        severity: 'clear',
        summary: '平板支撑时腰部往下塌了',
        tip: '收紧肚子并夹紧臀部。',
      }],
      dimensions: [
        { key: 'completion', label: '支撑时长完成度', value: 0.6, weight: 0.2, points: 12 },
        { key: 'rangeOfMotion', label: '姿态标准度', value: 0.7, weight: 0.2, points: 14 },
        { key: 'stability', label: '稳定性', value: 0.8, weight: 0.3, points: 24 },
        { key: 'tempo', label: '单次持续时长', value: 0.8, weight: 0.3, points: 24 },
      ],
      quality: { observedRepetitions: 1, evaluatedRepetitions: 1, excludedRepetitions: 0 },
    },
    advice: {
      policy: { id: 'demo-workout-advice', version: '0.3.0', kind: 'heuristic' },
      items: [{ code: 'improve-range', message: '平板支撑时腰部往下塌了；收紧肚子并夹紧臀部。' }],
    },
  });

  const todayRes = await fetch(`${baseUrl}/api/recommendations/today`, {
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(todayRes.status, 200);
  const plan = await todayRes.json() as {
    recommendationId: string;
    profileComplete: boolean;
    items: { exerciseId: string; channel: string }[];
  };
  assert.equal(plan.profileComplete, true);
  assert.equal(plan.items[0]?.channel, 'corrective');
  assert.equal(plan.items[0]?.exerciseId, 'Dead_Bug');

  // Submit post-workout feeling feedback and verify persistence + encryption.
  const fbRes = await fetch(`${baseUrl}/api/recommendations/feedback`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      schemaVersion: '1.0',
      exercise: 'Dead_Bug',
      action: 'completed',
      feeling: 'hard',
      workoutId: savedWorkout.id,
      recommendationId: plan.recommendationId,
      note: '最后几下腰有点酸',
    }),
  });
  assert.equal(fbRes.status, 201);
  const fb = await fbRes.json() as { id: string; feeling: string; note: string };
  assert.equal(fb.feeling, 'hard');
  assert.equal(fb.note, '最后几下腰有点酸');

  const listFbRes = await fetch(`${baseUrl}/api/recommendations/feedback?limit=5`, {
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(listFbRes.status, 200);
  const listed = await listFbRes.json() as { items: { id: string }[] };
  assert.equal(listed.items[0]?.id, fb.id);

  // Verify raw feedback note is encrypted in PostgreSQL.
  const rawFb = await owner.fitnessDatabase.transaction(async tx => {
    await tx.query("SELECT set_config('fitness.tenant_id', $1, true)", [tenantA]);
    return tx.query<{ sealed_feedback: string }>(
      'SELECT sealed_feedback FROM fitness_users.workout_feedbacks WHERE tenant_id = $1 AND id = $2',
      [tenantA, fb.id],
    );
  });
  assert.ok(rawFb.rows[0]?.sealed_feedback.startsWith('v1.'));
  assert.equal(rawFb.rows[0]?.sealed_feedback.includes('腰有点酸'), false);
});
