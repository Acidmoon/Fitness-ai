import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntime, mountPlugins } from '../src/runtime.ts';
import { AssessmentPlugin } from '../src/plugins/assessment.ts';
import { ExerciseLibraryPlugin } from '../src/plugins/exercise-library.ts';
import { JointMotionPlugin } from '../src/plugins/joint-motion.ts';
import { RuleAdvicePlugin } from '../src/plugins/rule-advice.ts';
import { RuleScoringPlugin } from '../src/plugins/rule-scoring.ts';
import { WorkoutInputPlugin } from '../src/plugins/workout-input.ts';
import { describeFormLevel, evaluateFitnessBenchmark } from '../src/fitness-benchmarks.ts';
import { makeFrames } from './vision-fixtures.ts';

const FORBIDDEN_JARGON = /\b(FMS|NASM|OHSA|Valgus|PAR-Q|FITT-VP|RPE|RIR|ACSM|NSCA|McGill|Strand|Springer)\b|归一化|演示规则/i;

test('college benchmarks classify male/female/grade levels and never fabricate sit-and-reach cm grades', () => {
  const femaleFreshmanPass = evaluateFitnessBenchmark('sit-up', 26, { sex: 'female', gradeGroup: 'freshman-sophomore' });
  assert.equal(femaleFreshmanPass?.level, 'pass');
  assert.match(femaleFreshmanPass?.label ?? '', /及格.*大一大二女生/);

  const femaleSeniorSameCount = evaluateFitnessBenchmark('sit-up', 26, { sex: 'female', gradeGroup: 'junior-senior' });
  assert.equal(femaleSeniorSameCount?.level, 'improve');

  const femaleSeniorExcellent = evaluateFitnessBenchmark('sit-up', 55, { sex: 'female', gradeGroup: 'junior-senior' });
  assert.equal(femaleSeniorExcellent?.level, 'excellent');

  const malePushupGood = evaluateFitnessBenchmark('push-up', 30, { sex: 'male', gradeGroup: 'freshman-sophomore' });
  assert.equal(malePushupGood?.level, 'good');
  assert.equal(malePushupGood?.unit, 'repetitions');

  const femalePlankExcellent = evaluateFitnessBenchmark('plank', 105, { sex: 'female', gradeGroup: 'other' });
  assert.equal(femalePlankExcellent?.level, 'excellent');
  assert.equal(femalePlankExcellent?.unit, 'seconds');

  const balanceGood = evaluateFitnessBenchmark('balance', 32, { sex: 'male', gradeGroup: 'freshman-sophomore' });
  assert.equal(balanceGood?.level, 'good');

  const sitAndReach = evaluateFitnessBenchmark('sit-and-reach', 5, { sex: 'female', gradeGroup: 'freshman-sophomore' });
  assert.equal(sitAndReach, undefined, '单目 2D 视频不能伪造坐位体前屈厘米等级');
});

test('dual-axis scoring separates movement formScore from target completion and stays jargon-free', async () => {
  const ctx = createRuntime();
  await mountPlugins(ctx, [
    ExerciseLibraryPlugin,
    WorkoutInputPlugin,
    RuleScoringPlugin,
    RuleAdvicePlugin,
    AssessmentPlugin,
  ]);
  try {
    // Low completion (only 2 reps out of 20 target) but crisp technique:
    // total is pulled down by completion, while formScore stays 100 and formLevel is 'standard'.
    const result = ctx.fitnessAssessment.evaluate({
      schemaVersion: '1.0',
      sessionId: 'dual-axis-1',
      exercise: 'squat',
      targetRepetitions: 20,
      repetitions: [
        { rangeOfMotion: 1, stability: 1, durationMs: 3_000, confidence: 0.95 },
        { rangeOfMotion: 1, stability: 1, durationMs: 3_200, confidence: 0.96 },
      ],
      benchmarkContext: { sex: 'male', gradeGroup: 'freshman-sophomore' },
    });

    assert.equal(result.score.formScore, 100);
    assert.equal(result.score.formLevel, 'standard');
    assert.equal(result.score.formLabel, '动作很规范');
    assert.equal(result.score.findings?.length, 0);
    assert.ok(result.score.total < 90, '总分仍受目标完成度影响，保持向后兼容');
    assert.equal(result.score.fitnessBenchmark?.level, 'improve');
    assert.equal(result.score.fitnessBenchmark?.observedValue, 2);

    // Poor form even when target is met -> formScore is low, findings populated, plain Chinese only.
    const flawed = ctx.fitnessAssessment.evaluate({
      schemaVersion: '1.0',
      sessionId: 'dual-axis-2',
      exercise: 'push-up',
      targetRepetitions: 2,
      repetitions: [
        { rangeOfMotion: 0.55, stability: 0.58, durationMs: 3_000, confidence: 0.9 },
        { rangeOfMotion: 0.52, stability: 0.6, durationMs: 3_000, confidence: 0.9 },
      ],
    });
    assert.ok((flawed.score.formScore ?? 100) < 75);
    assert.equal(flawed.score.formLevel, 'needs-work');
    assert.ok((flawed.score.findings?.length ?? 0) >= 2);
    assert.equal(flawed.score.fitnessBenchmark, undefined, '未提供学生参考信息时不评体能等级');

    const serialized = JSON.stringify({ result, flawed });
    assert.doesNotMatch(serialized, FORBIDDEN_JARGON);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('joint-motion distinguishes plank hip sag vs hip pike into plain-language findings', async () => {
  const ctx = createRuntime();
  await mountPlugins(ctx, [JointMotionPlugin]);
  try {
    // Build a 4-second plank where hips sag slightly downward (hip.y > lineY, still within 25 deg tolerance).
    const sagSeries = Array.from({ length: 42 }, () => ({
      left_shoulder: [180, 260] as const,
      left_hip: [320, 282] as const,
      left_knee: [390, 271] as const,
      left_ankle: [460, 260] as const,
      right_shoulder: [180, 260] as const,
      right_hip: [320, 282] as const,
      right_knee: [390, 271] as const,
      right_ankle: [460, 260] as const,
    }));
    const sagAnalysis = ctx.fitnessMotion.analyze(makeFrames(sagSeries, 100), {
      exercise: 'plank',
      targetRepetitions: 30,
      sessionId: 'plank-sag',
    });
    assert.ok(sagAnalysis.repetitions.length >= 1);
    assert.ok(sagAnalysis.findings?.some(item => item.code === 'plank-hip-sag'), '应识别出塌腰问题');

    // Build a 4-second plank where hips pike slightly upward (hip.y < lineY).
    const pikeSeries = Array.from({ length: 42 }, () => ({
      left_shoulder: [180, 260] as const,
      left_hip: [320, 238] as const,
      left_knee: [390, 249] as const,
      left_ankle: [460, 260] as const,
      right_shoulder: [180, 260] as const,
      right_hip: [320, 238] as const,
      right_knee: [390, 249] as const,
      right_ankle: [460, 260] as const,
    }));
    const pikeAnalysis = ctx.fitnessMotion.analyze(makeFrames(pikeSeries, 100), {
      exercise: 'plank',
      targetRepetitions: 30,
      sessionId: 'plank-pike',
    });
    assert.ok(pikeAnalysis.repetitions.length >= 1);
    assert.ok(pikeAnalysis.findings?.some(item => item.code === 'plank-hip-pike'), '应识别出抬臀问题');
  } finally {
    await ctx.fiber.dispose();
  }
});

test('describeFormLevel downgrades standard formScore when clear biomechanical findings exist', () => {
  const level = describeFormLevel(90, [{
    code: 'sit-and-reach-knee-bend',
    severity: 'clear',
    summary: '前伸时膝盖有点微弯',
    tip: '双腿伸直贴近地面。',
  }]);
  assert.equal(level.level, 'minor-flaw');
});
