import type {
  BenchmarkContext,
  BenchmarkLevel,
  CollegeGradeGroup,
  FitnessBenchmark,
  FormLevel,
  MovementFinding,
} from './contracts.ts';
import type { SupportedExercise } from './vision-contracts.ts';

/**
 * College physical-fitness reference benchmarks & plain-language form descriptors.
 *
 * Scientific bases (used internally for thresholds; UI text remains plain Chinese):
 * - Sit-up (female): China National Student Physical Health Standard (2014 rev.)
 * - Push-up: ACSM Guidelines for Exercise Testing and Prescription (20–29 age band)
 * - Plank: Strand et al. (2014), Journal of Human Kinetics (college cohort)
 * - Single-leg balance: Springer et al. (2007), Unipedal Stance Test (eyes open, 18–39)
 * - Sit-and-reach: intentionally returns undefined — monocular 2D video cannot measure
 *   physical centimeters without an external scale, so we never fabricate official grades.
 */

interface ThresholdBand {
  readonly pass: number;
  readonly good: number;
  readonly excellent: number;
  readonly unit: 'repetitions' | 'seconds';
  readonly basis: string;
  readonly note?: string;
}

const LEVEL_LABELS: Readonly<Record<BenchmarkLevel, string>> = Object.freeze({
  excellent: '优秀',
  good: '良好',
  pass: '及格',
  improve: '待提升',
});

const GROUP_LABELS: Readonly<Record<CollegeGradeGroup, string>> = Object.freeze({
  'freshman-sophomore': '大一大二',
  'junior-senior': '大三大四',
  other: '高校学生',
});

function roundValue(value: number, unit: 'repetitions' | 'seconds'): number {
  return unit === 'seconds' ? Math.round(value * 10) / 10 : Math.round(value);
}

function resolveBand(exercise: SupportedExercise, context: BenchmarkContext): ThresholdBand | undefined {
  const isMale = context.sex === 'male';
  const isUpper = context.gradeGroup === 'junior-senior';

  switch (exercise) {
    case 'sit-up':
      if (!isMale) {
        return {
          pass: isUpper ? 28 : 26,
          good: isUpper ? 46 : 44,
          excellent: isUpper ? 54 : 52,
          unit: 'repetitions',
          basis: '国家学生体质健康标准（大学女生 1 分钟参考）',
          note: '按单次视频有效次数对照，正式体测以 1 分钟计时为准。',
        };
      }
      return {
        pass: isUpper ? 30 : 28,
        good: isUpper ? 44 : 42,
        excellent: isUpper ? 54 : 52,
        unit: 'repetitions',
        basis: '大学生腹部耐力参考',
        note: '高校男生国标重点考察引体向上，本项按常见腹部耐力区间参考。',
      };
    case 'push-up':
      return isMale
        ? {
          pass: 20,
          good: 29,
          excellent: 36,
          unit: 'repetitions',
          basis: '大学生上肢耐力参考',
          note: '参考 20–29 岁连续标准俯卧撑区间。',
        }
        : {
          pass: 15,
          good: 21,
          excellent: 30,
          unit: 'repetitions',
          basis: '大学生上肢耐力参考',
          note: '参考 20–29 岁连续俯卧撑或跪姿俯卧撑区间。',
        };
    case 'plank':
      return isMale
        ? {
          pass: 60,
          good: 100,
          excellent: 130,
          unit: 'seconds',
          basis: '大学生核心耐力参考',
          note: '按保持规范姿态的有效累计秒数参考。',
        }
        : {
          pass: 45,
          good: 75,
          excellent: 100,
          unit: 'seconds',
          basis: '大学生核心耐力参考',
          note: '按保持规范姿态的有效累计秒数参考。',
        };
    case 'balance':
      return {
        pass: 15,
        good: 30,
        excellent: 42,
        unit: 'seconds',
        basis: '青年睁眼单脚平衡参考',
        note: '参考睁眼单脚站立区间（常用 45 秒为高水平参考）。',
      };
    case 'squat':
      return isMale
        ? {
          pass: 20,
          good: 35,
          excellent: 45,
          unit: 'repetitions',
          basis: '大学生下肢耐力参考',
          note: '按单次视频有效自重深蹲次数参考。',
        }
        : {
          pass: 15,
          good: 28,
          excellent: 38,
          unit: 'repetitions',
          basis: '大学生下肢耐力参考',
          note: '按单次视频有效自重深蹲次数参考。',
        };
    case 'crunch':
      return isMale
        ? {
          pass: 25,
          good: 40,
          excellent: 55,
          unit: 'repetitions',
          basis: '大学生核心耐力参考',
        }
        : {
          pass: 20,
          good: 35,
          excellent: 50,
          unit: 'repetitions',
          basis: '大学生核心耐力参考',
        };
    case 'jump-rope':
      return isMale
        ? {
          pass: 80,
          good: 120,
          excellent: 150,
          unit: 'repetitions',
          basis: '校园跳绳耐力参考',
          note: '视频按身体起跳节律计数，正式测试以一分钟过绳次数为准。',
        }
        : {
          pass: 75,
          good: 115,
          excellent: 145,
          unit: 'repetitions',
          basis: '校园跳绳耐力参考',
          note: '视频按身体起跳节律计数，正式测试以一分钟过绳次数为准。',
        };
    case 'pull-up':
      if (isMale) {
        return {
          pass: isUpper ? 11 : 10,
          good: isUpper ? 16 : 15,
          excellent: isUpper ? 18 : 17,
          unit: 'repetitions',
          basis: '国家学生体质健康标准（大学男生引体向上参考）',
          note: '按单次视频有效拉升次数对照，正式体测以标准正握过杠计数为准。',
        };
      }
      return undefined;
    case 'knee-push-up':
      return !isMale
        ? {
          pass: 15,
          good: 21,
          excellent: 30,
          unit: 'repetitions',
          basis: '大学生上肢耐力参考',
          note: '参考 20–29 岁连续跪姿俯卧撑区间。',
        }
        : undefined;
    case 'sit-and-reach':
    default:
      // Never fabricate physical centimeter or uncalibrated grades from monocular 2D video.
      return undefined;
  }
}

export function evaluateFitnessBenchmark(
  exercise: SupportedExercise,
  observedProgress: number,
  context: BenchmarkContext,
): FitnessBenchmark | undefined {
  if (!Number.isFinite(observedProgress) || observedProgress < 0) return undefined;
  const band = resolveBand(exercise, context);
  if (!band) return undefined;

  let level: BenchmarkLevel;
  if (observedProgress >= band.excellent) level = 'excellent';
  else if (observedProgress >= band.good) level = 'good';
  else if (observedProgress >= band.pass) level = 'pass';
  else level = 'improve';

  const sexLabel = context.sex === 'male' ? '男生' : '女生';
  const groupLabel = GROUP_LABELS[context.gradeGroup];
  const label = `${LEVEL_LABELS[level]}（${groupLabel}${sexLabel}参考）`;

  return Object.freeze({
    level,
    label,
    basis: band.basis,
    observedValue: roundValue(observedProgress, band.unit),
    unit: band.unit,
    ...(band.note ? { note: band.note } : {}),
  });
}

export function describeFormLevel(
  formScore: number,
  findings: readonly MovementFinding[],
): { readonly level: FormLevel; readonly label: string } {
  const hasClearFinding = findings.some(item => item.severity === 'clear');
  if (formScore >= 88 && !hasClearFinding) {
    return Object.freeze({ level: 'standard' as const, label: '动作很规范' });
  }
  if (formScore >= 70 && findings.filter(item => item.severity === 'clear').length <= 1) {
    return Object.freeze({ level: 'minor-flaw' as const, label: '基本到位，有小细节可微调' });
  }
  return Object.freeze({ level: 'needs-work' as const, label: '动作有些变形，建议先放慢调整' });
}
