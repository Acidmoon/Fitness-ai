import type { MovementFinding, PolicyReference } from './contracts.ts';
import type { ExerciseDefinition, ExerciseMuscle, FitnessExercises } from './exercise-contracts.ts';
import type { WorkoutRecord } from './history-contracts.ts';
import {
  DISCOMFORT_AREA_LABELS,
  RECOMMENDATION_CHANNEL_LABELS,
  type DailyRecommendation,
  type DiscomfortArea,
  type ExperienceLevel,
  type RecommendationChannel,
  type RecommendedExerciseItem,
  type StudentFitnessProfile,
  type WorkoutFeedbackRecord,
} from './recommendation-contracts.ts';
import type { SupportedExercise } from './vision-contracts.ts';

/**
 * Pure, deterministic Phase 1 campus fitness recommendation engine.
 *
 * Layers:
 *   1. Hard safety guardrails (risk flag pause, discomfort-area exclusion, level & equipment filter)
 *   2. Dual-channel candidate recall:
 *      - Channel A: movement-finding corrective exercises & campus fitness focus
 *      - Channel B: 48-hour muscle-group rotation & wearable load balancing
 *   3. Progressive volume adjustment from recent form scores and student feeling feedback
 *   4. Plain-language Chinese explanations (no sports-science acronyms in user-facing text)
 */

export const RECOMMENDATION_POLICY: PolicyReference = Object.freeze({
  id: 'campus-fitness-recommendation',
  version: '1.0.0',
  kind: 'heuristic' as const,
});

export interface WearableLoadSnapshot {
  /** Total steps recorded in the last 24 hours, when available. */
  readonly recentSteps24h?: number;
  /** Active energy burned (kcal) in the last 24 hours, when available. */
  readonly recentEnergy24h?: number;
}

export interface RecommendationEngineInput {
  readonly recommendationId: string;
  readonly now: Date;
  readonly profile: StudentFitnessProfile | null;
  readonly recentWorkouts: readonly WorkoutRecord[];
  readonly recentFeedbacks: readonly WorkoutFeedbackRecord[];
  readonly wearableLoad?: WearableLoadSnapshot;
  readonly catalog: FitnessExercises;
}

interface CorrectiveRule {
  readonly exerciseIds: readonly string[];
  readonly reason: string;
}

/** Maps upstream plain-language movement finding codes to verified catalog corrective exercises. */
const CORRECTIVE_BY_FINDING: Readonly<Record<string, CorrectiveRule>> = Object.freeze({
  'squat-shallow-depth': {
    exerciseIds: ['90_90_Hamstring', 'Standing_Hip_Circles', 'Butt_Lift_Bridge'],
    reason: '最近深蹲幅度稍微偏浅，先活动一下髋部和腿后侧，再练下蹲会更顺畅。',
  },
  'squat-torso-lean': {
    exerciseIds: ['Butt_Lift_Bridge', 'Dead_Bug', 'Standing_Hip_Circles'],
    reason: '最近深蹲时上身前倾较多，补一组臀腿和核心稳定练习能帮你站得更稳。',
  },
  'squat-sway': {
    exerciseIds: ['Single_Leg_Balance', 'Butt_Lift_Bridge'],
    reason: '最近下蹲有点晃，搭配平衡和下肢稳定练习能让重心更稳。',
  },
  'push-up-shallow-depth': {
    exerciseIds: ['Incline_Push-Up', 'Plank'],
    reason: '最近俯卧撑下放还不够深，先用上斜俯卧撑打牢发力感会进步更快。',
  },
  'push-up-hip-sag': {
    exerciseIds: ['Dead_Bug', 'Butt_Lift_Bridge', 'Plank'],
    reason: '最近俯卧撑时腰部有点下塌，先练一组腹部与臀部收紧控制保护下背。',
  },
  'push-up-hip-pike': {
    exerciseIds: ['Dead_Bug', 'Plank'],
    reason: '最近俯卧撑时臀部抬得偏高，练习核心平直控制能更快找准动作发力。',
  },
  'push-up-alignment': {
    exerciseIds: ['Dead_Bug', 'Plank'],
    reason: '最近俯卧撑身体不够平直，先强化腰腹收紧会让支撑稳很多。',
  },
  'plank-hip-sag': {
    exerciseIds: ['Dead_Bug', 'Butt_Lift_Bridge'],
    reason: '最近平板支撑容易塌腰，先用温和的核心稳定动作打牢腰腹力量。',
  },
  'plank-hip-pike': {
    exerciseIds: ['Dead_Bug', 'Lower_Back_Curl'],
    reason: '最近平板支撑臀部抬得偏高，先练核心平直发力找回身体一条直线的感觉。',
  },
  'plank-alignment': {
    exerciseIds: ['Dead_Bug', 'Butt_Lift_Bridge'],
    reason: '最近平板支撑姿态容易松掉，补一组基础核心稳定训练能明显改善。',
  },
  'plank-sway': {
    exerciseIds: ['Dead_Bug', 'Single_Leg_Balance'],
    reason: '最近支撑过程晃动较多，搭配低负荷稳定练习能提升控制力。',
  },
  'sit-up-shallow-lift': {
    exerciseIds: ['Crunches', '3_4_Sit-Up'],
    reason: '最近仰卧起坐起身幅度还不够完整，先用卷腹过渡能稳步提高腹部力量。',
  },
  'sit-up-sway': {
    exerciseIds: ['Dead_Bug', 'Crunches'],
    reason: '最近仰卧起坐容易借力甩动，放慢练一组基础腹部控制会更扎实。',
  },
  'crunch-shallow-lift': {
    exerciseIds: ['Dead_Bug', 'Alternate_Heel_Touchers'],
    reason: '最近卷腹幅度偏小，补一组温和的腹部激活练习能更快找到发力感。',
  },
  'crunch-sway': {
    exerciseIds: ['Dead_Bug', 'Plank'],
    reason: '最近卷腹有点借力晃动，加入静力核心练习有助于稳住发力。',
  },
  'sit-and-reach-short-reach': {
    exerciseIds: ['90_90_Hamstring', 'Inchworm', 'Sit_And_Reach'],
    reason: '最近前屈拉伸幅度还有提升空间，先放松大腿后侧再练坐位体前屈更有效。',
  },
  'sit-and-reach-knee-bend': {
    exerciseIds: ['90_90_Hamstring', 'Front_Leg_Raises', 'Sit_And_Reach'],
    reason: '最近前伸时膝盖容易微弯，先做腿后侧放松拉伸能帮你伸直双腿。',
  },
  'sit-and-reach-bouncing': {
    exerciseIds: ['90_90_Hamstring', 'Sit_And_Reach'],
    reason: '最近前屈容易弹振，换成呼气静态舒展拉伸更安全也更能拉长韧带。',
  },
  'jump-rope-low-bounce': {
    exerciseIds: ['Knee_Circles', 'Single_Leg_Balance', 'Rope_Jumping'],
    reason: '最近跳绳起跳偏浅，先活动脚踝和小腿再练轻快小跳会更省力。',
  },
  'jump-rope-uneven-rhythm': {
    exerciseIds: ['Single_Leg_Balance', 'Rope_Jumping'],
    reason: '最近跳绳节拍忽快忽慢，搭配稳定练习并放慢节拍找稳节奏。',
  },
  'balance-torso-tilt': {
    exerciseIds: ['Butt_Lift_Bridge', 'Side_Leg_Raises', 'Single_Leg_Balance'],
    reason: '最近单脚站立上身有点歪，强化一下臀侧和核心稳定会站得稳很多。',
  },
  'balance-sway': {
    exerciseIds: ['Butt_Lift_Bridge', 'Single_Leg_Balance'],
    reason: '最近单脚站立晃动较明显，搭配基础下肢稳定训练能更快稳住重心。',
  },
});

const CAMPUS_CORE_IDS = {
  male: ['Pushups', 'Plank', 'Bodyweight_Squat', 'Sit_And_Reach', 'Rope_Jumping', 'Single_Leg_Balance'],
  female: ['Sit-Up', 'Sit_And_Reach', 'Plank', 'Bodyweight_Squat', 'Rope_Jumping', 'Single_Leg_Balance'],
  unspecified: ['Bodyweight_Squat', 'Plank', 'Sit-Up', 'Sit_And_Reach', 'Pushups', 'Single_Leg_Balance'],
} as const;

const GOAL_POOL_IDS: Readonly<Record<StudentFitnessProfile['goal'], readonly string[]>> = Object.freeze({
  'campus-test': ['Sit-Up', 'Pushups', 'Sit_And_Reach', 'Plank', 'Bodyweight_Squat', 'Rope_Jumping', 'Single_Leg_Balance'],
  'fat-loss': ['Rope_Jumping', 'Bodyweight_Squat', 'Pushups', 'Plank', 'Air_Bike', 'Inchworm'],
  strength: ['Bodyweight_Squat', 'Pushups', 'Plank', 'Butt_Lift_Bridge', 'Pullups', 'Incline_Push-Up'],
  flexibility: ['Sit_And_Reach', '90_90_Hamstring', 'Standing_Hip_Circles', 'Inchworm', 'Lower_Back_Curl', 'Superman'],
  maintain: ['Bodyweight_Squat', 'Plank', 'Pushups', 'Sit_And_Reach', 'Single_Leg_Balance', 'Butt_Lift_Bridge'],
});

const GENTLE_RECOVERY_IDS: readonly string[] = Object.freeze([
  '90_90_Hamstring',
  'Standing_Hip_Circles',
  'Lower_Back_Curl',
  'Wrist_Circles',
  'Sit_And_Reach',
  'Single_Leg_Balance',
]);

const DISCOMFORT_EXCLUDED_MUSCLES: Readonly<Record<DiscomfortArea, ReadonlySet<ExerciseMuscle>>> = Object.freeze({
  knee: new Set<ExerciseMuscle>(['quadriceps', 'calves']),
  'lower-back': new Set<ExerciseMuscle>(['lower back']),
  shoulder: new Set<ExerciseMuscle>(['shoulders', 'chest', 'triceps', 'lats']),
  wrist: new Set<ExerciseMuscle>(['forearms', 'chest', 'triceps']),
  ankle: new Set<ExerciseMuscle>(['calves']),
});

const DISCOMFORT_EXCLUDED_IDS: Readonly<Record<DiscomfortArea, ReadonlySet<string>>> = Object.freeze({
  knee: new Set(['Bodyweight_Squat', 'Rope_Jumping', 'Knee_Tuck_Jump', 'Double_Leg_Butt_Kick']),
  'lower-back': new Set(['Sit-Up', 'Superman', 'Plank', 'Sit_And_Reach']),
  shoulder: new Set(['Pushups', 'Incline_Push-Up', 'Plank', 'Pullups', 'Chin-Up']),
  wrist: new Set(['Pushups', 'Incline_Push-Up', 'Inchworm']),
  ankle: new Set(['Rope_Jumping', 'Single_Leg_Balance', 'Knee_Tuck_Jump']),
});

const ALLOWED_LEVELS: Readonly<Record<ExperienceLevel, ReadonlySet<ExerciseDefinition['level']>>> = Object.freeze({
  beginner: new Set<ExerciseDefinition['level']>(['beginner']),
  intermediate: new Set<ExerciseDefinition['level']>(['beginner', 'intermediate']),
  advanced: new Set<ExerciseDefinition['level']>(['beginner', 'intermediate', 'expert']),
});

const DEFAULT_PROFILE: StudentFitnessProfile = Object.freeze({
  schemaVersion: '1.0',
  sex: 'unspecified',
  gradeGroup: 'freshman-sophomore',
  goal: 'campus-test',
  level: 'beginner',
  weeklyDays: 3,
  equipment: Object.freeze(['body only' as const]),
  discomfortAreas: Object.freeze([] as const),
  safetyCheck: Object.freeze({ hasRiskFlag: false, confirmedAt: null }),
  version: 0,
  updatedAt: '1970-01-01T00:00:00.000Z',
});

function formatLocalDate(now: Date): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function defaultTarget(def: ExerciseDefinition, level: ExperienceLevel): { sets: number; value: number; unit: 'repetitions' | 'seconds' } {
  const mult = level === 'beginner' ? 1 : level === 'intermediate' ? 1.3 : 1.6;
  if (def.id === 'Plank') {
    return { sets: level === 'beginner' ? 2 : 3, value: Math.round(35 * mult / 5) * 5, unit: 'seconds' };
  }
  if (def.id === 'Single_Leg_Balance') {
    return { sets: 2, value: Math.min(45, Math.round(25 * mult / 5) * 5), unit: 'seconds' };
  }
  if (def.id === 'Sit_And_Reach' || def.category === 'stretching') {
    return { sets: 2, value: def.id === 'Sit_And_Reach' ? 3 : 30, unit: def.id === 'Sit_And_Reach' ? 'repetitions' : 'seconds' };
  }
  if (def.id === 'Rope_Jumping') {
    return { sets: 2, value: Math.round(60 * mult / 10) * 10, unit: 'repetitions' };
  }
  if (def.id === 'Pushups' || def.id === 'Incline_Push-Up') {
    return { sets: level === 'beginner' ? 2 : 3, value: Math.round(10 * mult), unit: 'repetitions' };
  }
  if (def.id === 'Pullups' || def.id === 'Chin-Up') {
    return { sets: 3, value: Math.max(3, Math.round(5 * mult)), unit: 'repetitions' };
  }
  return { sets: level === 'beginner' ? 2 : 3, value: Math.round(12 * mult), unit: 'repetitions' };
}

function resolveMotionExercise(catalog: FitnessExercises, exerciseId: string): SupportedExercise | null {
  try {
    const std = catalog.getStandard(exerciseId);
    return std.technique.status === 'heuristic' ? std.technique.motionExercise : null;
  } catch {
    return null;
  }
}

function isSafeCandidate(
  def: ExerciseDefinition,
  profile: StudentFitnessProfile,
  activeDiscomfort: ReadonlySet<DiscomfortArea>,
): boolean {
  if (!ALLOWED_LEVELS[profile.level].has(def.level)) return false;
  if (profile.level === 'beginner' && def.category === 'plyometrics') return false;
  if (def.equipment !== null && !profile.equipment.includes(def.equipment)) return false;

  for (const area of activeDiscomfort) {
    if (DISCOMFORT_EXCLUDED_IDS[area].has(def.id)) return false;
    // Gentle stretching for non-acutely excluded exercises is allowed except when directly loading the painful region.
    if (def.category !== 'stretching') {
      const blockedMuscles = DISCOMFORT_EXCLUDED_MUSCLES[area];
      if (def.primaryMuscles.some(muscle => blockedMuscles.has(muscle))) return false;
    }
  }
  return true;
}

function matchesExerciseId(catalog: FitnessExercises, rawName: string, targetId: string): boolean {
  if (rawName === targetId) return true;
  try {
    return catalog.get(rawName).id === targetId;
  } catch {
    return false;
  }
}

function recentFindings(workouts: readonly WorkoutRecord[], nowMs: number): readonly { readonly exercise: string; readonly finding: MovementFinding }[] {
  const cutoff = nowMs - 14 * 24 * 60 * 60 * 1000;
  const collected: { exercise: string; finding: MovementFinding }[] = [];
  const seen = new Set<string>();
  for (const record of workouts) {
    if (Date.parse(record.capturedAt) < cutoff) continue;
    for (const item of record.score.findings ?? []) {
      if (seen.has(item.code)) continue;
      seen.add(item.code);
      collected.push({ exercise: record.exercise, finding: item });
    }
  }
  return collected;
}

function recentWorkedMuscles48h(catalog: FitnessExercises, workouts: readonly WorkoutRecord[], nowMs: number): ReadonlySet<ExerciseMuscle> {
  const cutoff = nowMs - 48 * 60 * 60 * 1000;
  const muscles = new Set<ExerciseMuscle>();
  for (const record of workouts) {
    if (Date.parse(record.capturedAt) < cutoff) continue;
    try {
      const def = catalog.get(record.exercise);
      if (def.category === 'stretching') continue;
      for (const muscle of def.primaryMuscles) muscles.add(muscle);
    } catch {
      continue;
    }
  }
  return muscles;
}

function adjustTargetForExercise(
  catalog: FitnessExercises,
  def: ExerciseDefinition,
  base: { sets: number; value: number; unit: 'repetitions' | 'seconds' },
  recentWorkouts: readonly WorkoutRecord[],
  recentFeedbacks: readonly WorkoutFeedbackRecord[],
  highActivityDay: boolean,
): { sets: number; value: number; unit: 'repetitions' | 'seconds'; adjustmentNote?: string } {
  const matchingFeedback = recentFeedbacks
    .filter(fb => matchesExerciseId(catalog, fb.exercise, def.id))
    .slice(0, 3);
  const matchingWorkouts = recentWorkouts
    .filter(w => matchesExerciseId(catalog, w.exercise, def.id))
    .slice(0, 3);

  const latestFeedback = matchingFeedback[0];
  if (latestFeedback?.action === 'skipped' || latestFeedback?.feeling === 'hard') {
    const reduced = Math.max(def.id === 'Sit_And_Reach' ? 2 : 5, Math.round(base.value * 0.85));
    return {
      ...base,
      value: reduced,
      adjustmentNote: '上次反馈有点吃力，今天先稍微减一点量，把动作做稳更重要。',
    };
  }

  const latestWorkout = matchingWorkouts[0];
  const latestForm = latestWorkout?.score.formScore ?? latestWorkout?.score.total;
  if (latestForm !== undefined && latestForm < 70) {
    const reduced = Math.max(def.id === 'Sit_And_Reach' ? 2 : 5, Math.round(base.value * 0.85));
    return {
      ...base,
      value: reduced,
      adjustmentNote: '上次动作还有些细节要稳住，今天先减一点量，放慢把姿态做好。',
    };
  }

  if (highActivityDay && def.category !== 'stretching') {
    const reduced = Math.max(5, Math.round(base.value * 0.85));
    return {
      ...base,
      sets: Math.max(1, base.sets - 1),
      value: reduced,
      adjustmentNote: '今天日常活动量已经很高，自动帮你把训练量调轻了一点，注意恢复。',
    };
  }

  const twoEasy = matchingFeedback.length >= 2
    && matchingFeedback[0]!.action === 'completed'
    && matchingFeedback[1]!.action === 'completed'
    && matchingFeedback[0]!.feeling === 'easy'
    && matchingFeedback[1]!.feeling === 'easy';
  const goodRecentForm = matchingWorkouts.length === 0
    || matchingWorkouts.slice(0, 2).every(w => (w.score.formScore ?? w.score.total) >= 85);

  if (twoEasy && goodRecentForm) {
    const step = base.unit === 'seconds' ? 5 : Math.max(2, Math.round(base.value * 0.1));
    const bumped = base.value + step;
    return {
      ...base,
      value: bumped,
      adjustmentNote: `最近两次做得很稳也挺轻松，今天试着比平时多加 ${step}${base.unit === 'seconds' ? ' 秒' : ' 次'}。`,
    };
  }

  return base;
}

function safeGetDefinition(catalog: FitnessExercises, id: string): ExerciseDefinition | undefined {
  try {
    return catalog.get(id);
  } catch {
    return undefined;
  }
}

export function generateDailyRecommendation(input: RecommendationEngineInput): DailyRecommendation {
  const nowMs = input.now.getTime();
  const planDate = formatLocalDate(input.now);
  const profileComplete = input.profile !== null;
  const profile = input.profile ?? DEFAULT_PROFILE;

  // Merge declared discomfort areas with any discomfort reported in the last 72h.
  const discomfortCutoff = nowMs - 72 * 60 * 60 * 1000;
  const activeDiscomfort = new Set<DiscomfortArea>(profile.discomfortAreas);
  for (const fb of input.recentFeedbacks) {
    if (Date.parse(fb.createdAt) >= discomfortCutoff) {
      for (const area of fb.discomfortAreas) activeDiscomfort.add(area);
    }
  }

  const discomfortLabels = [...activeDiscomfort].map(area => DISCOMFORT_AREA_LABELS[area]);

  // Hard guardrail #1: student flagged health risk during pre-exercise check.
  if (profile.safetyCheck.hasRiskFlag) {
    const gentleItems: RecommendedExerciseItem[] = [];
    for (const id of ['Wrist_Circles', 'Standing_Hip_Circles', '90_90_Hamstring']) {
      const def = safeGetDefinition(input.catalog, id);
      if (!def) continue;
      if (!isSafeCandidate(def, { ...profile, level: 'beginner' }, activeDiscomfort)) continue;
      gentleItems.push(Object.freeze({
        exerciseId: def.id,
        nameZh: def.nameZh,
        category: def.category,
        categoryLabel: def.categoryLabel,
        supportsVideoAssessment: false,
        motionExercise: null,
        channel: 'recovery',
        channelLabel: RECOMMENDATION_CHANNEL_LABELS.recovery,
        sets: 1,
        targetValue: 20,
        targetUnit: 'seconds',
        reason: '当前处于安全观察期，只做非常轻缓的活动即可，切勿勉强。',
      }));
      if (gentleItems.length >= 2) break;
    }
    return Object.freeze({
      schemaVersion: '1.0',
      recommendationId: input.recommendationId,
      planDate,
      policy: RECOMMENDATION_POLICY,
      headline: '今天先以安全休息和轻缓舒展为主',
      safetyNotice: '你在运动前确认中勾选了身体不适或运动风险提示，建议先咨询校医或医生，确认安全后再恢复常规训练。',
      profileComplete,
      items: Object.freeze(gentleItems),
      generatedAt: input.now.toISOString(),
    });
  }

  const highActivityDay = (input.wearableLoad?.recentSteps24h ?? 0) >= 12_000
    || (input.wearableLoad?.recentEnergy24h ?? 0) >= 650;
  const recentMuscles = recentWorkedMuscles48h(input.catalog, input.recentWorkouts, nowMs);
  const findings = recentFindings(input.recentWorkouts, nowMs);

  const selected: RecommendedExerciseItem[] = [];
  const chosenIds = new Set<string>();

  const tryAdd = (
    id: string,
    channel: RecommendationChannel,
    reason: string,
    options: { allowWorkedMuscle?: boolean } = {},
  ): boolean => {
    if (selected.length >= 3 || chosenIds.has(id)) return false;
    const def = safeGetDefinition(input.catalog, id);
    if (!def) return false;
    if (!isSafeCandidate(def, profile, activeDiscomfort)) return false;
    if (!options.allowWorkedMuscle && def.category !== 'stretching') {
      const overlaps = def.primaryMuscles.some(m => recentMuscles.has(m));
      if (overlaps) return false;
    }
    const motionExercise = resolveMotionExercise(input.catalog, def.id);
    const baseTarget = defaultTarget(def, profile.level);
    const adjusted = adjustTargetForExercise(
      input.catalog,
      def,
      baseTarget,
      input.recentWorkouts,
      input.recentFeedbacks,
      highActivityDay,
    );
    chosenIds.add(def.id);
    selected.push(Object.freeze({
      exerciseId: def.id,
      nameZh: def.nameZh,
      category: def.category,
      categoryLabel: def.categoryLabel,
      supportsVideoAssessment: motionExercise !== null,
      motionExercise,
      channel,
      channelLabel: RECOMMENDATION_CHANNEL_LABELS[channel],
      sets: adjusted.sets,
      targetValue: adjusted.value,
      targetUnit: adjusted.unit,
      reason,
      ...(adjusted.adjustmentNote ? { adjustmentNote: adjusted.adjustmentNote } : {}),
    }));
    return true;
  };

  // Channel A1: Corrective exercises for recent movement findings (at most 1–2 items so today stays focused).
  for (const entry of findings) {
    if (selected.length >= 2) break;
    const rule = CORRECTIVE_BY_FINDING[entry.finding.code];
    if (!rule) continue;
    for (const candidateId of rule.exerciseIds) {
      if (tryAdd(candidateId, 'corrective', rule.reason, { allowWorkedMuscle: true })) break;
    }
  }

  // Channel A2: High activity day -> prioritize one gentle recovery stretch.
  if (highActivityDay && selected.length < 3) {
    for (const id of GENTLE_RECOVERY_IDS) {
      if (tryAdd(id, 'recovery', '今天日常活动量已经不少了，安排一组舒缓拉伸帮助腿背放松。', { allowWorkedMuscle: true })) {
        break;
      }
    }
  }

  // Channel B1: Campus fitness-test priority or goal-aligned exercises respecting 48h muscle rotation.
  const primaryPool = profile.goal === 'campus-test'
    ? CAMPUS_CORE_IDS[profile.sex]
    : GOAL_POOL_IDS[profile.goal];
  const primaryChannel: RecommendationChannel = profile.goal === 'campus-test' ? 'campus-focus' : 'balanced-rotation';
  const primaryReason = profile.goal === 'campus-test'
    ? '贴合高校体测重点项目，避开了近两天刚练过的部位，可以直接拍视频检验进步。'
    : '按你的训练目标和近两天肌群恢复情况安排，循序提升体能。';

  for (const id of primaryPool) {
    if (selected.length >= 3) break;
    tryAdd(id, primaryChannel, primaryReason, { allowWorkedMuscle: false });
  }

  // Channel B2: Fill remaining slots from the broader 878 catalog (strictly filtered + muscle rotated).
  if (selected.length < 3) {
    const page = input.catalog.list(
      profile.level === 'advanced'
        ? { limit: 60 }
        : { level: profile.level, limit: 60 },
    );
    for (const def of page.items) {
      if (selected.length >= 3) break;
      tryAdd(def.id, 'balanced-rotation', '轮换练习其他部位肌群，让全身素质发展更均衡。', { allowWorkedMuscle: false });
    }
  }

  // Channel B3: Final gentle fallback if 48h muscle rotation excluded most bodyweight options.
  if (selected.length < 2) {
    for (const id of [...GENTLE_RECOVERY_IDS, ...primaryPool]) {
      if (selected.length >= 2) break;
      tryAdd(id, 'recovery', '近两天训练较密集，今天安排轻量动作保持手感、注意恢复。', { allowWorkedMuscle: true });
    }
  }

  const safetyNotice = discomfortLabels.length > 0
    ? `已为你自动避开容易给${discomfortLabels.join('、')}带来压力的动作；练习中如仍有不适请立即停止。`
    : null;

  let headline: string;
  if (highActivityDay) {
    headline = '今天活动量挺高，安排了一套轻量巩固与拉伸计划';
  } else if (findings.length > 0) {
    headline = '结合你最近的动作小细节，今天先做针对巩固再练常规项目';
  } else if (profile.goal === 'campus-test') {
    headline = '今天围绕高校体测重点，安排了 15 分钟左右的均衡练习';
  } else {
    headline = '今天的日常体能计划已备好，按自己的节奏稳稳完成即可';
  }

  return Object.freeze({
    schemaVersion: '1.0',
    recommendationId: input.recommendationId,
    planDate,
    policy: RECOMMENDATION_POLICY,
    headline,
    safetyNotice,
    profileComplete,
    items: Object.freeze(selected),
    generatedAt: input.now.toISOString(),
  });
}
