import { Service, type Context } from 'cordis';
import {
  FitnessError,
  type DimensionKey,
  type FitnessScoring,
  type MovementFinding,
  type ScoreDimension,
  type ScoreResult,
  type WorkoutSession,
} from '../contracts.ts';
import type { HeuristicTechniqueStandard } from '../exercise-contracts.ts';
import { describeFormLevel, evaluateFitnessBenchmark } from '../fitness-benchmarks.ts';
import { getMotionRule } from '../motion-rules.ts';
import type { SupportedExercise } from '../vision-contracts.ts';

function round(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function dimension(key: DimensionKey, label: string, value: number, weight: number): ScoreDimension {
  return Object.freeze({ key, label, value, weight, points: round(value * weight) });
}

const DEFAULT_LABELS: Readonly<Record<DimensionKey, string>> = Object.freeze({
  completion: '可评估次数完成度', rangeOfMotion: '动作幅度', stability: '稳定性', tempo: '节奏',
});

function labelsFor(standard: HeuristicTechniqueStandard): Readonly<Record<DimensionKey, string>> {
  return getMotionRule(standard.motionExercise)?.scoring.dimensionLabels ?? DEFAULT_LABELS;
}

function synthesizeFallbackFindings(
  exercise: SupportedExercise,
  rangeValue: number,
  stabilityValue: number,
): readonly MovementFinding[] {
  const items: MovementFinding[] = [];
  const rule = getMotionRule(exercise);
  if (rangeValue < 0.8) {
    const severity = rangeValue < 0.6 ? 'clear' as const : 'mild' as const;
    const byExercise: Partial<Record<SupportedExercise, { code: string; summary: string; tip: string }>> = {
      squat: { code: 'squat-shallow-depth', summary: '下蹲幅度偏浅', tip: '膝盖不疼的前提下，可以试着再蹲深一点。' },
      'push-up': { code: 'push-up-shallow-depth', summary: '俯卧撑下放还不够深', tip: '手肘多弯一点让胸口更贴近地面，吃力可先从跪姿练起。' },
      crunch: { code: 'crunch-shallow-lift', summary: '卷腹抬起幅度偏小', tip: '用腹部发力把上背卷离地面，别只用脖子发力。' },
      'sit-up': { code: 'sit-up-shallow-lift', summary: '仰卧起坐起身幅度还不够完整', tip: '尽量坐起到手肘靠近膝盖，吃力可先练卷腹过渡。' },
      plank: { code: 'plank-alignment', summary: '平板支撑身体不够平直', tip: '收紧腰腹和臀部，避免塌腰或撅屁股。' },
      'jump-rope': { code: 'jump-rope-low-bounce', summary: '起跳幅度偏小', tip: '前脚掌轻快弹性起跳，拍视频时保持全身入镜。' },
      'sit-and-reach': { code: 'sit-and-reach-short-reach', summary: '前屈拉伸幅度还可以再舒展一点', tip: '双腿伸直呼气慢推，切忌猛冲弹振；准确厘米数请以体测仪为准。' },
      balance: { code: 'balance-torso-tilt', summary: '单脚站立姿态有些歪斜', tip: '支撑腿站直、另一只脚清晰离地，目光盯住前方固定点。' },
    };
    const spec = byExercise[exercise] ?? {
      code: `${exercise}-range`,
      summary: `${rule?.nameZh ?? exercise}动作幅度偏小`,
      tip: rule?.advice.range ?? '在身体舒适可控范围内把动作做完整。',
    };
    items.push(Object.freeze({ code: spec.code, severity, summary: spec.summary, tip: spec.tip }));
  }
  if (stabilityValue < 0.8) {
    const severity = stabilityValue < 0.65 ? 'clear' as const : 'mild' as const;
    const byExercise: Partial<Record<SupportedExercise, { code: string; summary: string; tip: string }>> = {
      squat: { code: 'squat-sway', summary: '下蹲过程身体有些晃动', tip: '双脚踩稳、放慢速度，把每一下做稳。' },
      'push-up': { code: 'push-up-alignment', summary: '俯卧撑身体不够稳', tip: '全程收紧腰腹和臀部，身体尽量像平板一样上下移动。' },
      crunch: { code: 'crunch-sway', summary: '卷腹起落过程有点借力晃动', tip: '放慢下落速度，用腹部稳稳控制身体。' },
      'sit-up': { code: 'sit-up-sway', summary: '起身时有借力甩动', tip: '匀速起坐与回落，避免惯性甩动上半身。' },
      plank: { code: 'plank-sway', summary: '平板支撑过程有些晃动', tip: '手肘稳稳撑在肩下，保持均匀呼吸别憋气。' },
      'jump-rope': { code: 'jump-rope-uneven-rhythm', summary: '跳绳节奏不够均匀', tip: '放慢一点摇绳速度，先找稳节拍再提速。' },
      'sit-and-reach': { code: 'sit-and-reach-bouncing', summary: '前屈保持时有些晃动或弹振', tip: '伸到最远后稳稳停住 2 秒以上，别一顿一顿往前弹。' },
      balance: { code: 'balance-sway', summary: '单脚站立晃动较明显', tip: '微收核心并把重心稳在支撑脚掌中间。' },
    };
    const spec = byExercise[exercise] ?? {
      code: `${exercise}-stability`,
      summary: `${rule?.nameZh ?? exercise}稳定性偏弱`,
      tip: rule?.advice.stability ?? '先放慢速度，把每一下控制稳。',
    };
    items.push(Object.freeze({ code: spec.code, severity, summary: spec.summary, tip: spec.tip }));
  }
  return Object.freeze(items);
}

export class RuleScoringPlugin extends Service implements FitnessScoring {
  static provide = 'fitnessScoring';
  static inject = ['fitnessExercises', 'fitnessInput'];

  constructor(ctx: Context) {
    super(ctx, 'fitnessScoring');
  }

  score(value: WorkoutSession): ScoreResult {
    const session = this.ctx.fitnessInput.parse(value);
    const exerciseStandard = this.ctx.fitnessExercises.getStandard(session.exercise);
    const standard = exerciseStandard.technique;
    if (standard.status !== 'heuristic') {
      throw new FitnessError('STANDARD_UNAVAILABLE', `该动作尚无可执行的质量评分标准：${session.exercise}`);
    }
    const usable = session.repetitions.filter(rep => rep.confidence >= standard.minConfidence);
    if (!usable.length) {
      throw new FitnessError('INSUFFICIENT_DATA', `没有置信度达到 ${standard.minConfidence} 的动作记录，请改善采集条件后重试`);
    }
    const mean = (select: (rep: typeof usable[number]) => number) =>
      usable.reduce((sum, rep) => sum + select(rep), 0) / usable.length;
    const observedProgress = standard.targetUnit === 'seconds'
      ? usable.reduce((sum, rep) => sum + rep.durationMs, 0) / 1000
      : usable.length;
    const rangeValue = mean(rep => rep.rangeOfMotion);
    const stabilityValue = mean(rep => rep.stability);
    const tempoValue = mean(rep => Math.min(rep.durationMs / standard.tempo.minMs, standard.tempo.maxMs / rep.durationMs, 1));
    const labels = labelsFor(standard);
    const dimensions = Object.freeze([
      dimension('completion', labels.completion, Math.min(observedProgress / session.targetRepetitions, 1), standard.weights.completion),
      dimension('rangeOfMotion', labels.rangeOfMotion, rangeValue, standard.weights.rangeOfMotion),
      dimension('stability', labels.stability, stabilityValue, standard.weights.stability),
      dimension('tempo', labels.tempo, tempoValue, standard.weights.tempo),
    ]);
    const formWeightTotal = standard.weights.rangeOfMotion + standard.weights.stability + standard.weights.tempo;
    const formScore = formWeightTotal > 0
      ? round(((rangeValue * standard.weights.rangeOfMotion
        + stabilityValue * standard.weights.stability
        + tempoValue * standard.weights.tempo) / formWeightTotal) * 100)
      : round(dimensions.reduce((sum, item) => sum + item.points, 0));
    const findings = session.findings && session.findings.length > 0
      ? session.findings
      : synthesizeFallbackFindings(standard.motionExercise, rangeValue, stabilityValue);
    const formSummary = describeFormLevel(formScore, findings);
    const fitnessBenchmark = session.benchmarkContext
      ? evaluateFitnessBenchmark(standard.motionExercise, observedProgress, session.benchmarkContext)
      : undefined;

    return Object.freeze({
      policy: standard.policy,
      standard: Object.freeze({ exerciseId: exerciseStandard.exerciseId, sourceRevision: exerciseStandard.sourceRevision }),
      total: round(dimensions.reduce((sum, item) => sum + item.points, 0)),
      dimensions,
      quality: Object.freeze({
        observedRepetitions: session.repetitions.length,
        evaluatedRepetitions: usable.length,
        excludedRepetitions: session.repetitions.length - usable.length,
      }),
      formScore,
      formLevel: formSummary.level,
      formLabel: formSummary.label,
      findings,
      ...(fitnessBenchmark === undefined ? {} : { fitnessBenchmark }),
    });
  }
}
