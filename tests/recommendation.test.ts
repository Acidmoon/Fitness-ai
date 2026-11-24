import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntime, mountPlugins } from '../src/runtime.ts';
import { ExerciseLibraryPlugin } from '../src/plugins/exercise-library.ts';
import type { WorkoutRecord } from '../src/history-contracts.ts';
import type { StudentFitnessProfile, WorkoutFeedbackRecord } from '../src/recommendation-contracts.ts';
import { generateDailyRecommendation } from '../src/recommendation-engine.ts';

const FORBIDDEN_JARGON = /\b(FMS|NASM|OHSA|Valgus|PAR-Q|FITT-VP|RPE|RIR|ACSM|NSCA|McGill|Strand|Springer)\b|归一化|演示规则/i;

function makeProfile(overrides: Partial<StudentFitnessProfile> = {}): StudentFitnessProfile {
  return Object.freeze({
    schemaVersion: '1.0',
    sex: 'male',
    gradeGroup: 'freshman-sophomore',
    goal: 'campus-test',
    level: 'beginner',
    weeklyDays: 3,
    equipment: Object.freeze(['body only' as const]),
    discomfortAreas: Object.freeze([] as const),
    safetyCheck: Object.freeze({ hasRiskFlag: false, confirmedAt: '2026-11-24T00:00:00.000Z' }),
    version: 1,
    updatedAt: '2026-11-24T00:00:00.000Z',
    ...overrides,
  });
}

function makeWorkout(overrides: {
  exercise: string;
  capturedAt: string;
  formScore?: number;
  findings?: readonly { code: string; severity: 'mild' | 'clear'; summary: string; tip: string }[];
}): WorkoutRecord {
  const formScore = overrides.formScore ?? 90;
  return Object.freeze({
    schemaVersion: '1.0',
    id: '00000000-0000-4000-8000-000000000001',
    sessionId: 'sess-1',
    exercise: overrides.exercise,
    total: formScore,
    observedRepetitions: 10,
    targetRepetitions: 10,
    source: 'video',
    capturedAt: overrides.capturedAt,
    createdAt: overrides.capturedAt,
    score: Object.freeze({
      policy: Object.freeze({ id: 'demo-score', version: '0.1.0', kind: 'heuristic' as const }),
      total: formScore,
      formScore,
      dimensions: Object.freeze([{ key: 'completion' as const, label: '完成度', value: 1, weight: 1, points: formScore }]),
      quality: Object.freeze({ observedRepetitions: 10, evaluatedRepetitions: 10, excludedRepetitions: 0 }),
      ...(overrides.findings ? { findings: overrides.findings } : {}),
    }),
    advice: Object.freeze({
      policy: Object.freeze({ id: 'demo-advice', version: '0.3.0', kind: 'heuristic' as const }),
      items: Object.freeze([{ code: 'maintain', message: '继续保持' }]),
    }),
  });
}

function makeFeedback(overrides: Partial<WorkoutFeedbackRecord> & { exercise: string }): WorkoutFeedbackRecord {
  return Object.freeze({
    schemaVersion: '1.0',
    id: '00000000-0000-4000-8000-000000000010',
    action: 'completed',
    feeling: 'just-right',
    discomfortAreas: Object.freeze([]),
    workoutId: null,
    recommendationId: null,
    note: null,
    createdAt: '2026-11-23T08:00:00.000Z',
    ...overrides,
  });
}

test('safety risk flag pauses regular workouts and returns only gentle recovery guidance', async () => {
  const ctx = createRuntime();
  await mountPlugins(ctx, [ExerciseLibraryPlugin]);
  try {
    const plan = generateDailyRecommendation({
      recommendationId: 'rec-risk',
      now: new Date('2026-11-24T08:00:00.000Z'),
      profile: makeProfile({
        safetyCheck: Object.freeze({ hasRiskFlag: true, confirmedAt: '2026-11-24T00:00:00.000Z' }),
      }),
      recentWorkouts: [],
      recentFeedbacks: [],
      catalog: ctx.fitnessExercises,
    });
    assert.ok(plan.safetyNotice && plan.safetyNotice.includes('校医'));
    assert.ok(plan.items.length >= 1 && plan.items.length <= 2);
    assert.ok(plan.items.every(item => item.channel === 'recovery'));
    assert.doesNotMatch(JSON.stringify(plan), FORBIDDEN_JARGON);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('discomfort areas from profile and recent feedback filter out conflicting exercises', async () => {
  const ctx = createRuntime();
  await mountPlugins(ctx, [ExerciseLibraryPlugin]);
  try {
    const plan = generateDailyRecommendation({
      recommendationId: 'rec-knee',
      now: new Date('2026-11-24T08:00:00.000Z'),
      profile: makeProfile({ discomfortAreas: Object.freeze(['knee']) }),
      recentWorkouts: [],
      recentFeedbacks: [
        makeFeedback({
          exercise: 'Pushups',
          feeling: 'hard',
          discomfortAreas: Object.freeze(['wrist']),
          createdAt: '2026-11-23T10:00:00.000Z',
        }),
      ],
      catalog: ctx.fitnessExercises,
    });
    const ids = new Set(plan.items.map(item => item.exerciseId));
    assert.equal(ids.has('Bodyweight_Squat'), false, '膝盖不适时不得推荐深蹲');
    assert.equal(ids.has('Rope_Jumping'), false, '膝盖不适时不得推荐跳绳');
    assert.equal(ids.has('Pushups'), false, '近期反馈手腕不适时不得推荐俯卧撑');
    assert.ok(plan.safetyNotice?.includes('膝盖'));
    assert.ok(plan.safetyNotice?.includes('手腕'));
    assert.doesNotMatch(JSON.stringify(plan), FORBIDDEN_JARGON);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('recent movement findings recall targeted corrective exercises and 48h muscle rotation avoids repeating worked muscles', async () => {
  const ctx = createRuntime();
  await mountPlugins(ctx, [ExerciseLibraryPlugin]);
  try {
    const plan = generateDailyRecommendation({
      recommendationId: 'rec-corrective',
      now: new Date('2026-11-24T08:00:00.000Z'),
      profile: makeProfile({ sex: 'male', goal: 'campus-test' }),
      recentWorkouts: [
        makeWorkout({
          exercise: 'plank',
          capturedAt: '2026-11-23T12:00:00.000Z',
          formScore: 72,
          findings: [{
            code: 'plank-hip-sag',
            severity: 'clear',
            summary: '平板支撑时腰部往下塌了',
            tip: '收紧腹部与臀部。',
          }],
        }),
        makeWorkout({
          exercise: 'push-up',
          capturedAt: '2026-11-23T12:10:00.000Z',
          formScore: 92,
        }),
      ],
      recentFeedbacks: [],
      catalog: ctx.fitnessExercises,
    });

    assert.equal(plan.items[0]?.channel, 'corrective');
    assert.equal(plan.items[0]?.exerciseId, 'Dead_Bug', '塌腰问题应召回死虫式核心稳定练习');
    assert.equal(plan.items.some(item => item.exerciseId === 'Pushups'), false, '24小时前练过胸肌，48小时轮换应避开俯卧撑');
    assert.doesNotMatch(JSON.stringify(plan), FORBIDDEN_JARGON);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('progressive volume adjusts up after two easy high-form sessions and dials down after hard feedback or high step count', async () => {
  const ctx = createRuntime();
  await mountPlugins(ctx, [ExerciseLibraryPlugin]);
  try {
    const now = new Date('2026-11-24T08:00:00.000Z');
    const easyPlan = generateDailyRecommendation({
      recommendationId: 'rec-easy',
      now,
      profile: makeProfile({ sex: 'male', goal: 'campus-test', level: 'beginner' }),
      recentWorkouts: [
        makeWorkout({ exercise: 'Pushups', capturedAt: '2026-11-20T08:00:00.000Z', formScore: 94 }),
        makeWorkout({ exercise: 'Pushups', capturedAt: '2026-11-18T08:00:00.000Z', formScore: 91 }),
      ],
      recentFeedbacks: [
        makeFeedback({ exercise: 'Pushups', feeling: 'easy', createdAt: '2026-11-20T08:05:00.000Z' }),
        makeFeedback({ exercise: 'Pushups', feeling: 'easy', createdAt: '2026-11-18T08:05:00.000Z' }),
      ],
      catalog: ctx.fitnessExercises,
    });
    const easyPushup = easyPlan.items.find(item => item.exerciseId === 'Pushups');
    assert.ok(easyPushup, '应包含俯卧撑');
    assert.ok(easyPushup.targetValue > 10, '连续两次轻松且规范后应小幅递增目标次数');
    assert.match(easyPushup.adjustmentNote ?? '', /多加/);

    const hardPlan = generateDailyRecommendation({
      recommendationId: 'rec-hard',
      now,
      profile: makeProfile({ sex: 'male', goal: 'campus-test', level: 'beginner' }),
      recentWorkouts: [],
      recentFeedbacks: [
        makeFeedback({ exercise: 'Pushups', feeling: 'hard', createdAt: '2026-11-20T08:05:00.000Z' }),
      ],
      catalog: ctx.fitnessExercises,
    });
    const hardPushup = hardPlan.items.find(item => item.exerciseId === 'Pushups');
    assert.ok(hardPushup);
    assert.ok(hardPushup.targetValue < 10, '上次反馈吃力后应自动下调目标次数');
    assert.match(hardPushup.adjustmentNote ?? '', /减一点量/);

    const highStepsPlan = generateDailyRecommendation({
      recommendationId: 'rec-steps',
      now,
      profile: makeProfile({ sex: 'male', goal: 'campus-test', level: 'beginner' }),
      recentWorkouts: [],
      recentFeedbacks: [],
      wearableLoad: { recentSteps24h: 15_500 },
      catalog: ctx.fitnessExercises,
    });
    assert.match(highStepsPlan.headline, /活动量挺高/);
    assert.ok(highStepsPlan.items.some(item => item.channel === 'recovery'));
    assert.doesNotMatch(JSON.stringify({ easyPlan, hardPlan, highStepsPlan }), FORBIDDEN_JARGON);
  } finally {
    await ctx.fiber.dispose();
  }
});
