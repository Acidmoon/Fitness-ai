import { randomUUID } from 'node:crypto';
import { Service, type Context } from 'cordis';
import { FitnessError } from '../contracts.ts';
import type { AuthPrincipal, FitnessAuth } from '../auth-contracts.ts';
import type { DatabaseRow, DatabaseSession } from '../database-contracts.ts';
import { EXERCISE_EQUIPMENT, type ExerciseEquipment, type FitnessExercises } from '../exercise-contracts.ts';
import { jsonResponse, type HttpRequest, type HttpResponse } from '../http-contracts.ts';
import type { FitnessWearables } from '../wearable-contracts.ts';
import type { WorkoutRecord } from '../history-contracts.ts';
import {
  DISCOMFORT_AREAS,
  EXPERIENCE_LEVELS,
  FEEDBACK_ACTIONS,
  PROFILE_SEXES,
  STUDENT_GRADE_GROUPS,
  TRAINING_GOALS,
  WORKOUT_FEELINGS,
  type DailyRecommendation,
  type DiscomfortArea,
  type ExperienceLevel,
  type FeedbackAction,
  type FitnessRecommendation,
  type ProfileSex,
  type StudentFitnessProfile,
  type StudentGradeGroup,
  type TrainingGoal,
  type WorkoutFeedbackRecord,
  type WorkoutFeeling,
} from '../recommendation-contracts.ts';
import {
  generateDailyRecommendation,
  RECOMMENDATION_POLICY,
  type WearableLoadSnapshot,
} from '../recommendation-engine.ts';

/**
 * Phase 1 campus physical-fitness profile, daily recommendation, and post-workout
 * feeling feedback plugin (`fitnessRecommendation`).
 *
 * All user profiles, recommendation snapshots, and feedback notes are encrypted
 * with tenant- and user-bound AAD via `fitnessUserDataProtection` and protected
 * by PostgreSQL forced RLS.
 */

const UUID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_FEEDBACK_LIST = 50;

function badProfile(message: string): never {
  throw new FitnessError('PROFILE_INVALID', message);
}

function badFeedback(message: string): never {
  throw new FitnessError('FEEDBACK_INVALID', message);
}

function asObject(value: unknown, fail: (msg: string) => never): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('请求体必须是 JSON 对象');
  return value as Record<string, unknown>;
}

function exactKeys(data: Record<string, unknown>, allowed: readonly string[], fail: (msg: string) => never): void {
  for (const key of Object.keys(data)) {
    if (!allowed.includes(key)) fail(`包含未声明字段：${key}`);
  }
}

function cleanText(value: unknown, field: string, max: number, fail: (msg: string) => never): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    /[\x00-\x1f\x7f]/.test(value) ||
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
  ) {
    fail(`${field} 格式无效`);
  }
  return value.trim();
}

function member<T extends string>(value: unknown, allowed: readonly T[], field: string, fail: (msg: string) => never): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(`${field} 必须是 ${allowed.join('、')} 之一`);
  }
  return value as T;
}

function uniqueMembers<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
  max: number,
  fail: (msg: string) => never,
): readonly T[] {
  if (!Array.isArray(value) || value.length > max) fail(`${field} 必须是最多 ${max} 项的数组`);
  const seen = new Set<T>();
  const result: T[] = [];
  for (const item of value) {
    const valid = member(item, allowed, field, fail);
    if (!seen.has(valid)) {
      seen.add(valid);
      result.push(valid);
    }
  }
  return Object.freeze(result);
}

function optionalUuid(value: unknown, field: string, fail: (msg: string) => never): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !UUID.test(value)) fail(`${field} 必须是合法 UUID`);
  return value.toLowerCase();
}

function parseJsonBody(raw: string, fail: (msg: string) => never): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    fail('请求体必须是合法 JSON');
  }
}

function bearerToken(request: HttpRequest): string {
  const raw = request.headers.authorization;
  if (typeof raw !== 'string') throw new FitnessError('AUTH_UNAUTHENTICATED', '请先登录');
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  if (!match) throw new FitnessError('AUTH_UNAUTHENTICATED', '请提供有效的 Bearer 访问令牌');
  return match[1]!;
}

interface StoredProfilePayload {
  readonly schemaVersion: '1.0';
  readonly sex: ProfileSex;
  readonly gradeGroup: StudentGradeGroup;
  readonly goal: TrainingGoal;
  readonly level: ExperienceLevel;
  readonly weeklyDays: number;
  readonly equipment: readonly ExerciseEquipment[];
  readonly discomfortAreas: readonly DiscomfortArea[];
  readonly safetyCheck: {
    readonly hasRiskFlag: boolean;
    readonly confirmedAt: string | null;
  };
}

interface StoredFeedbackPayload {
  readonly discomfortAreas: readonly DiscomfortArea[];
  readonly note: string | null;
}

interface ProfileRow extends DatabaseRow {
  version: number;
  sealed_profile: string;
  updated_at: Date | string;
}

interface FeedbackRow extends DatabaseRow {
  id: string;
  exercise: string;
  action: FeedbackAction;
  feeling: WorkoutFeeling;
  workout_id: string | null;
  recommendation_id: string | null;
  sealed_feedback: string;
  created_at: Date | string;
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

export class RecommendationPlugin extends Service implements FitnessRecommendation {
  static provide = 'fitnessRecommendation';
  static inject = ['fitnessDatabase', 'fitnessUserDataProtection', 'fitnessWorkoutHistory'];

  constructor(ctx: Context) {
    super(ctx, 'fitnessRecommendation');
    ctx.inject(['fitnessHttp', 'fitnessAuth'], sub => {
      const auth = sub.fitnessAuth;
      const disposeGetProfile = sub.fitnessHttp.register({
        method: 'GET',
        path: '/api/profile/fitness',
        handler: request => this.handleGetProfile(auth, request),
      });
      const disposePutProfile = sub.fitnessHttp.register({
        method: 'PUT',
        path: '/api/profile/fitness',
        handler: request => this.handlePutProfile(auth, request),
      });
      const disposeToday = sub.fitnessHttp.register({
        method: 'GET',
        path: '/api/recommendations/today',
        handler: request => this.handleToday(auth, request),
      });
      const disposePostFeedback = sub.fitnessHttp.register({
        method: 'POST',
        path: '/api/recommendations/feedback',
        handler: request => this.handlePostFeedback(auth, request),
      });
      const disposeListFeedback = sub.fitnessHttp.register({
        method: 'GET',
        path: '/api/recommendations/feedback',
        handler: request => this.handleListFeedback(auth, request),
      });
      sub.effect(() => () => {
        disposeGetProfile();
        disposePutProfile();
        disposeToday();
        disposePostFeedback();
        disposeListFeedback();
      });
    });
  }

  private async scopeTenant(session: DatabaseSession, tenantId: string): Promise<void> {
    await session.query("SELECT set_config('fitness.tenant_id', $1, true)", [tenantId.toLowerCase()]);
  }

  private requireCatalog(): FitnessExercises {
    const catalog = this.ctx.reflect.get('fitnessExercises', true) as FitnessExercises | undefined;
    if (!catalog) {
      throw new FitnessError('RECOMMENDATION_UNAVAILABLE', '动作库服务尚未就绪，请稍后再试');
    }
    return catalog;
  }

  private parseProfileInput(value: unknown, previousConfirmedAt: string | null, nowIso: string): {
    payload: StoredProfilePayload;
    expectedVersion?: number;
  } {
    const data = asObject(value, badProfile);
    exactKeys(data, [
      'schemaVersion',
      'sex',
      'gradeGroup',
      'goal',
      'level',
      'weeklyDays',
      'equipment',
      'discomfortAreas',
      'safetyCheck',
      'expectedVersion',
    ], badProfile);
    if (data.schemaVersion !== '1.0') badProfile('schemaVersion 必须为 "1.0"');
    const sex = member(data.sex, PROFILE_SEXES, 'sex', badProfile);
    const gradeGroup = member(data.gradeGroup, STUDENT_GRADE_GROUPS, 'gradeGroup', badProfile);
    const goal = member(data.goal, TRAINING_GOALS, 'goal', badProfile);
    const level = member(data.level, EXPERIENCE_LEVELS, 'level', badProfile);
    if (typeof data.weeklyDays !== 'number' || !Number.isInteger(data.weeklyDays) || data.weeklyDays < 1 || data.weeklyDays > 7) {
      badProfile('weeklyDays 必须是 1–7 的整数');
    }
    const rawEquipment = uniqueMembers(data.equipment, EXERCISE_EQUIPMENT, 'equipment', 12, badProfile);
    // Always keep bodyweight exercises available as a safe campus baseline.
    const equipment = rawEquipment.includes('body only')
      ? rawEquipment
      : Object.freeze(['body only' as const, ...rawEquipment]);
    const discomfortAreas = uniqueMembers(data.discomfortAreas, DISCOMFORT_AREAS, 'discomfortAreas', 5, badProfile);

    const safetyRaw = asObject(data.safetyCheck, badProfile);
    exactKeys(safetyRaw, ['hasRiskFlag', 'confirmed'], badProfile);
    if (typeof safetyRaw.hasRiskFlag !== 'boolean') badProfile('safetyCheck.hasRiskFlag 必须是布尔值');
    if (safetyRaw.confirmed !== undefined && typeof safetyRaw.confirmed !== 'boolean') {
      badProfile('safetyCheck.confirmed 必须是布尔值');
    }
    const confirmedAt = safetyRaw.confirmed === true
      ? nowIso
      : safetyRaw.confirmed === false
        ? null
        : previousConfirmedAt;

    let expectedVersion: number | undefined;
    if (data.expectedVersion !== undefined) {
      if (typeof data.expectedVersion !== 'number' || !Number.isInteger(data.expectedVersion) || data.expectedVersion < 0) {
        badProfile('expectedVersion 必须是非负整数');
      }
      expectedVersion = data.expectedVersion;
    }

    return {
      payload: Object.freeze({
        schemaVersion: '1.0' as const,
        sex,
        gradeGroup,
        goal,
        level,
        weeklyDays: data.weeklyDays,
        equipment,
        discomfortAreas,
        safetyCheck: Object.freeze({
          hasRiskFlag: safetyRaw.hasRiskFlag,
          confirmedAt,
        }),
      }),
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    };
  }

  private openProfile(principal: AuthPrincipal, row: ProfileRow): StudentFitnessProfile {
    const raw = this.ctx.fitnessUserDataProtection.open(
      ['student-profile', principal.tenantId, principal.userId],
      row.sealed_profile,
    );
    const parsed = JSON.parse(raw) as StoredProfilePayload;
    return Object.freeze({
      schemaVersion: '1.0' as const,
      sex: parsed.sex,
      gradeGroup: parsed.gradeGroup,
      goal: parsed.goal,
      level: parsed.level,
      weeklyDays: parsed.weeklyDays,
      equipment: Object.freeze([...parsed.equipment]),
      discomfortAreas: Object.freeze([...parsed.discomfortAreas]),
      safetyCheck: Object.freeze({
        hasRiskFlag: parsed.safetyCheck.hasRiskFlag,
        confirmedAt: parsed.safetyCheck.confirmedAt,
      }),
      version: row.version,
      updatedAt: iso(row.updated_at),
    });
  }

  async getProfile(principal: AuthPrincipal): Promise<StudentFitnessProfile | null> {
    return this.ctx.fitnessDatabase.transaction(async session => {
      await this.scopeTenant(session, principal.tenantId);
      const res = await session.query<ProfileRow>(
        `SELECT version, sealed_profile, updated_at
         FROM fitness_users.student_profiles
         WHERE tenant_id = $1 AND user_id = $2`,
        [principal.tenantId, principal.userId],
      );
      const row = res.rows[0];
      return row ? this.openProfile(principal, row) : null;
    });
  }

  async upsertProfile(principal: AuthPrincipal, input: unknown): Promise<StudentFitnessProfile> {
    const nowIso = new Date().toISOString();
    return this.ctx.fitnessDatabase.transaction(async session => {
      await this.scopeTenant(session, principal.tenantId);
      const existingRes = await session.query<ProfileRow>(
        `SELECT version, sealed_profile, updated_at
         FROM fitness_users.student_profiles
         WHERE tenant_id = $1 AND user_id = $2
         FOR UPDATE`,
        [principal.tenantId, principal.userId],
      );
      const existingRow = existingRes.rows[0];
      const existingProfile = existingRow ? this.openProfile(principal, existingRow) : null;
      const { payload, expectedVersion } = this.parseProfileInput(
        input,
        existingProfile?.safetyCheck.confirmedAt ?? null,
        nowIso,
      );

      if (expectedVersion !== undefined) {
        const currentVersion = existingRow?.version ?? 0;
        if (currentVersion !== expectedVersion) {
          throw new FitnessError('PROFILE_VERSION_CONFLICT', '体适能画像版本已变更，请刷新后重试');
        }
      }

      const nextVersion = (existingRow?.version ?? 0) + 1;
      const sealed = this.ctx.fitnessUserDataProtection.seal(
        ['student-profile', principal.tenantId, principal.userId],
        JSON.stringify(payload),
      );

      const saved = await session.query<ProfileRow>(
        `INSERT INTO fitness_users.student_profiles (
           tenant_id, user_id, schema_version, version, sealed_profile, created_at, updated_at
         ) VALUES ($1, $2, '1.0', $3, $4, clock_timestamp(), clock_timestamp())
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET
           version = EXCLUDED.version,
           sealed_profile = EXCLUDED.sealed_profile,
           updated_at = clock_timestamp()
         RETURNING version, sealed_profile, updated_at`,
        [principal.tenantId, principal.userId, nextVersion, sealed],
      );
      return this.openProfile(principal, saved.rows[0]!);
    });
  }

  private async loadRecentWorkouts(principal: AuthPrincipal, now: Date): Promise<readonly WorkoutRecord[]> {
    const from = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000).toISOString();
    const page = await this.ctx.fitnessWorkoutHistory.list(principal, { from, limit: 15 });
    const records: WorkoutRecord[] = [];
    for (const summary of page.items) {
      try {
        records.push(await this.ctx.fitnessWorkoutHistory.get(principal, summary.id));
      } catch {
        continue;
      }
    }
    return records;
  }

  private async loadWearableLoad(principal: AuthPrincipal, now: Date): Promise<WearableLoadSnapshot | undefined> {
    const wearables = this.ctx.reflect.get('fitnessWearables', true) as FitnessWearables | undefined;
    if (!wearables) return undefined;
    const to = now.toISOString();
    const from = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    try {
      const [stepsSummary, energySummary] = await Promise.all([
        wearables.summary(principal, { kind: 'steps', from, to }),
        wearables.summary(principal, { kind: 'energy', from, to }),
      ]);
      const sumBuckets = (buckets: readonly { readonly count: number; readonly average: number }[]): number | undefined => {
        if (!buckets.length) return undefined;
        let total = 0;
        let count = 0;
        for (const bucket of buckets) {
          total += bucket.average * bucket.count;
          count += bucket.count;
        }
        return count > 0 ? Math.round(total) : undefined;
      };
      const recentSteps24h = sumBuckets(stepsSummary.buckets);
      const recentEnergy24h = sumBuckets(energySummary.buckets);
      if (recentSteps24h === undefined && recentEnergy24h === undefined) return undefined;
      return Object.freeze({
        ...(recentSteps24h === undefined ? {} : { recentSteps24h }),
        ...(recentEnergy24h === undefined ? {} : { recentEnergy24h }),
      });
    } catch {
      return undefined;
    }
  }

  async today(principal: AuthPrincipal, options: { readonly now?: Date } = {}): Promise<DailyRecommendation> {
    const now = options.now ?? new Date();
    const [profile, recentWorkouts, recentFeedbacks, wearableLoad] = await Promise.all([
      this.getProfile(principal),
      this.loadRecentWorkouts(principal, now),
      this.listFeedbacks(principal, 25),
      this.loadWearableLoad(principal, now),
    ]);

    const catalog = this.requireCatalog();
    const recommendationId = randomUUID();
    const plan = generateDailyRecommendation({
      recommendationId,
      now,
      profile,
      recentWorkouts,
      recentFeedbacks,
      ...(wearableLoad === undefined ? {} : { wearableLoad }),
      catalog,
    });

    const sealedPlan = this.ctx.fitnessUserDataProtection.seal(
      ['recommendation-event', principal.tenantId, principal.userId, recommendationId],
      JSON.stringify({
        planDate: plan.planDate,
        items: plan.items.map(item => ({
          exerciseId: item.exerciseId,
          channel: item.channel,
          sets: item.sets,
          targetValue: item.targetValue,
          targetUnit: item.targetUnit,
        })),
      }),
    );

    await this.ctx.fitnessDatabase.transaction(async session => {
      await this.scopeTenant(session, principal.tenantId);
      await session.query(
        `INSERT INTO fitness_users.recommendation_events (
           tenant_id, id, user_id, schema_version, policy_version, plan_date, exercise_count, sealed_plan
         ) VALUES ($1, $2, $3, '1.0', $4, $5::date, $6, $7)`,
        [
          principal.tenantId,
          recommendationId,
          principal.userId,
          RECOMMENDATION_POLICY.version,
          plan.planDate,
          plan.items.length,
          sealedPlan,
        ],
      );
    });

    return plan;
  }

  private openFeedback(principal: AuthPrincipal, row: FeedbackRow): WorkoutFeedbackRecord {
    const raw = this.ctx.fitnessUserDataProtection.open(
      ['workout-feedback', principal.tenantId, principal.userId, row.id],
      row.sealed_feedback,
    );
    const parsed = JSON.parse(raw) as StoredFeedbackPayload;
    return Object.freeze({
      schemaVersion: '1.0' as const,
      id: row.id,
      exercise: row.exercise,
      action: row.action,
      feeling: row.feeling,
      discomfortAreas: Object.freeze([...parsed.discomfortAreas]),
      workoutId: row.workout_id,
      recommendationId: row.recommendation_id,
      note: parsed.note,
      createdAt: iso(row.created_at),
    });
  }

  async submitFeedback(principal: AuthPrincipal, input: unknown): Promise<WorkoutFeedbackRecord> {
    const data = asObject(input, badFeedback);
    exactKeys(data, [
      'schemaVersion',
      'exercise',
      'action',
      'feeling',
      'discomfortAreas',
      'workoutId',
      'recommendationId',
      'note',
    ], badFeedback);
    if (data.schemaVersion !== '1.0') badFeedback('schemaVersion 必须为 "1.0"');
    const rawExercise = cleanText(data.exercise, 'exercise', 128, badFeedback);
    const catalog = this.requireCatalog();
    let canonicalExercise: string;
    try {
      canonicalExercise = catalog.get(rawExercise).id;
    } catch {
      badFeedback(`未找到对应的动作：${rawExercise}`);
    }
    const action = member(data.action, FEEDBACK_ACTIONS, 'action', badFeedback);
    const feeling = member(data.feeling, WORKOUT_FEELINGS, 'feeling', badFeedback);
    const discomfortAreas = data.discomfortAreas === undefined
      ? Object.freeze([] as DiscomfortArea[])
      : uniqueMembers(data.discomfortAreas, DISCOMFORT_AREAS, 'discomfortAreas', 5, badFeedback);
    const workoutId = optionalUuid(data.workoutId, 'workoutId', badFeedback);
    const recommendationId = optionalUuid(data.recommendationId, 'recommendationId', badFeedback);
    const note = data.note === undefined || data.note === null
      ? null
      : cleanText(data.note, 'note', 300, badFeedback);

    const id = randomUUID();
    const sealed = this.ctx.fitnessUserDataProtection.seal(
      ['workout-feedback', principal.tenantId, principal.userId, id],
      JSON.stringify({ discomfortAreas, note } satisfies StoredFeedbackPayload),
    );

    return this.ctx.fitnessDatabase.transaction(async session => {
      await this.scopeTenant(session, principal.tenantId);
      const res = await session.query<FeedbackRow>(
        `INSERT INTO fitness_users.workout_feedbacks (
           tenant_id, id, user_id, schema_version, exercise, action, feeling,
           has_discomfort, workout_id, recommendation_id, sealed_feedback
         ) VALUES ($1, $2, $3, '1.0', $4, $5, $6, $7, $8, $9, $10)
         RETURNING id, exercise, action, feeling, workout_id, recommendation_id, sealed_feedback, created_at`,
        [
          principal.tenantId,
          id,
          principal.userId,
          canonicalExercise,
          action,
          feeling,
          discomfortAreas.length > 0,
          workoutId,
          recommendationId,
          sealed,
        ],
      );
      return this.openFeedback(principal, res.rows[0]!);
    });
  }

  async listFeedbacks(principal: AuthPrincipal, limit = 20): Promise<readonly WorkoutFeedbackRecord[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FEEDBACK_LIST) {
      badFeedback(`limit 必须是 1–${MAX_FEEDBACK_LIST} 的整数`);
    }
    return this.ctx.fitnessDatabase.transaction(async session => {
      await this.scopeTenant(session, principal.tenantId);
      const res = await session.query<FeedbackRow>(
        `SELECT id, exercise, action, feeling, workout_id, recommendation_id, sealed_feedback, created_at
         FROM fitness_users.workout_feedbacks
         WHERE tenant_id = $1 AND user_id = $2
         ORDER BY created_at DESC, id DESC
         LIMIT $3`,
        [principal.tenantId, principal.userId, limit],
      );
      return Object.freeze(res.rows.map(row => this.openFeedback(principal, row)));
    });
  }

  private async handleGetProfile(auth: FitnessAuth, request: HttpRequest): Promise<HttpResponse> {
    const principal = await auth.authenticate(bearerToken(request));
    const profile = await this.getProfile(principal);
    return jsonResponse(200, Object.freeze({ schemaVersion: '1.0' as const, profile }));
  }

  private async handlePutProfile(auth: FitnessAuth, request: HttpRequest): Promise<HttpResponse> {
    const principal = await auth.authenticate(bearerToken(request));
    const parsed = parseJsonBody(request.body, badProfile);
    const saved = await this.upsertProfile(principal, parsed);
    return jsonResponse(200, saved);
  }

  private async handleToday(auth: FitnessAuth, request: HttpRequest): Promise<HttpResponse> {
    for (const [key] of request.query) {
      throw new FitnessError('INVALID_ARGUMENTS', `未知查询参数：${key}`);
    }
    const principal = await auth.authenticate(bearerToken(request));
    const plan = await this.today(principal);
    return jsonResponse(200, plan);
  }

  private async handlePostFeedback(auth: FitnessAuth, request: HttpRequest): Promise<HttpResponse> {
    const principal = await auth.authenticate(bearerToken(request));
    const parsed = parseJsonBody(request.body, badFeedback);
    const record = await this.submitFeedback(principal, parsed);
    return jsonResponse(201, record);
  }

  private async handleListFeedback(auth: FitnessAuth, request: HttpRequest): Promise<HttpResponse> {
    let limit = 20;
    for (const [key, raw] of request.query) {
      if (key !== 'limit') throw new FitnessError('INVALID_ARGUMENTS', `未知查询参数：${key}`);
      if (!/^[1-9][0-9]*$/.test(raw)) badFeedback('limit 必须是正整数');
      limit = Number(raw);
    }
    const principal = await auth.authenticate(bearerToken(request));
    const items = await this.listFeedbacks(principal, limit);
    return jsonResponse(200, Object.freeze({ schemaVersion: '1.0' as const, items }));
  }
}
