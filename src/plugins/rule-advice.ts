import { Service, type Context } from 'cordis';
import type { AdviceItem, AdviceResult, FitnessAdvice, ScoreResult, WorkoutSession } from '../contracts.ts';
import type { FitnessExercises, HeuristicTechniqueStandard } from '../exercise-contracts.ts';
import { getMotionRule } from '../motion-rules.ts';

const POLICY = Object.freeze({ id: 'demo-workout-advice', version: '0.2.0', kind: 'heuristic' as const });

function formatSeconds(ms: number): string {
  const seconds = ms / 1000;
  return Number.isInteger(seconds) ? String(seconds) : String(Math.round(seconds * 10) / 10);
}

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
    const rule = technique ? getMotionRule(technique.motionExercise) : undefined;
    const isHold = technique?.targetUnit === 'seconds';
    const tempoStyle = rule?.advice.tempoStyle ?? technique?.measurementMode ?? 'cycle';

    if (score.quality.excludedRepetitions > 0) {
      add('improve-capture', `有 ${score.quality.excludedRepetitions} 条记录因置信度不足被排除；请检查遮挡、机位和光照后重新采集。`);
    }
    const completion = value('completion');
    if (completion !== undefined && completion < 1) {
      add('check-completion', isHold
        ? '有效保持总时长尚未达到目标秒数；先确认姿态稳定和拍摄完整，再循序渐进提升目标时长。'
        : '可评估次数尚未达到目标；先确认记录完整，再根据自身状态调整分组和目标。');
    }
    const range = value('rangeOfMotion');
    if (range !== undefined && range < 0.8) {
      add('improve-range', rule?.advice.range
        ?? '动作幅度指标偏低；参考动作示范检查完成范围，在舒适、可控的范围内练习。');
    }
    const stability = value('stability');
    if (stability !== undefined && stability < 0.8) {
      add('improve-stability', rule?.advice.stability
        ?? '稳定性指标偏低；先减少连续次数，关注身体控制和动作一致性。');
    }
    const tempo = value('tempo');
    if (tempo !== undefined && tempo < 0.9) {
      const minSec = formatSeconds(technique?.tempo.minMs ?? 2_000);
      const maxSec = formatSeconds(technique?.tempo.maxMs ?? 5_000);
      if (isHold) {
        add('adjust-tempo', `单次连续保持时长偏离本演示规则的 ${minSec}–${maxSec} 秒区间；可减少中途停顿，循序延长连续保持时间。`);
      } else if (tempoStyle === 'reach') {
        add('adjust-tempo', `前屈保持时长偏离本演示规则的 ${minSec}–${maxSec} 秒区间；建议到达前屈极值后平稳保持 ${minSec} 秒以上。`);
      } else if (tempoStyle === 'oscillation') {
        add('adjust-tempo', `单次节奏周期偏离本演示规则的 ${minSec}–${maxSec} 秒区间；可调整动作频率保持均匀节拍。`);
      } else {
        add('adjust-tempo', `部分动作时长偏离本演示规则的 ${minSec}–${maxSec} 秒区间；可放慢过快动作并检查采集时间。`);
      }
    }
    if (!items.length) add('maintain', '本次数据满足当前演示规则；保持动作质量，并根据后续记录观察变化。');
    return Object.freeze({ policy: POLICY, items: Object.freeze(items) });
  }
}
