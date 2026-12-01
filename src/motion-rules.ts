import rawRuleSet from './data/motion-rules/campus-rules.json' with { type: 'json' };
import { FitnessError, type DimensionKey } from './contracts.ts';
import type { KeypointName, MotionMeasurementMode, SupportedExercise } from './vision-contracts.ts';

export type RecommendedView = 'side' | 'front' | 'side-or-front' | 'front-or-side' | 'front-or-oblique' | 'side-or-oblique';
export type JointMeasure = 'knee' | 'elbow' | 'hip' | 'hipAnkle' | 'torsoLift' | 'backArch';
export type CycleStabilityKind = 'torso' | 'alignment' | 'kneeAlignment' | 'lift' | 'kneeExtension';

export interface JointCycleMotionConfig {
  readonly policyVersion: string;
  readonly mode: 'cycle';
  readonly primitive: 'joint-cycle' | 'torso-lift-cycle';
  readonly parts: readonly string[];
  readonly measure: JointMeasure;
  readonly extendedAt: 'high' | 'low';
  readonly threshold: number;
  readonly enterDelta: number;
  readonly minRange: number;
  readonly rangeScale: number;
  readonly stability: CycleStabilityKind;
  readonly foreshortening?: 'squat' | 'push-up';
  readonly minKneeAngleDeg?: number;
}

export interface PullCycleMotionConfig {
  readonly policyVersion: string;
  readonly mode: 'cycle';
  readonly primitive: 'pull-cycle';
  readonly bilateralParts: readonly KeypointName[];
  readonly extendedAngleDeg: number;
  readonly enterDelta: number;
  readonly minRange: number;
  readonly rangeScale: number;
  readonly maxPeakElbowDeg: number;
  readonly headMarginRatio: number;
}

export interface AlignmentHoldMotionConfig {
  readonly policyVersion: string;
  readonly mode: 'hold';
  readonly primitive: 'alignment-hold';
  readonly parts: readonly string[];
  readonly toleranceDeg: number;
  readonly maxSlope: number;
  readonly minHoldMs: number;
}

export interface BalanceHoldMotionConfig {
  readonly policyVersion: string;
  readonly mode: 'hold';
  readonly primitive: 'balance-hold';
  readonly bilateralParts: readonly KeypointName[];
  readonly maxTorsoTiltDeg: number;
  readonly minAnkleElevation: number;
  readonly minHoldMs: number;
}

export interface AngleHoldMotionConfig {
  readonly policyVersion: string;
  readonly mode: 'hold';
  readonly primitive: 'angle-hold';
  readonly parts: readonly string[];
  readonly measure: 'knee' | 'hip' | 'elbow';
  readonly minAngleDeg: number;
  readonly maxAngleDeg: number;
  readonly idealAngleDeg: number;
  readonly maxTorsoTiltDeg: number;
  readonly minHoldMs: number;
}

export interface VerticalOscillationMotionConfig {
  readonly policyVersion: string;
  readonly mode: 'oscillation';
  readonly primitive: 'vertical-oscillation';
  readonly parts: readonly string[];
  readonly minAmplitude: number;
  readonly minIntervalMs: number;
}

export interface SpreadCycleMotionConfig {
  readonly policyVersion: string;
  readonly mode: 'cycle';
  readonly primitive: 'spread-cycle';
  readonly bilateralParts: readonly KeypointName[];
  readonly closedThreshold: number;
  readonly openThreshold: number;
  readonly minRange: number;
  readonly rangeScale: number;
}

export interface AlternatingMotionConfig {
  readonly policyVersion: string;
  readonly mode: 'oscillation';
  readonly primitive: 'alternating-lift' | 'alternating-flex' | 'alternating-hip-flex';
  readonly bilateralParts: readonly KeypointName[];
  readonly minPeak: number;
  readonly minIntervalMs: number;
  readonly targetPeak: number;
  readonly maxSlope?: number;
}

export interface ArmOscillationMotionConfig {
  readonly policyVersion: string;
  readonly mode: 'oscillation';
  readonly primitive: 'arm-oscillation';
  readonly bilateralParts: readonly KeypointName[];
  readonly minAmplitude: number;
  readonly minIntervalMs: number;
  readonly targetAmplitude: number;
}

export interface ReachHoldMotionConfig {
  readonly policyVersion: string;
  readonly mode: 'reach';
  readonly primitive: 'reach-hold';
  readonly parts: readonly string[];
  readonly maxHipAngleDeg: number;
  readonly minKneeAngleDeg: number;
  readonly minReachRatio: number;
  readonly maxLegSlope: number;
  readonly minHoldMs: number;
}

export type MotionRuleConfig =
  | JointCycleMotionConfig
  | PullCycleMotionConfig
  | AlignmentHoldMotionConfig
  | BalanceHoldMotionConfig
  | AngleHoldMotionConfig
  | VerticalOscillationMotionConfig
  | SpreadCycleMotionConfig
  | AlternatingMotionConfig
  | ArmOscillationMotionConfig
  | ReachHoldMotionConfig;

export interface CampusMotionRule {
  readonly exercise: SupportedExercise;
  readonly catalogId: string;
  readonly nameZh: string;
  readonly aliases: readonly string[];
  readonly standardRef: string;
  readonly recommendedView: RecommendedView;
  readonly motion: MotionRuleConfig;
  readonly scoring: {
    readonly policyVersion: string;
    readonly targetUnit: 'repetitions' | 'seconds';
    readonly minConfidence: number;
    readonly weights: Readonly<Record<DimensionKey, number>>;
    readonly tempo: { readonly minMs: number; readonly maxMs: number };
    readonly dimensionLabels: Readonly<Record<DimensionKey, string>>;
  };
  readonly advice: {
    readonly range: string;
    readonly stability: string;
    readonly tempoStyle: MotionMeasurementMode;
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function loadRules(): readonly CampusMotionRule[] {
  const raw = rawRuleSet as unknown as { schemaVersion?: unknown; rules?: unknown };
  if (raw?.schemaVersion !== '1.0' || !Array.isArray(raw.rules) || !raw.rules.length) {
    throw new FitnessError('CATALOG_INVALID', '校园运动规则表格式无效');
  }
  const seenExercise = new Set<string>();
  const seenCatalog = new Set<string>();
  const rules: CampusMotionRule[] = [];

  for (const entry of raw.rules as CampusMotionRule[]) {
    if (!entry.exercise || seenExercise.has(entry.exercise)) {
      throw new FitnessError('CATALOG_INVALID', `重复或非法的运动规则标识：${String(entry.exercise)}`);
    }
    if (!entry.catalogId || seenCatalog.has(entry.catalogId)) {
      throw new FitnessError('CATALOG_INVALID', `重复或非法的规则目录绑定：${String(entry.catalogId)}`);
    }
    const w = entry.scoring.weights;
    if (w.completion + w.rangeOfMotion + w.stability + w.tempo !== 100) {
      throw new FitnessError('CATALOG_INVALID', `运动规则 ${entry.exercise} 的四维权重之和必须为 100`);
    }
    if (entry.scoring.tempo.minMs <= 0 || entry.scoring.tempo.maxMs < entry.scoring.tempo.minMs) {
      throw new FitnessError('CATALOG_INVALID', `运动规则 ${entry.exercise} 的节奏窗口配置无效`);
    }
    seenExercise.add(entry.exercise);
    seenCatalog.add(entry.catalogId);
    rules.push(deepFreeze(structuredClone(entry)));
  }
  return Object.freeze(rules);
}

export const CAMPUS_MOTION_RULES: readonly CampusMotionRule[] = loadRules();

const BY_EXERCISE = new Map<string, CampusMotionRule>(CAMPUS_MOTION_RULES.map(rule => [rule.exercise, rule]));
const BY_CATALOG_ID = new Map<string, CampusMotionRule>(CAMPUS_MOTION_RULES.map(rule => [rule.catalogId, rule]));

export function getMotionRule(exercise: string): CampusMotionRule | undefined {
  return BY_EXERCISE.get(exercise);
}

export function getMotionRuleByCatalogId(catalogId: string): CampusMotionRule | undefined {
  return BY_CATALOG_ID.get(catalogId);
}
