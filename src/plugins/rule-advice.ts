import { Service, type Context } from 'cordis';
import type { AdviceItem, AdviceResult, FitnessAdvice, ScoreResult, WorkoutSession } from '../contracts.ts';
import type { FitnessExercises, HeuristicTechniqueStandard } from '../exercise-contracts.ts';
import { getMotionRule } from '../motion-rules.ts';
import type { SupportedExercise } from '../vision-contracts.ts';

const POLICY = Object.freeze({ id: 'demo-workout-advice', version: '0.3.0', kind: 'heuristic' as const });

function formatSeconds(ms: number): string {
  const seconds = ms / 1000;
  return Number.isInteger(seconds) ? String(seconds) : String(Math.round(seconds * 10) / 10);
}

const PLAIN_RANGE_ADVICE: Partial<Record<SupportedExercise, string>> = {
  squat: '下蹲幅度偏浅；在膝盖舒适的前提下可以再蹲深一点，侧面全身入镜会更清楚。',
  'push-up': '俯卧撑下放还不够深；手肘多弯一点让胸口更贴近地面，如果吃力可以先从跪姿练起。',
  crunch: '卷腹抬起幅度偏小；用腹部发力带动上背离地，别只用脖子往前凑。',
  'sit-up': '仰卧起坐起身幅度还不够完整；尽量坐起到手肘靠近膝盖，力量不足可先用卷腹过渡。',
  plank: '平板支撑身体还不够平直；收紧腹部和臀部，避免塌腰或把屁股撅太高。',
  'jump-rope': '跳绳起跳幅度偏小；保持前脚掌轻快弹性起跳，拍视频时让全身完整入镜。',
  'sit-and-reach': '坐位体前屈前屈幅度还可以再舒展一点；双腿保持伸直、呼气慢慢往前伸，切忌猛冲弹振，正式厘米数请以体测仪为准。',
  balance: '单脚站立姿态有些歪斜；支撑腿站直、另一只脚清晰离地，上身尽量保持竖直。',
};

const PLAIN_STABILITY_ADVICE: Partial<Record<SupportedExercise, string>> = {
  squat: '下蹲过程中身体有点晃；可以先减少连续次数，放慢速度把每一下做稳。',
  'push-up': '俯卧撑过程中身体不够稳；全程收紧腹部和臀部，让肩、臀、脚尽量保持一条直线。',
  crunch: '卷腹起落过程有些晃动；放慢下落节奏，用腹部稳稳控制身体。',
  'sit-up': '仰卧起坐起身有点借力甩动；匀速起坐与回落，避免惯性猛甩上半身。',
  plank: '平板支撑过程中身体晃动较明显；保持均匀呼吸别憋气，手肘稳稳撑在肩下。',
  'jump-rope': '跳绳节奏忽快忽慢；先稍微放慢摇绳速度，找稳均匀节拍再提速。',
  'sit-and-reach': '前屈到最远后有些晃动或弹振；伸到最远位置后稳稳停住即可，不要来回弹。',
  balance: '单脚站立晃动较明显；眼睛盯住前方一个固定点，微微收紧腹部把重心稳住。',
};

const RANGE_FINDING_CODES = new Set([
  'squat-shallow-depth', 'push-up-shallow-depth', 'crunch-shallow-lift', 'sit-up-shallow-lift',
  'plank-hip-sag', 'plank-hip-pike', 'plank-alignment',
  'jump-rope-low-bounce', 'sit-and-reach-short-reach', 'sit-and-reach-knee-bend', 'balance-torso-tilt',
]);

const STABILITY_FINDING_CODES = new Set([
  'squat-torso-lean', 'squat-sway', 'push-up-hip-sag', 'push-up-hip-pike', 'push-up-alignment',
  'crunch-sway', 'sit-up-sway', 'plank-sway', 'jump-rope-uneven-rhythm', 'sit-and-reach-bouncing', 'balance-sway',
]);

export class RuleAdvicePlugin extends Service implements FitnessAdvice {
  static provide = 'fitnessAdvice';

  constructor(ctx: Context) {
    super(ctx, 'fitnessAdvice');
  }

  private resolveTechnique(exercise: string): HeuristicTechniqueStandard | undefined {
    const library = this.ctx.reflect.get('fitnessExercises', true) as FitnessExercises | undefined;
    if (!library) return undefined;
    try {
      const standard = library.getStandard(exercise);
      return standard.technique.status === 'heuristic' ? standard.technique : undefined;
    } catch {
      return undefined;
    }
  }

  recommend(session: WorkoutSession, score: ScoreResult): AdviceResult {
    const items: AdviceItem[] = [];
    const add = (code: string, message: string) => items.push(Object.freeze({ code, message }));
    const value = (key: string) => score.dimensions.find(item => item.key === key)?.value;
    const technique = this.resolveTechnique(session.exercise);
    const motionExercise = technique?.motionExercise;
    const rule = motionExercise ? getMotionRule(motionExercise) : undefined;
    const isHold = technique?.targetUnit === 'seconds';
    const findings = score.findings ?? [];
    const tempoStyle = rule?.advice.tempoStyle ?? technique?.measurementMode ?? 'cycle';

    if (score.quality.excludedRepetitions > 0) {
      add('improve-capture', `有 ${score.quality.excludedRepetitions} 段画面因为光线或遮挡没看清，未计入评分；下次调整机位、让全身入镜会更准。`);
    }
    const completion = value('completion');
    if (completion !== undefined && completion < 1) {
      add('check-completion', isHold
        ? '有效保持时长还没达到本次目标秒数；先把动作稳住、保证拍摄完整，再慢慢加长时间。'
        : '这次有效次数还没达到目标；可以先拆成小组完成，或者把单次目标调低一点循序渐进。');
    }
    const range = value('rangeOfMotion');
    if (range !== undefined && range < 0.8) {
      const specific = findings.find(item => RANGE_FINDING_CODES.has(item.code) || item.code.endsWith('-range'));
      const fallback = (motionExercise ? PLAIN_RANGE_ADVICE[motionExercise] : undefined)
        ?? rule?.advice.range
        ?? '动作幅度稍微偏小；在身体舒适的范围内把动作做完整。';
      const detail = specific ? `${specific.summary}；${specific.tip}` : fallback;
      add('improve-range', motionExercise === 'plank' && !detail.includes('平板支撑')
        ? `平板支撑${detail}`
        : motionExercise === 'sit-and-reach' && !detail.includes('前屈')
          ? `坐位体前屈${detail}`
          : detail);
    }
    const stability = value('stability');
    if (stability !== undefined && stability < 0.8) {
      const specific = findings.find(item => STABILITY_FINDING_CODES.has(item.code) || item.code.endsWith('-stability'));
      const fallback = (motionExercise ? PLAIN_STABILITY_ADVICE[motionExercise] : undefined)
        ?? rule?.advice.stability
        ?? '动作过程中身体有些晃动；先放慢速度，把每一下做稳。';
      add('improve-stability', specific ? `${specific.summary}；${specific.tip}` : fallback);
    }
    const tempo = value('tempo');
    if (tempo !== undefined && tempo < 0.9) {
      const minSec = formatSeconds(technique?.tempo.minMs ?? 2_000);
      const maxSec = formatSeconds(technique?.tempo.maxMs ?? 5_000);
      if (isHold) {
        add('adjust-tempo', `单次连续保持时长不在建议的 ${minSec}–${maxSec} 秒区间内；尽量减少中途停顿，循序拉长连续支撑时间。`);
      } else if (tempoStyle === 'reach') {
        add('adjust-tempo', `前屈保持时长不在建议的 ${minSec}–${maxSec} 秒区间内；伸到最远位置后稳稳停住 ${minSec} 秒以上效果更好。`);
      } else if (tempoStyle === 'oscillation') {
        add('adjust-tempo', `单次节奏周期不在建议的 ${minSec}–${maxSec} 秒区间内；调整一下动作频率，保持稳定均匀的节拍。`);
      } else {
        add('adjust-tempo', `部分动作做得偏快或偏慢，建议每次控制在 ${minSec}–${maxSec} 秒左右，稳稳完成更有效果。`);
      }
    }
    if (!items.length) add('maintain', '这次动作完成得很稳，继续保持当前节奏和规范度就可以！');
    return Object.freeze({ policy: POLICY, items: Object.freeze(items) });
  }
}
