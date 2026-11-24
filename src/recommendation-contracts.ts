import type {} from 'cordis';
import type { AuthPrincipal } from './auth-contracts.ts';
import type { BenchmarkContext, CollegeGradeGroup, PolicyReference } from './contracts.ts';
import type { ExerciseCategory, ExerciseEquipment } from './exercise-contracts.ts';
import type { SupportedExercise } from './vision-contracts.ts';

/**
 * Phase 1 campus physical-fitness profile, daily recommendation, and post-workout
 * feeling feedback contracts.
 *
 * All user-facing strings use plain everyday Chinese so students do not have to
 * decode sports-science acronyms (FMS/NASM/PAR-Q+/FITT-VP/RPE/RIR).
 */

export const PROFILE_SEXES = ['male', 'female', 'unspecified'] as const;
export type ProfileSex = typeof PROFILE_SEXES[number];

export const STUDENT_GRADE_GROUPS = ['freshman-sophomore', 'junior-senior', 'other'] as const;
export type StudentGradeGroup = CollegeGradeGroup;

export const TRAINING_GOALS = ['campus-test', 'fat-loss', 'strength', 'flexibility', 'maintain'] as const;
export type TrainingGoal = typeof TRAINING_GOALS[number];

export const EXPERIENCE_LEVELS = ['beginner', 'intermediate', 'advanced'] as const;
export type ExperienceLevel = typeof EXPERIENCE_LEVELS[number];

export const DISCOMFORT_AREAS = ['knee', 'lower-back', 'shoulder', 'wrist', 'ankle'] as const;
export type DiscomfortArea = typeof DISCOMFORT_AREAS[number];

export const FEEDBACK_ACTIONS = ['completed', 'skipped'] as const;
export type FeedbackAction = typeof FEEDBACK_ACTIONS[number];

export const WORKOUT_FEELINGS = ['easy', 'just-right', 'hard'] as const;
export type WorkoutFeeling = typeof WORKOUT_FEELINGS[number];

export const RECOMMENDATION_CHANNELS = ['corrective', 'campus-focus', 'balanced-rotation', 'recovery'] as const;
export type RecommendationChannel = typeof RECOMMENDATION_CHANNELS[number];

export const TRAINING_GOAL_LABELS: Readonly<Record<TrainingGoal, string>> = Object.freeze({
  'campus-test': '体测提分',
  'fat-loss': '减脂塑形',
  strength: '增强体能',
  flexibility: '拉伸放松',
  maintain: '日常保持',
});

export const DISCOMFORT_AREA_LABELS: Readonly<Record<DiscomfortArea, string>> = Object.freeze({
  knee: '膝盖',
  'lower-back': '腰背',
  shoulder: '肩颈',
  wrist: '手腕',
  ankle: '脚踝',
});

export const RECOMMENDATION_CHANNEL_LABELS: Readonly<Record<RecommendationChannel, string>> = Object.freeze({
  corrective: '细节强化',
  'campus-focus': '体测重点',
  'balanced-rotation': '均衡日常',
  recovery: '轻松恢复',
});

export interface SafetyCheckState {
  /** True when the student flags chest pain, dizziness, acute injury, or doctor-restricted exercise. */
  readonly hasRiskFlag: boolean;
  readonly confirmedAt: string | null;
}

export interface StudentFitnessProfile {
  readonly schemaVersion: '1.0';
  readonly sex: ProfileSex;
  readonly gradeGroup: StudentGradeGroup;
  readonly goal: TrainingGoal;
  readonly level: ExperienceLevel;
  readonly weeklyDays: number;
  readonly equipment: readonly ExerciseEquipment[];
  readonly discomfortAreas: readonly DiscomfortArea[];
  readonly safetyCheck: SafetyCheckState;
  readonly version: number;
  readonly updatedAt: string;
}

export interface StudentFitnessProfileInput {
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
    readonly confirmed?: boolean;
  };
  readonly expectedVersion?: number;
}

export interface RecommendedExerciseItem {
  readonly exerciseId: string;
  readonly nameZh: string;
  readonly category: ExerciseCategory;
  readonly categoryLabel: string;
  readonly supportsVideoAssessment: boolean;
  readonly motionExercise: SupportedExercise | null;
  readonly channel: RecommendationChannel;
  readonly channelLabel: string;
  readonly sets: number;
  readonly targetValue: number;
  readonly targetUnit: 'repetitions' | 'seconds';
  readonly reason: string;
  readonly adjustmentNote?: string;
}

export interface DailyRecommendation {
  readonly schemaVersion: '1.0';
  readonly recommendationId: string;
  readonly planDate: string;
  readonly policy: PolicyReference;
  readonly headline: string;
  readonly safetyNotice: string | null;
  readonly profileComplete: boolean;
  readonly items: readonly RecommendedExerciseItem[];
  readonly generatedAt: string;
}

export interface WorkoutFeedbackInput {
  readonly schemaVersion: '1.0';
  readonly exercise: string;
  readonly action: FeedbackAction;
  readonly feeling: WorkoutFeeling;
  readonly discomfortAreas?: readonly DiscomfortArea[];
  readonly workoutId?: string;
  readonly recommendationId?: string;
  readonly note?: string;
}

export interface WorkoutFeedbackRecord {
  readonly schemaVersion: '1.0';
  readonly id: string;
  readonly exercise: string;
  readonly action: FeedbackAction;
  readonly feeling: WorkoutFeeling;
  readonly discomfortAreas: readonly DiscomfortArea[];
  readonly workoutId: string | null;
  readonly recommendationId: string | null;
  readonly note: string | null;
  readonly createdAt: string;
}

export function benchmarkContextFromProfile(profile: StudentFitnessProfile | null): BenchmarkContext | undefined {
  if (!profile || profile.sex === 'unspecified') return undefined;
  return Object.freeze({ sex: profile.sex, gradeGroup: profile.gradeGroup });
}

export interface FitnessRecommendation {
  getProfile(principal: AuthPrincipal): Promise<StudentFitnessProfile | null>;
  upsertProfile(principal: AuthPrincipal, input: unknown): Promise<StudentFitnessProfile>;
  today(principal: AuthPrincipal, options?: { readonly now?: Date }): Promise<DailyRecommendation>;
  submitFeedback(principal: AuthPrincipal, input: unknown): Promise<WorkoutFeedbackRecord>;
  listFeedbacks(principal: AuthPrincipal, limit?: number): Promise<readonly WorkoutFeedbackRecord[]>;
}

declare module 'cordis' {
  interface Context {
    fitnessRecommendation: FitnessRecommendation;
  }
}
