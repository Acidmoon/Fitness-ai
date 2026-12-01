import { Service, type Context } from 'cordis';
import { FitnessError, type MovementFinding } from '../contracts.ts';
import {
  getMotionRule,
  type AlignmentHoldMotionConfig, type AlternatingMotionConfig, type AngleHoldMotionConfig,
  type ArmOscillationMotionConfig, type BalanceHoldMotionConfig, type JointCycleMotionConfig,
  type JointMeasure, type MotionRuleConfig, type PullCycleMotionConfig,
  type ReachHoldMotionConfig, type SpreadCycleMotionConfig, type VerticalOscillationMotionConfig,
} from '../motion-rules.ts';
import {
  isSupportedExercise, type FitnessMotion, type Keypoint, type KeypointName, type MotionAnalysis,
  type MotionHold, type MotionRepetition, type MotionRequest, type PoseFrame,
  type PoseSequence, type SupportedExercise,
} from '../vision-contracts.ts';

const MIN_POINT_CONFIDENCE = 0.3;
const MAX_GAP_MS = 350;
const EPSILON = 1e-6;
const MAX_CYCLE_MS = 15_000;
const clamp = (value: number) => Math.max(0, Math.min(1, value));
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const deviation = (values: readonly number[]) => {
  const center = mean(values);
  return Math.sqrt(mean(values.map(value => (value - center) ** 2)));
};

function percentile(values: readonly number[], fraction: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round(fraction * (sorted.length - 1))));
  return sorted[index]!;
}

function medianPush(history: number[], value: number): number {
  history.push(value);
  if (history.length > 3) history.shift();
  const sorted = [...history].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

type Side = 'left' | 'right';

export function jointAngle(a: Keypoint, b: Keypoint, c: Keypoint): number | null {
  const ax = a.x - b.x; const ay = a.y - b.y;
  const cx = c.x - b.x; const cy = c.y - b.y;
  const denominator = Math.hypot(ax, ay) * Math.hypot(cx, cy);
  if (denominator < EPSILON) return null;
  return Math.acos(Math.max(-1, Math.min(1, (ax * cx + ay * cy) / denominator))) * 180 / Math.PI;
}

/** Degrees between the hip→shoulder vector and the horizontal axis (0 = lying flat). */
function torsoLift(shoulder: Keypoint, hip: Keypoint): number | null {
  const dx = Math.abs(shoulder.x - hip.x);
  const dy = Math.abs(shoulder.y - hip.y);
  if (Math.hypot(dx, dy) < EPSILON) return null;
  return Math.atan2(dy, dx) * 180 / Math.PI;
}

type Profile = MotionRuleConfig;

/** Mutable during extraction (signal normalization); frozen before it leaves `analyze`. */
interface Feature {
  frameIndex: number;
  timestampMs: number;
  angle: number | null;
  confidence: number;
  torsoInclination: number | null;
  bodyAlignment: number | null;
  signal: number | null;
  slope: number | null;
  bodyLength: number | null;
  kneeAngle: number | null;
  upright: boolean;
  /** Signed hip vertical offset normalized by body length (> 0 means hip sagging toward floor, < 0 means hip piking up). */
  hipSagRatio: number | null;
  leftSignal?: number | null;
  rightSignal?: number | null;
  symmetry?: number | null;
  sway?: number | null;
}

function emptyFeature(frame: PoseFrame, confidence: number): Feature {
  return {
    frameIndex: frame.frameIndex, timestampMs: frame.timestampMs, confidence,
    angle: null, torsoInclination: null, bodyAlignment: null,
    signal: null, slope: null, bodyLength: null, kneeAngle: null, upright: false, hipSagRatio: null,
  };
}

function namesFor(side: Side, parts: readonly string[]): KeypointName[] {
  return parts.map(part => `${side}_${part}` as KeypointName);
}

function points(frame: PoseFrame, names: readonly KeypointName[]): Keypoint[] {
  return names.map(name => frame.keypoints.find(point => point.name === name)!);
}

function inBounds(point: Keypoint, poses: PoseSequence): boolean {
  return point.confidence >= MIN_POINT_CONFIDENCE
    && point.x >= 0 && point.x < poses.video.width
    && point.y >= 0 && point.y < poses.video.height;
}

function measureAngle(measure: JointMeasure, point: (name: string) => Keypoint): number | null {
  switch (measure) {
    case 'knee': return jointAngle(point('hip'), point('knee'), point('ankle'));
    case 'elbow': return jointAngle(point('shoulder'), point('elbow'), point('wrist'));
    case 'hip': return jointAngle(point('shoulder'), point('hip'), point('knee'));
    case 'hipAnkle': return jointAngle(point('shoulder'), point('hip'), point('ankle'));
    case 'torsoLift': return torsoLift(point('shoulder'), point('hip'));
    case 'backArch': return jointAngle(point('shoulder'), point('hip'), point('ankle'));
  }
}

function midpoint(a: Keypoint, b: Keypoint, name: KeypointName): Keypoint {
  return { name, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, confidence: (a.confidence + b.confidence) / 2 };
}

function extractBalance(poses: PoseSequence, profile: BalanceHoldMotionConfig): { side: Side; features: Feature[] } {
  const angleHistory: number[] = [];
  const elevationHistory: number[] = [];
  let lastValid = -Infinity;
  let leftStanceCount = 0;
  let rightStanceCount = 0;

  const frames = poses.frames.map((frame): Feature => {
    const selected = points(frame, profile.bilateralParts);
    const confidence = mean(selected.map(point => point.confidence));
    const base = { frameIndex: frame.frameIndex, timestampMs: frame.timestampMs, confidence };
    if (!selected.every(point => inBounds(point, poses))) {
      return {
        ...base, angle: null, torsoInclination: null, bodyAlignment: null,
        signal: null, slope: null, bodyLength: null, kneeAngle: null, upright: false, hipSagRatio: null,
      };
    }
    const byName = (name: KeypointName) => frame.keypoints.find(item => item.name === name)!;
    const leftShoulder = byName('left_shoulder');
    const rightShoulder = byName('right_shoulder');
    const leftHip = byName('left_hip');
    const rightHip = byName('right_hip');
    const leftAnkle = byName('left_ankle');
    const rightAnkle = byName('right_ankle');

    const midShoulder = midpoint(leftShoulder, rightShoulder, 'left_shoulder');
    const midHip = midpoint(leftHip, rightHip, 'left_hip');
    const leftStanding = leftAnkle.y >= rightAnkle.y;
    const standingAnkle = leftStanding ? leftAnkle : rightAnkle;
    const raisedAnkle = leftStanding ? rightAnkle : leftAnkle;

    const span = Math.hypot(standingAnkle.x - midShoulder.x, standingAnkle.y - midShoulder.y);
    const bodyAlignment = jointAngle(midShoulder, midHip, standingAnkle);
    if (bodyAlignment === null || span < EPSILON) {
      return {
        ...base, angle: null, torsoInclination: null, bodyAlignment: null,
        signal: null, slope: null, bodyLength: null, kneeAngle: null, upright: false, hipSagRatio: null,
      };
    }
    const torsoInclination = Math.atan2(Math.abs(midShoulder.x - midHip.x), Math.abs(midShoulder.y - midHip.y)) * 180 / Math.PI;
    const upright = midShoulder.y < midHip.y && midHip.y < standingAnkle.y;
    const rawElevation = (standingAnkle.y - raisedAnkle.y) / span;

    if (frame.timestampMs - lastValid > MAX_GAP_MS) {
      angleHistory.length = 0;
      elevationHistory.length = 0;
    }
    lastValid = frame.timestampMs;
    const smoothedAngle = medianPush(angleHistory, bodyAlignment);
    const smoothedElevation = medianPush(elevationHistory, rawElevation);
    if (leftStanding) leftStanceCount++;
    else rightStanceCount++;

    return {
      ...base,
      angle: smoothedAngle,
      torsoInclination,
      bodyAlignment,
      signal: smoothedElevation,
      slope: Math.abs(standingAnkle.x - midShoulder.x) / span,
      bodyLength: span,
      kneeAngle: null,
      upright,
      hipSagRatio: null,
    };
  });

  const side: Side = leftStanceCount >= rightStanceCount ? 'left' : 'right';
  return { side, features: frames };
}

function extractPull(poses: PoseSequence, profile: PullCycleMotionConfig): { side: Side; features: Feature[] } {
  const angleHistory: number[] = [];
  let lastValid = -Infinity;
  const frames = poses.frames.map((frame): Feature => {
    const selected = points(frame, profile.bilateralParts);
    const confidence = mean(selected.map(point => point.confidence));
    if (!selected.every(point => inBounds(point, poses))) return emptyFeature(frame, confidence);
    const byName = (name: KeypointName) => frame.keypoints.find(item => item.name === name)!;
    const nose = byName('nose');
    const ls = byName('left_shoulder'); const rs = byName('right_shoulder');
    const le = byName('left_elbow'); const re = byName('right_elbow');
    const lw = byName('left_wrist'); const rw = byName('right_wrist');
    const lh = byName('left_hip'); const rh = byName('right_hip');
    const leftElbow = jointAngle(ls, le, lw);
    const rightElbow = jointAngle(rs, re, rw);
    const midShoulder = midpoint(ls, rs, 'left_shoulder');
    const midWrist = midpoint(lw, rw, 'left_wrist');
    const midHip = midpoint(lh, rh, 'left_hip');
    const torsoSpan = Math.hypot(midHip.x - midShoulder.x, midHip.y - midShoulder.y);
    if (leftElbow === null || rightElbow === null || torsoSpan < EPSILON || midWrist.y >= midShoulder.y) {
      return emptyFeature(frame, confidence);
    }
    const rawAngle = (leftElbow + rightElbow) / 2;
    if (frame.timestampMs - lastValid > MAX_GAP_MS) angleHistory.length = 0;
    lastValid = frame.timestampMs;
    const smoothed = medianPush(angleHistory, rawAngle);
    const torsoInclination = Math.atan2(Math.abs(midShoulder.x - midHip.x), Math.abs(midShoulder.y - midHip.y)) * 180 / Math.PI;
    const headAboveWrist = (midWrist.y - nose.y) / torsoSpan;
    const sway = (midHip.x - midWrist.x) / torsoSpan;
    return {
      frameIndex: frame.frameIndex, timestampMs: frame.timestampMs, confidence,
      angle: smoothed, torsoInclination, bodyAlignment: 180 - torsoInclination,
      signal: headAboveWrist, slope: Math.abs(sway), bodyLength: torsoSpan,
      kneeAngle: null, upright: midShoulder.y < midHip.y, hipSagRatio: null, sway,
    };
  });
  return { side: 'left', features: frames };
}

function extractSpread(poses: PoseSequence, profile: SpreadCycleMotionConfig): { side: Side; features: Feature[] } {
  const spreadHistory: number[] = [];
  let lastValid = -Infinity;
  const frames = poses.frames.map((frame): Feature => {
    const selected = points(frame, profile.bilateralParts);
    const confidence = mean(selected.map(point => point.confidence));
    if (!selected.every(point => inBounds(point, poses))) return emptyFeature(frame, confidence);
    const byName = (name: KeypointName) => frame.keypoints.find(item => item.name === name)!;
    const ls = byName('left_shoulder'); const rs = byName('right_shoulder');
    const lw = byName('left_wrist'); const rw = byName('right_wrist');
    const lh = byName('left_hip'); const rh = byName('right_hip');
    const la = byName('left_ankle'); const ra = byName('right_ankle');
    const midShoulder = midpoint(ls, rs, 'left_shoulder');
    const midHip = midpoint(lh, rh, 'left_hip');
    const torsoSpan = Math.hypot(midHip.x - midShoulder.x, midHip.y - midShoulder.y);
    if (torsoSpan < EPSILON || midShoulder.y >= midHip.y) return emptyFeature(frame, confidence);
    const ankleSpread = Math.abs(la.x - ra.x) / torsoSpan;
    const leftLift = (ls.y - lw.y) / torsoSpan;
    const rightLift = (rs.y - rw.y) / torsoSpan;
    const wristLift = (leftLift + rightLift) / 2;
    const rawSpread = clamp((ankleSpread - 0.15) / 0.85) * 50 + clamp((wristLift + 0.5) / 1.3) * 50;
    if (frame.timestampMs - lastValid > MAX_GAP_MS) spreadHistory.length = 0;
    lastValid = frame.timestampMs;
    const smoothed = medianPush(spreadHistory, rawSpread);
    const torsoInclination = Math.atan2(Math.abs(midShoulder.x - midHip.x), Math.abs(midShoulder.y - midHip.y)) * 180 / Math.PI;
    const symmetry = clamp(1 - Math.abs(leftLift - rightLift) / 0.8);
    return {
      frameIndex: frame.frameIndex, timestampMs: frame.timestampMs, confidence,
      angle: smoothed, torsoInclination, bodyAlignment: 180 - torsoInclination,
      signal: smoothed / 100, slope: null, bodyLength: torsoSpan,
      kneeAngle: null, upright: true, hipSagRatio: null, symmetry,
    };
  });
  return { side: 'left', features: frames };
}

function extractAlternating(poses: PoseSequence, profile: AlternatingMotionConfig): { side: Side; features: Feature[] } {
  const leftHistory: number[] = [];
  const rightHistory: number[] = [];
  let lastValid = -Infinity;
  const frames = poses.frames.map((frame): Feature => {
    const selected = points(frame, profile.bilateralParts);
    const confidence = mean(selected.map(point => point.confidence));
    if (!selected.every(point => inBounds(point, poses))) return emptyFeature(frame, confidence);
    const byName = (name: KeypointName) => frame.keypoints.find(item => item.name === name)!;
    const ls = byName('left_shoulder'); const rs = byName('right_shoulder');
    const lh = byName('left_hip'); const rh = byName('right_hip');
    const lk = byName('left_knee'); const rk = byName('right_knee');
    const midShoulder = midpoint(ls, rs, 'left_shoulder');
    const midHip = midpoint(lh, rh, 'left_hip');
    const torsoSpan = Math.hypot(midHip.x - midShoulder.x, midHip.y - midShoulder.y);
    if (torsoSpan < EPSILON) return emptyFeature(frame, confidence);
    const torsoInclination = Math.atan2(Math.abs(midShoulder.x - midHip.x), Math.abs(midShoulder.y - midHip.y)) * 180 / Math.PI;

    let rawLeft: number | null = null;
    let rawRight: number | null = null;
    let slope: number | null = null;
    if (profile.primitive === 'alternating-lift') {
      if (midShoulder.y >= midHip.y) return emptyFeature(frame, confidence);
      // 0 = knee one torso-length below hip, 1 = knee at hip height.
      rawLeft = 1 + (lh.y - lk.y) / torsoSpan;
      rawRight = 1 + (rh.y - rk.y) / torsoSpan;
    } else if (profile.primitive === 'alternating-flex') {
      const la = byName('left_ankle'); const ra = byName('right_ankle');
      const leftKnee = jointAngle(lh, lk, la);
      const rightKnee = jointAngle(rh, rk, ra);
      if (leftKnee === null || rightKnee === null) return emptyFeature(frame, confidence);
      rawLeft = 180 - leftKnee;
      rawRight = 180 - rightKnee;
    } else {
      const la = byName('left_ankle'); const ra = byName('right_ankle');
      const midAnkle = midpoint(la, ra, 'left_ankle');
      const bodySpan = Math.hypot(midAnkle.x - midShoulder.x, midAnkle.y - midShoulder.y);
      if (bodySpan < EPSILON) return emptyFeature(frame, confidence);
      slope = Math.abs(midAnkle.y - midShoulder.y) / bodySpan;
      const leftHip = jointAngle(ls, lh, lk);
      const rightHip = jointAngle(rs, rh, rk);
      if (leftHip === null || rightHip === null) return emptyFeature(frame, confidence);
      rawLeft = 180 - leftHip;
      rawRight = 180 - rightHip;
    }
    if (frame.timestampMs - lastValid > MAX_GAP_MS) {
      leftHistory.length = 0;
      rightHistory.length = 0;
    }
    lastValid = frame.timestampMs;
    const smoothL = medianPush(leftHistory, rawLeft);
    const smoothR = medianPush(rightHistory, rawRight);
    const dominant = Math.max(smoothL, smoothR);
    return {
      frameIndex: frame.frameIndex, timestampMs: frame.timestampMs, confidence,
      angle: dominant, torsoInclination, bodyAlignment: 180 - torsoInclination,
      signal: dominant, slope, bodyLength: torsoSpan, kneeAngle: null, upright: midShoulder.y < midHip.y,
      hipSagRatio: null, leftSignal: smoothL, rightSignal: smoothR,
    };
  });
  return { side: 'left', features: frames };
}

function extractArmOscillation(poses: PoseSequence, profile: ArmOscillationMotionConfig): { side: Side; features: Feature[] } {
  const signalHistory: number[] = [];
  let lastValid = -Infinity;
  const frames = poses.frames.map((frame): Feature => {
    const selected = points(frame, profile.bilateralParts);
    const confidence = mean(selected.map(point => point.confidence));
    if (!selected.every(point => inBounds(point, poses))) return emptyFeature(frame, confidence);
    const byName = (name: KeypointName) => frame.keypoints.find(item => item.name === name)!;
    const ls = byName('left_shoulder'); const rs = byName('right_shoulder');
    const lw = byName('left_wrist'); const rw = byName('right_wrist');
    const lh = byName('left_hip'); const rh = byName('right_hip');
    const midShoulder = midpoint(ls, rs, 'left_shoulder');
    const midHip = midpoint(lh, rh, 'left_hip');
    const torsoSpan = Math.hypot(midHip.x - midShoulder.x, midHip.y - midShoulder.y);
    if (torsoSpan < EPSILON || midShoulder.y >= midHip.y) return emptyFeature(frame, confidence);
    const leftRel = (ls.y - lw.y) / torsoSpan;
    const rightRel = (rs.y - rw.y) / torsoSpan;
    const avgRel = (leftRel + rightRel) / 2;
    if (frame.timestampMs - lastValid > MAX_GAP_MS) signalHistory.length = 0;
    lastValid = frame.timestampMs;
    const smoothed = medianPush(signalHistory, avgRel);
    const torsoInclination = Math.atan2(Math.abs(midShoulder.x - midHip.x), Math.abs(midShoulder.y - midHip.y)) * 180 / Math.PI;
    const symmetry = clamp(1 - Math.abs(leftRel - rightRel) / 0.6);
    return {
      frameIndex: frame.frameIndex, timestampMs: frame.timestampMs, confidence,
      angle: smoothed * 90 + 90, torsoInclination, bodyAlignment: 180 - torsoInclination,
      signal: smoothed, slope: null, bodyLength: torsoSpan, kneeAngle: null, upright: true, hipSagRatio: null, symmetry,
    };
  });
  return { side: 'left', features: frames };
}

function quantileRange(values: readonly number[], lowFraction: number, highFraction: number): number {
  if (values.length < 6) return Infinity;
  return percentile(values, highFraction) - percentile(values, lowFraction);
}

interface ForeshorteningContext {
  readonly enabled: boolean;
  readonly refSpan: number;
}

/**
 * Detects whether a squat or push-up clip was filmed from a front or steep
 * oblique camera angle where limb flexion occurs primarily along the camera ray
 * (Z-axis) rather than in the 2D X-Y plane.
 *
 * Foreshortening compensation activates only when:
 * 1. The planar 2D joint angle never drops below 130° (true side-view clips and
 *    synthetic planar fixtures bend well below 130° and stay purely planar);
 * 2. The ground anchor (ankle for squat, wrist for push-up) stays planted; and
 * 3. Both shoulder and hip exhibit real vertical travel in image coordinates.
 */
function detectForeshortening(
  poses: PoseSequence,
  side: Side,
  names: readonly KeypointName[],
  exercise: SupportedExercise,
): ForeshorteningContext {
  if (exercise !== 'squat' && exercise !== 'push-up') return { enabled: false, refSpan: 0 };
  const planarAngles: number[] = [];
  const spans: number[] = [];
  const anchors: number[] = [];
  const shoulderYs: number[] = [];
  const hipYs: number[] = [];

  for (const frame of poses.frames) {
    const selected = points(frame, names);
    if (!selected.every(point => inBounds(point, poses))) continue;
    const point = (name: string) => frame.keypoints.find(item => item.name === `${side}_${name}`)!;
    const shoulder = point('shoulder');
    const hip = point('hip');
    const ankle = point('ankle');
    const planar = exercise === 'squat'
      ? jointAngle(hip, point('knee'), ankle)
      : jointAngle(shoulder, point('elbow'), point('wrist'));
    if (planar !== null) planarAngles.push(planar);
    if (exercise === 'squat') {
      const knee = point('knee');
      if (shoulder.y < hip.y && hip.y < knee.y && knee.y < ankle.y) {
        spans.push(ankle.y - hip.y);
        anchors.push(ankle.y);
        shoulderYs.push(shoulder.y);
        hipYs.push(hip.y);
      }
    } else {
      const wrist = point('wrist');
      const bodyLen = Math.hypot(ankle.x - shoulder.x, ankle.y - shoulder.y);
      if (bodyLen > 1 && Math.abs(ankle.y - shoulder.y) / bodyLen <= 0.65 && wrist.y > shoulder.y) {
        spans.push(Math.hypot(wrist.x - shoulder.x, wrist.y - shoulder.y));
        anchors.push(wrist.y);
        shoulderYs.push(shoulder.y);
        hipYs.push(hip.y);
      }
    }
  }
  const minPlanar = planarAngles.length ? Math.min(...planarAngles) : 0;
  const refSpan = spans.length >= 6 ? percentile(spans, 0.9) : 0;
  const anchorSpread = quantileRange(anchors, 0.15, 0.85);
  const shoulderTravel = quantileRange(shoulderYs, 0.05, 0.95);
  const hipTravel = quantileRange(hipYs, 0.05, 0.95);
  const enabled = minPlanar >= 130
    && refSpan > 20
    && anchorSpread / refSpan <= 0.45
    && shoulderTravel / refSpan >= 0.08
    && hipTravel / refSpan >= 0.08;
  return { enabled, refSpan };
}

function extract(poses: PoseSequence, profile: Profile): { side: Side; features: Feature[]; foreshortened: boolean } {
  if ('bilateralParts' in profile) {
    switch (profile.primitive) {
      case 'balance-hold': return { ...extractBalance(poses, profile), foreshortened: false };
      case 'pull-cycle': return { ...extractPull(poses, profile), foreshortened: false };
      case 'spread-cycle': return { ...extractSpread(poses, profile), foreshortened: false };
      case 'arm-oscillation': return { ...extractArmOscillation(poses, profile), foreshortened: false };
      case 'alternating-lift':
      case 'alternating-flex':
      case 'alternating-hip-flex':
        return { ...extractAlternating(poses, profile), foreshortened: false };
    }
  }
  const reliability = (side: Side) => mean(poses.frames.map(frame =>
    Math.min(...points(frame, namesFor(side, profile.parts)).map(point => point.confidence))));
  // Fix the side for the whole session so left/right switching cannot manufacture a cycle.
  const side = reliability('left') >= reliability('right') ? 'left' : 'right';
  const names = namesFor(side, profile.parts);
  const foreshorteningMode = profile.primitive === 'joint-cycle' ? profile.foreshortening : undefined;
  const foreshortening = foreshorteningMode
    ? detectForeshortening(poses, side, names, foreshorteningMode)
    : { enabled: false, refSpan: 0 };
  const angleHistory: number[] = [];
  const signalHistory: number[] = [];
  let lastValid = -Infinity;
  const hasAnkle = profile.parts.includes('ankle');
  const hasKnee = profile.parts.includes('knee');

  const frames = poses.frames.map((frame): Feature => {
    const selected = points(frame, names);
    const confidence = mean(selected.map(point => point.confidence));
    const base = { frameIndex: frame.frameIndex, timestampMs: frame.timestampMs, confidence };
    if (!selected.every(point => inBounds(point, poses))) {
      return emptyFeature(frame, confidence);
    }
    const point = (name: string) => frame.keypoints.find(item => item.name === `${side}_${name}`)!;
    const shoulder = point('shoulder'); const hip = point('hip');
    const distal = hasAnkle ? point('ankle') : point('knee');
    const bodyAlignment = jointAngle(shoulder, hip, distal);
    const kneeAngle = hasAnkle && hasKnee ? jointAngle(hip, point('knee'), point('ankle')) : null;
    const torsoInclination = Math.atan2(Math.abs(shoulder.x - hip.x), Math.abs(shoulder.y - hip.y)) * 180 / Math.PI;
    const span = Math.hypot(distal.x - shoulder.x, distal.y - shoulder.y);

    if (profile.primitive === 'reach-hold') {
      const ankle = point('ankle');
      const knee = point('knee');
      const wrist = point('wrist');
      const hipAngle = jointAngle(shoulder, hip, knee);
      const legDx = ankle.x - hip.x;
      const legDy = ankle.y - hip.y;
      const legLength = Math.hypot(legDx, legDy);
      if (hipAngle === null || kneeAngle === null || bodyAlignment === null || legLength < EPSILON) {
        return emptyFeature(frame, confidence);
      }
      if (frame.timestampMs - lastValid > MAX_GAP_MS) {
        angleHistory.length = 0;
        signalHistory.length = 0;
      }
      lastValid = frame.timestampMs;
      const smoothedAngle = medianPush(angleHistory, hipAngle);
      const rawReachRatio = ((wrist.x - hip.x) * legDx + (wrist.y - hip.y) * legDy) / (legLength * legLength);
      const smoothedReach = medianPush(signalHistory, rawReachRatio);
      return {
        ...base,
        angle: smoothedAngle,
        torsoInclination,
        bodyAlignment,
        signal: smoothedReach,
        slope: Math.abs(legDy) / legLength,
        bodyLength: legLength,
        kneeAngle,
        upright: false,
        hipSagRatio: null,
      };
    }

    let raw = profile.primitive === 'joint-cycle' || profile.primitive === 'torso-lift-cycle'
      ? measureAngle(profile.measure, point)
      : profile.primitive === 'angle-hold'
        ? measureAngle(profile.measure, point)
        : bodyAlignment;
    if (raw === null || bodyAlignment === null || span < EPSILON) {
      return emptyFeature(frame, confidence);
    }
    if (foreshortening.enabled) {
      if (foreshorteningMode === 'squat') {
        const knee = point('knee');
        const ankle = point('ankle');
        if (shoulder.y < hip.y && hip.y < knee.y && knee.y < ankle.y) {
          const compression = Math.max(0, 1 - (ankle.y - hip.y) / foreshortening.refSpan - 0.03);
          raw = Math.min(raw, Math.max(45, 180 - compression * 240));
        }
      } else if (foreshorteningMode === 'push-up') {
        const wrist = point('wrist');
        if (wrist.y > shoulder.y) {
          const armSpan = Math.hypot(wrist.x - shoulder.x, wrist.y - shoulder.y);
          const compression = Math.max(0, 1 - armSpan / foreshortening.refSpan - 0.03);
          raw = Math.min(raw, Math.max(60, 180 - compression * 300));
        }
      }
    }
    if (frame.timestampMs - lastValid > MAX_GAP_MS) angleHistory.length = 0;
    lastValid = frame.timestampMs;
    const smoothed = medianPush(angleHistory, raw);
    let hipSagRatio: number | null = null;
    if (profile.primitive === 'alignment-hold'
      || (profile.primitive === 'joint-cycle' && (profile.stability === 'alignment' || profile.stability === 'kneeAlignment'))) {
      const dx = distal.x - shoulder.x;
      if (Math.abs(dx) > EPSILON) {
        const t = Math.max(0, Math.min(1, (hip.x - shoulder.x) / dx));
        const lineY = shoulder.y + t * (distal.y - shoulder.y);
        hipSagRatio = (hip.y - lineY) / span;
      }
    }
    return {
      ...base,
      angle: smoothed,
      torsoInclination,
      bodyAlignment,
      bodyLength: span,
      slope: Math.abs(distal.y - shoulder.y) / span,
      signal: profile.primitive === 'vertical-oscillation' ? hip.y : null,
      kneeAngle,
      upright: shoulder.y < hip.y,
      hipSagRatio,
    };
  });
  if (profile.primitive === 'vertical-oscillation') normalizeSignal(frames);
  return { side, features: frames, foreshortened: foreshortening.enabled };
}

/** Convert hip pixel height into body lengths, so a jump amplitude is scale-invariant. */
function normalizeSignal(frames: Feature[]): void {
  const usable = frames.filter(frame => frame.signal !== null && frame.bodyLength !== null);
  if (!usable.length) return;
  const heights = usable.map(frame => frame.signal!).sort((a, b) => a - b);
  const center = heights[Math.floor(heights.length / 2)]!;
  const lengths = usable.map(frame => frame.bodyLength!).sort((a, b) => a - b);
  const scale = lengths[Math.floor(lengths.length / 2)]!;
  if (scale < EPSILON) return;
  for (const frame of frames) {
    if (frame.signal !== null) frame.signal = (frame.signal - center) / scale;
  }
}

function detectCycle(
  features: readonly Feature[],
  profile: JointCycleMotionConfig,
  preservePeak = false,
): { repetitions: MotionRepetition[]; discarded: number; interruptions: number } {
  const isExtended = (value: number) => profile.extendedAt === 'high'
    ? value >= profile.threshold - EPSILON
    : value <= profile.threshold + EPSILON;
  const hasEntered = (value: number) => profile.extendedAt === 'high'
    ? value <= profile.threshold - profile.enterDelta + EPSILON
    : value >= profile.threshold + profile.enterDelta - EPSILON;

  let ready: Feature | undefined;
  let peak: Feature | undefined;
  let pending: Feature[] = [];
  let active: Feature[] | undefined;
  let lastValid = -Infinity;
  let discarded = 0;
  let interruptions = 0;
  const repetitions: MotionRepetition[] = [];

  for (const frame of features) {
    if (frame.angle === null) continue;
    if (frame.timestampMs - lastValid > MAX_GAP_MS) {
      if (active) interruptions++;
      ready = undefined; peak = undefined; pending = []; active = undefined;
    }
    lastValid = frame.timestampMs;
    if (!active) {
      if (isExtended(frame.angle)) {
        if (!preservePeak) {
          ready = frame;
        } else if (profile.extendedAt === 'high') {
          if (!peak || frame.angle >= peak.angle! - 0.5) peak = frame;
          if (!ready || frame.angle >= peak.angle! - 4) {
            ready = { ...frame, angle: peak.angle };
            pending = [ready];
          } else {
            pending.push(frame);
          }
        } else {
          if (!peak || frame.angle <= peak.angle! + 0.5) peak = frame;
          if (!ready || frame.angle <= peak.angle! + 4) {
            ready = { ...frame, angle: peak.angle };
            pending = [ready];
          } else {
            pending.push(frame);
          }
        }
      } else if (ready && hasEntered(frame.angle)) {
        active = preservePeak ? [...pending, frame] : [ready, frame];
        ready = undefined; peak = undefined; pending = [];
      } else if (preservePeak && ready) {
        pending.push(frame);
      }
      continue;
    }
    active.push(frame);
    const start = active[0]!;
    if (frame.timestampMs - start.timestampMs > MAX_CYCLE_MS) {
      discarded++; active = undefined; ready = undefined; peak = undefined; pending = [];
      continue;
    }
    if (!isExtended(frame.angle)) continue;
    // Deepest point of the flexion: lowest joint angle when extended at high, highest lift when extended low.
    const extreme = active.reduce((best, item) => profile.extendedAt === 'high'
      ? (item.angle! < best.angle! ? item : best)
      : (item.angle! > best.angle! ? item : best));
    const angles = active.map(item => item.angle!);
    const maxAngle = Math.max(...angles);
    const minAngle = Math.min(...angles);
    const durationMs = frame.timestampMs - start.timestampMs;
    // Temporal completeness establishes a cycle; depth remains an explainable quality metric.
    if (maxAngle - minAngle >= profile.minRange - EPSILON && durationMs >= 500 && active.length >= 4
      && extreme.timestampMs > start.timestampMs && extreme.timestampMs < frame.timestampMs) {
      const stability = profile.stability === 'torso'
        ? clamp(1 - deviation(active.map(item => item.torsoInclination ?? 0)) / 45)
        : profile.stability === 'alignment' || profile.stability === 'kneeAlignment'
          ? mean(active.map(item => clamp(1 - Math.abs(180 - (item.bodyAlignment ?? 180)) / 90)))
          : profile.stability === 'kneeExtension'
            ? mean(active.map(item => clamp(1 - Math.abs(180 - (item.kneeAngle ?? 180)) / 60)))
            : clamp(1 - deviation(angles) / 25);
      repetitions.push(Object.freeze({
        startMs: start.timestampMs, bottomMs: extreme.timestampMs, endMs: frame.timestampMs,
        minAngle, maxAngle, durationMs, rangeOfMotion: clamp((maxAngle - minAngle) / profile.rangeScale),
        stability, confidence: mean(active.map(item => item.confidence)),
      }));
    } else { discarded++; }
    active = undefined; ready = frame; peak = frame; pending = [frame];
  }
  if (active) discarded++;
  return { repetitions, discarded, interruptions };
}

function detectPlankHolds(features: readonly Feature[], profile: AlignmentHoldMotionConfig): { repetitions: MotionRepetition[]; holds: MotionHold[]; discarded: number; interruptions: number } {
  const acceptable = (frame: Feature) => frame.angle !== null
    && Math.abs(180 - frame.angle) <= profile.toleranceDeg
    && (frame.slope ?? 1) <= profile.maxSlope;
  const repetitions: MotionRepetition[] = [];
  const holds: MotionHold[] = [];
  let run: Feature[] = [];
  let discarded = 0;
  let interruptions = 0;

  const flush = () => {
    if (!run.length) return;
    const start = run[0]!; const end = run[run.length - 1]!;
    const durationMs = end.timestampMs - start.timestampMs;
    if (durationMs < profile.minHoldMs || run.length < 4) { discarded++; run = []; return; }
    const alignment = mean(run.map(frame => clamp(1 - Math.abs(180 - frame.angle!) / profile.toleranceDeg)));
    const stability = clamp(1 - deviation(run.map(frame => frame.angle!)) / (profile.toleranceDeg * 2));
    const confidence = mean(run.map(frame => frame.confidence));
    holds.push(Object.freeze({
      startMs: start.timestampMs, endMs: end.timestampMs, durationMs,
      alignment, stability, confidence,
    }));
    repetitions.push(Object.freeze({
      startMs: start.timestampMs, bottomMs: end.timestampMs, endMs: end.timestampMs,
      durationMs, rangeOfMotion: alignment, stability, confidence, alignment,
    }));
    run = [];
  };

  for (const frame of features) {
    if (frame.angle === null) continue;
    if (run.length && frame.timestampMs - run[run.length - 1]!.timestampMs > MAX_GAP_MS) {
      interruptions++;
      flush();
    }
    if (acceptable(frame)) run.push(frame);
    else flush();
  }
  flush();
  return { repetitions, holds, discarded, interruptions };
}

function detectBalanceHolds(features: readonly Feature[], profile: BalanceHoldMotionConfig): { repetitions: MotionRepetition[]; holds: MotionHold[]; discarded: number; interruptions: number } {
  const acceptable = (frame: Feature) => frame.angle !== null
    && frame.upright
    && frame.torsoInclination !== null
    && frame.torsoInclination <= profile.maxTorsoTiltDeg
    && frame.signal !== null
    && frame.signal >= profile.minAnkleElevation;
  const repetitions: MotionRepetition[] = [];
  const holds: MotionHold[] = [];
  let run: Feature[] = [];
  let discarded = 0;
  let interruptions = 0;

  const flush = () => {
    if (!run.length) return;
    const start = run[0]!; const end = run[run.length - 1]!;
    const durationMs = end.timestampMs - start.timestampMs;
    if (durationMs < profile.minHoldMs || run.length < 4) { discarded++; run = []; return; }
    const uprightScore = mean(run.map(frame => clamp(1 - (frame.torsoInclination ?? profile.maxTorsoTiltDeg) / profile.maxTorsoTiltDeg)));
    const elevationScore = mean(run.map(frame => clamp((frame.signal ?? 0) / 0.12)));
    const alignment = clamp(0.65 * uprightScore + 0.35 * elevationScore);
    const torsoSway = deviation(run.map(frame => frame.torsoInclination ?? 0));
    const alignmentSway = deviation(run.map(frame => frame.angle ?? 180));
    const stability = clamp(1 - (torsoSway / 15 + alignmentSway / 25) / 2);
    const confidence = mean(run.map(frame => frame.confidence));
    holds.push(Object.freeze({
      startMs: start.timestampMs, endMs: end.timestampMs, durationMs,
      alignment, stability, confidence,
    }));
    repetitions.push(Object.freeze({
      startMs: start.timestampMs, bottomMs: end.timestampMs, endMs: end.timestampMs,
      durationMs, rangeOfMotion: alignment, stability, confidence, alignment,
    }));
    run = [];
  };

  for (const frame of features) {
    if (frame.angle === null) continue;
    if (run.length && frame.timestampMs - run[run.length - 1]!.timestampMs > MAX_GAP_MS) {
      interruptions++;
      flush();
    }
    if (acceptable(frame)) run.push(frame);
    else flush();
  }
  flush();
  return { repetitions, holds, discarded, interruptions };
}

function detectReachHolds(features: readonly Feature[], profile: ReachHoldMotionConfig): { repetitions: MotionRepetition[]; holds: MotionHold[]; discarded: number; interruptions: number } {
  const acceptable = (frame: Feature) => frame.angle !== null
    && frame.kneeAngle !== null
    && frame.signal !== null
    && (frame.slope ?? 1) <= profile.maxLegSlope
    && frame.kneeAngle >= profile.minKneeAngleDeg - EPSILON
    && frame.angle <= profile.maxHipAngleDeg + EPSILON
    && frame.signal >= profile.minReachRatio - EPSILON;
  const repetitions: MotionRepetition[] = [];
  const holds: MotionHold[] = [];
  let run: Feature[] = [];
  let discarded = 0;
  let interruptions = 0;

  const flush = () => {
    if (!run.length) return;
    const start = run[0]!; const end = run[run.length - 1]!;
    const durationMs = end.timestampMs - start.timestampMs;
    if (durationMs < profile.minHoldMs || run.length < 4) { discarded++; run = []; return; }
    const deepest = run.reduce((best, item) => item.angle! < best.angle! ? item : best);
    const hipAngles = run.map(frame => frame.angle!);
    const minAngle = Math.min(...hipAngles);
    const maxAngle = Math.max(...hipAngles);
    const peakReach = Math.max(...run.map(frame => frame.signal!));
    const alignment = mean(run.map(frame => clamp((frame.kneeAngle! - profile.minKneeAngleDeg) / (180 - profile.minKneeAngleDeg))));
    const flexionScore = clamp((95 - minAngle) / 55);
    const reachScore = clamp((peakReach - 0.5) / 0.6);
    const rangeOfMotion = clamp(0.5 * flexionScore + 0.5 * reachScore);
    const stability = clamp(1 - deviation(hipAngles) / 15);
    const confidence = mean(run.map(frame => frame.confidence));
    holds.push(Object.freeze({
      startMs: start.timestampMs, endMs: end.timestampMs, durationMs,
      alignment, stability, confidence,
    }));
    repetitions.push(Object.freeze({
      startMs: start.timestampMs, bottomMs: deepest.timestampMs, endMs: end.timestampMs,
      minAngle, maxAngle, amplitude: peakReach, alignment,
      durationMs, rangeOfMotion, stability, confidence,
    }));
    run = [];
  };

  for (const frame of features) {
    if (frame.angle === null) continue;
    if (run.length && frame.timestampMs - run[run.length - 1]!.timestampMs > MAX_GAP_MS) {
      interruptions++;
      flush();
    }
    if (acceptable(frame)) run.push(frame);
    else flush();
  }
  flush();
  return { repetitions, holds, discarded, interruptions };
}

function detectOscillation(features: readonly Feature[], profile: VerticalOscillationMotionConfig): { repetitions: MotionRepetition[]; discarded: number; interruptions: number } {
  const samples = features.filter(frame => frame.signal !== null && frame.signal !== undefined);
  if (samples.length < 8) return { repetitions: [], discarded: 0, interruptions: 0 };
  const values = samples.map(frame => frame.signal!);
  const smooth = values.map((_, index) => {
    const window = values.slice(Math.max(0, index - 2), Math.min(values.length, index + 3)).sort((a, b) => a - b);
    return window[Math.floor(window.length / 2)]!;
  });

  // Feet contact the ground at local maxima of hip height; one jump sits between two contacts.
  const maxima: number[] = [];
  for (let index = 1; index < smooth.length - 1; index++) {
    if (smooth[index]! >= smooth[index - 1]! && smooth[index]! > smooth[index + 1]!) maxima.push(index);
  }
  const kept: number[] = [];
  for (const index of maxima) {
    const last = kept[kept.length - 1];
    if (last !== undefined && samples[index]!.timestampMs - samples[last]!.timestampMs < profile.minIntervalMs) {
      if (smooth[index]! > smooth[last]!) kept[kept.length - 1] = index;
    } else kept.push(index);
  }

  const collected: { repetition: MotionRepetition; durationMs: number }[] = [];
  let discarded = 0;
  for (let index = 0; index + 1 < kept.length; index++) {
    const a = kept[index]!; const b = kept[index + 1]!;
    let apex = a;
    for (let cursor = a; cursor <= b; cursor++) if (smooth[cursor]! < smooth[apex]!) apex = cursor;
    const amplitude = Math.min(smooth[a]! - smooth[apex]!, smooth[b]! - smooth[apex]!);
    if (amplitude < profile.minAmplitude) { discarded++; continue; }
    const active = samples.slice(a, b + 1);
    collected.push({
      durationMs: samples[b]!.timestampMs - samples[a]!.timestampMs,
      repetition: {
        startMs: samples[a]!.timestampMs, bottomMs: samples[apex]!.timestampMs,
        endMs: samples[b]!.timestampMs, durationMs: samples[b]!.timestampMs - samples[a]!.timestampMs,
        amplitude, rangeOfMotion: clamp(amplitude / 0.15), stability: 1,
        confidence: mean(active.map(frame => frame.confidence)),
      },
    });
  }
  // Jump-rope stability is rhythm regularity, not joint steadiness.
  const durations = collected.map(item => item.durationMs);
  const rhythm = durations.length > 1
    ? clamp(1 - deviation(durations) / Math.max(mean(durations), EPSILON) / 0.35)
    : 1;
  const repetitions = collected.map(item => Object.freeze({ ...item.repetition, stability: rhythm }));
  return { repetitions, discarded, interruptions: 0 };
}

function detectPullCycle(features: readonly Feature[], profile: PullCycleMotionConfig): { repetitions: MotionRepetition[]; discarded: number; interruptions: number } {
  const isExtended = (value: number) => value >= profile.extendedAngleDeg - EPSILON;
  const hasEntered = (value: number) => value <= profile.extendedAngleDeg - profile.enterDelta + EPSILON;
  let ready: Feature | undefined;
  let active: Feature[] | undefined;
  let lastValid = -Infinity;
  let discarded = 0;
  let interruptions = 0;
  const repetitions: MotionRepetition[] = [];

  for (const frame of features) {
    if (frame.angle === null) continue;
    if (frame.timestampMs - lastValid > MAX_GAP_MS) {
      if (active) interruptions++;
      ready = undefined; active = undefined;
    }
    lastValid = frame.timestampMs;
    if (!active) {
      if (isExtended(frame.angle)) ready = frame;
      else if (ready && hasEntered(frame.angle)) { active = [ready, frame]; ready = undefined; }
      continue;
    }
    active.push(frame);
    const start = active[0]!;
    if (frame.timestampMs - start.timestampMs > MAX_CYCLE_MS) {
      discarded++; active = undefined; ready = undefined; continue;
    }
    if (!isExtended(frame.angle)) continue;
    const extreme = active.reduce((best, item) => item.angle! < best.angle! ? item : best);
    const angles = active.map(item => item.angle!);
    const maxAngle = Math.max(...angles);
    const minAngle = Math.min(...angles);
    const durationMs = frame.timestampMs - start.timestampMs;
    const peakHead = Math.max(...active.map(item => item.signal ?? -Infinity));
    const reachedTop = minAngle <= profile.maxPeakElbowDeg || peakHead >= -profile.headMarginRatio;
    if (reachedTop && maxAngle - minAngle >= profile.minRange - EPSILON && durationMs >= 500 && active.length >= 4
      && extreme.timestampMs > start.timestampMs && extreme.timestampMs < frame.timestampMs) {
      const swayStd = deviation(active.map(item => item.sway ?? 0));
      const stability = clamp(1 - swayStd / 0.35);
      repetitions.push(Object.freeze({
        startMs: start.timestampMs, bottomMs: extreme.timestampMs, endMs: frame.timestampMs,
        minAngle, maxAngle, durationMs, rangeOfMotion: clamp((maxAngle - minAngle) / profile.rangeScale),
        stability, confidence: mean(active.map(item => item.confidence)),
      }));
    } else { discarded++; }
    active = undefined; ready = frame;
  }
  if (active) discarded++;
  return { repetitions, discarded, interruptions };
}

function detectAngleHolds(features: readonly Feature[], profile: AngleHoldMotionConfig): { repetitions: MotionRepetition[]; holds: MotionHold[]; discarded: number; interruptions: number } {
  const acceptable = (frame: Feature) => frame.angle !== null
    && frame.angle >= profile.minAngleDeg - EPSILON
    && frame.angle <= profile.maxAngleDeg + EPSILON
    && frame.torsoInclination !== null
    && frame.torsoInclination <= profile.maxTorsoTiltDeg + EPSILON;
  const repetitions: MotionRepetition[] = [];
  const holds: MotionHold[] = [];
  let run: Feature[] = [];
  let discarded = 0;
  let interruptions = 0;

  const flush = () => {
    if (!run.length) return;
    const start = run[0]!; const end = run[run.length - 1]!;
    const durationMs = end.timestampMs - start.timestampMs;
    if (durationMs < profile.minHoldMs || run.length < 4) { discarded++; run = []; return; }
    const halfBand = Math.max(profile.maxAngleDeg - profile.idealAngleDeg, profile.idealAngleDeg - profile.minAngleDeg, 1);
    const angleScore = mean(run.map(frame => clamp(1 - Math.abs(frame.angle! - profile.idealAngleDeg) / halfBand)));
    const uprightScore = mean(run.map(frame => clamp(1 - (frame.torsoInclination ?? profile.maxTorsoTiltDeg) / profile.maxTorsoTiltDeg)));
    const alignment = clamp(0.7 * angleScore + 0.3 * uprightScore);
    const angleSway = deviation(run.map(frame => frame.angle!));
    const torsoSway = deviation(run.map(frame => frame.torsoInclination ?? 0));
    const stability = clamp(1 - (angleSway / 20 + torsoSway / 15) / 2);
    const confidence = mean(run.map(frame => frame.confidence));
    holds.push(Object.freeze({ startMs: start.timestampMs, endMs: end.timestampMs, durationMs, alignment, stability, confidence }));
    repetitions.push(Object.freeze({
      startMs: start.timestampMs, bottomMs: end.timestampMs, endMs: end.timestampMs,
      durationMs, rangeOfMotion: alignment, stability, confidence, alignment,
    }));
    run = [];
  };

  for (const frame of features) {
    if (frame.angle === null) continue;
    if (run.length && frame.timestampMs - run[run.length - 1]!.timestampMs > MAX_GAP_MS) {
      interruptions++;
      flush();
    }
    if (acceptable(frame)) run.push(frame);
    else flush();
  }
  flush();
  return { repetitions, holds, discarded, interruptions };
}

function detectSpreadCycle(features: readonly Feature[], profile: SpreadCycleMotionConfig): { repetitions: MotionRepetition[]; discarded: number; interruptions: number } {
  const isClosed = (value: number) => value <= profile.closedThreshold + EPSILON;
  const hasOpened = (value: number) => value >= profile.openThreshold - EPSILON;
  let ready: Feature | undefined;
  let active: Feature[] | undefined;
  let lastValid = -Infinity;
  let discarded = 0;
  let interruptions = 0;
  const repetitions: MotionRepetition[] = [];

  for (const frame of features) {
    if (frame.angle === null) continue;
    if (frame.timestampMs - lastValid > MAX_GAP_MS) {
      if (active) interruptions++;
      ready = undefined; active = undefined;
    }
    lastValid = frame.timestampMs;
    if (!active) {
      if (isClosed(frame.angle)) ready = frame;
      else if (ready && hasOpened(frame.angle)) { active = [ready, frame]; ready = undefined; }
      continue;
    }
    active.push(frame);
    const start = active[0]!;
    if (frame.timestampMs - start.timestampMs > MAX_CYCLE_MS) {
      discarded++; active = undefined; ready = undefined; continue;
    }
    if (!isClosed(frame.angle)) continue;
    const peak = active.reduce((best, item) => item.angle! > best.angle! ? item : best);
    const values = active.map(item => item.angle!);
    const maxVal = Math.max(...values);
    const minVal = Math.min(...values);
    const durationMs = frame.timestampMs - start.timestampMs;
    if (maxVal - minVal >= profile.minRange - EPSILON && durationMs >= 300 && active.length >= 4
      && peak.timestampMs > start.timestampMs && peak.timestampMs < frame.timestampMs) {
      const sym = mean(active.map(item => item.symmetry ?? 1));
      const torsoScore = clamp(1 - deviation(active.map(item => item.torsoInclination ?? 0)) / 30);
      repetitions.push(Object.freeze({
        startMs: start.timestampMs, bottomMs: peak.timestampMs, endMs: frame.timestampMs,
        minAngle: minVal, maxAngle: maxVal, durationMs,
        rangeOfMotion: clamp((maxVal - minVal) / profile.rangeScale),
        stability: clamp(0.6 * sym + 0.4 * torsoScore),
        confidence: mean(active.map(item => item.confidence)),
      }));
    } else { discarded++; }
    active = undefined; ready = frame;
  }
  if (active) discarded++;
  return { repetitions, discarded, interruptions };
}

function detectAlternating(features: readonly Feature[], profile: AlternatingMotionConfig): { repetitions: MotionRepetition[]; discarded: number; interruptions: number } {
  const usable = features.filter(frame =>
    frame.leftSignal !== undefined && frame.leftSignal !== null
    && frame.rightSignal !== undefined && frame.rightSignal !== null
    && (profile.maxSlope === undefined || (frame.slope ?? 1) <= profile.maxSlope));
  if (usable.length < 5) return { repetitions: [], discarded: 0, interruptions: 0 };

  const findPeaks = (series: readonly number[], sideTag: 'L' | 'R') => {
    const base = percentile(series, 0.15);
    const peaks: { index: number; value: number; prominence: number; side: 'L' | 'R' }[] = [];
    for (let i = 1; i < series.length - 1; i++) {
      const cur = series[i]!;
      if (cur >= series[i - 1]! && cur > series[i + 1]!) {
        const prominence = cur - base;
        if (prominence >= profile.minPeak - EPSILON) {
          peaks.push({ index: i, value: cur, prominence, side: sideTag });
        }
      }
    }
    return peaks;
  };

  const leftSeries = usable.map(frame => frame.leftSignal!);
  const rightSeries = usable.map(frame => frame.rightSignal!);
  const rawPeaks = [...findPeaks(leftSeries, 'L'), ...findPeaks(rightSeries, 'R')]
    .sort((a, b) => usable[a.index]!.timestampMs - usable[b.index]!.timestampMs);

  const kept: typeof rawPeaks = [];
  let discarded = 0;
  for (const peak of rawPeaks) {
    const last = kept[kept.length - 1];
    if (last && usable[peak.index]!.timestampMs - usable[last.index]!.timestampMs < profile.minIntervalMs) {
      if (peak.prominence > last.prominence) kept[kept.length - 1] = peak;
      discarded++;
    } else {
      kept.push(peak);
    }
  }
  if (!kept.length) return { repetitions: [], discarded, interruptions: 0 };

  const intervals: number[] = [];
  for (let i = 1; i < kept.length; i++) {
    intervals.push(usable[kept[i]!.index]!.timestampMs - usable[kept[i - 1]!.index]!.timestampMs);
  }
  const avgInterval = intervals.length ? mean(intervals) : 500;
  const rhythm = intervals.length > 1
    ? clamp(1 - deviation(intervals) / Math.max(avgInterval, EPSILON) / 0.45)
    : 1;
  const torsoStability = profile.maxSlope === undefined
    ? clamp(1 - deviation(usable.map(frame => frame.torsoInclination ?? 0)) / 30)
    : clamp(1 - deviation(usable.map(frame => frame.slope ?? 0)) / 0.25);
  const stability = clamp(0.6 * rhythm + 0.4 * torsoStability);

  const repetitions = kept.map((peak, idx): MotionRepetition => {
    const curFrame = usable[peak.index]!;
    const prevTs = idx > 0 ? usable[kept[idx - 1]!.index]!.timestampMs : Math.max(0, curFrame.timestampMs - Math.round(avgInterval));
    const nextTs = idx + 1 < kept.length ? usable[kept[idx + 1]!.index]!.timestampMs : curFrame.timestampMs + Math.round(avgInterval);
    const startMs = Math.round((prevTs + curFrame.timestampMs) / 2);
    const endMs = Math.max(startMs + 100, Math.round((curFrame.timestampMs + nextTs) / 2));
    return Object.freeze({
      startMs, bottomMs: curFrame.timestampMs, endMs,
      durationMs: Math.max(100, endMs - startMs),
      amplitude: peak.prominence,
      rangeOfMotion: clamp(peak.prominence / profile.targetPeak),
      stability,
      confidence: curFrame.confidence,
    });
  });
  return { repetitions, discarded, interruptions: 0 };
}

function detectArmOscillation(features: readonly Feature[], profile: ArmOscillationMotionConfig): { repetitions: MotionRepetition[]; discarded: number; interruptions: number } {
  const samples = features.filter(frame => frame.signal !== null && frame.signal !== undefined);
  if (samples.length < 8) return { repetitions: [], discarded: 0, interruptions: 0 };
  const values = samples.map(frame => frame.signal!);
  const smooth = values.map((_, index) => {
    const window = values.slice(Math.max(0, index - 2), Math.min(values.length, index + 3)).sort((a, b) => a - b);
    return window[Math.floor(window.length / 2)]!;
  });
  const maxima: number[] = [];
  for (let index = 1; index < smooth.length - 1; index++) {
    if (smooth[index]! >= smooth[index - 1]! && smooth[index]! > smooth[index + 1]!) maxima.push(index);
  }
  const kept: number[] = [];
  for (const index of maxima) {
    const last = kept[kept.length - 1];
    if (last !== undefined && samples[index]!.timestampMs - samples[last]!.timestampMs < profile.minIntervalMs) {
      if (smooth[index]! > smooth[last]!) kept[kept.length - 1] = index;
    } else kept.push(index);
  }
  const collected: { repetition: MotionRepetition; durationMs: number; symmetry: number }[] = [];
  let discarded = 0;
  for (let index = 0; index + 1 < kept.length; index++) {
    const a = kept[index]!; const b = kept[index + 1]!;
    let valley = a;
    for (let cursor = a; cursor <= b; cursor++) if (smooth[cursor]! < smooth[valley]!) valley = cursor;
    const amplitude = Math.min(smooth[a]! - smooth[valley]!, smooth[b]! - smooth[valley]!);
    if (amplitude < profile.minAmplitude) { discarded++; continue; }
    const active = samples.slice(a, b + 1);
    const durationMs = samples[b]!.timestampMs - samples[a]!.timestampMs;
    collected.push({
      durationMs,
      symmetry: mean(active.map(frame => frame.symmetry ?? 1)),
      repetition: {
        startMs: samples[a]!.timestampMs, bottomMs: samples[valley]!.timestampMs,
        endMs: samples[b]!.timestampMs, durationMs,
        amplitude, rangeOfMotion: clamp(amplitude / profile.targetAmplitude), stability: 1,
        confidence: mean(active.map(frame => frame.confidence)),
      },
    });
  }
  const durations = collected.map(item => item.durationMs);
  const rhythm = durations.length > 1
    ? clamp(1 - deviation(durations) / Math.max(mean(durations), EPSILON) / 0.4)
    : 1;
  const repetitions = collected.map(item => Object.freeze({
    ...item.repetition,
    stability: clamp(0.5 * rhythm + 0.5 * item.symmetry),
  }));
  return { repetitions, discarded, interruptions: 0 };
}

/**
 * Torso lift depends on camera height and how flat the athlete actually lies.
 * Derive the extended/entered thresholds from this session's own 10th/90th
 * percentile instead of assuming a fixed 0° baseline.
 */
function adaptProfile(profile: Profile, features: readonly Feature[]): Profile {
  if (profile.primitive !== 'torso-lift-cycle') return profile;
  const lifts = features.filter(frame => frame.angle !== null).map(frame => frame.angle!);
  if (lifts.length < 8) return profile;
  const low = percentile(lifts, 0.1);
  const high = percentile(lifts, 0.9);
  const span = high - low;
  if (span < 10) return profile;
  const threshold = low + 0.25 * span;
  const enterAt = low + 0.45 * span;
  return Object.freeze({ ...profile, threshold, enterDelta: Math.max(2, enterAt - threshold) });
}

function finding(code: string, severity: 'mild' | 'clear', summary: string, tip: string): MovementFinding {
  return Object.freeze({ code, severity, summary, tip });
}

/**
 * Translates 2D kinematic observations into plain-language movement details
 * that students can act on immediately without sports-science jargon.
 */
function buildMovementFindings(
  exercise: SupportedExercise,
  features: readonly Feature[],
  repetitions: readonly MotionRepetition[],
): readonly MovementFinding[] {
  if (!repetitions.length) return Object.freeze([]);
  const findings: MovementFinding[] = [];
  const activeFrames = features.filter(frame =>
    frame.angle !== null && repetitions.some(rep => frame.timestampMs >= rep.startMs && frame.timestampMs <= rep.endMs),
  );
  const avgRange = mean(repetitions.map(rep => rep.rangeOfMotion));
  const avgStability = mean(repetitions.map(rep => rep.stability));

  switch (exercise) {
    case 'squat': {
      if (avgRange < 0.8) {
        findings.push(finding(
          'squat-shallow-depth',
          avgRange < 0.6 ? 'clear' : 'mild',
          '下蹲幅度偏浅',
          '在膝盖不疼的前提下，可以试着再往下蹲一点，让大腿尽量接近水平。',
        ));
      }
      const leanValues = activeFrames.map(f => f.torsoInclination).filter((v): v is number => v !== null);
      if (leanValues.length && percentile(leanValues, 0.85) > 38) {
        findings.push(finding(
          'squat-torso-lean',
          percentile(leanValues, 0.85) > 48 ? 'clear' : 'mild',
          '下蹲时上身前倾较多',
          '眼睛看前方，胸口微微挺起，感觉像往后坐凳子一样往下蹲。',
        ));
      } else if (avgStability < 0.8) {
        findings.push(finding(
          'squat-sway',
          avgStability < 0.65 ? 'clear' : 'mild',
          '下蹲过程中身体有点晃',
          '双脚踩稳与肩同宽，放慢速度，下蹲和起身保持连贯平稳。',
        ));
      }
      break;
    }
    case 'push-up': {
      if (avgRange < 0.8) {
        findings.push(finding(
          'push-up-shallow-depth',
          avgRange < 0.6 ? 'clear' : 'mild',
          '俯卧撑下放还不够深',
          '撑下去时手肘多弯一点，让胸口更靠近地面；如果吃力可以先从跪姿练起。',
        ));
      }
      const sagValues = activeFrames.map(f => f.hipSagRatio).filter((v): v is number => v !== null);
      if (avgStability < 0.8 && sagValues.length) {
        const avgSag = mean(sagValues);
        if (avgSag > 0.04) {
          findings.push(finding(
            'push-up-hip-sag',
            avgStability < 0.65 ? 'clear' : 'mild',
            '撑起或下放时腰部有下塌',
            '收紧肚子和臀部，让肩膀、腰臀和脚踝尽量连成一条直线。',
          ));
        } else if (avgSag < -0.04) {
          findings.push(finding(
            'push-up-hip-pike',
            avgStability < 0.65 ? 'clear' : 'mild',
            '俯卧撑时臀部抬得偏高',
            '把臀部稍微往下放平，别撅屁股，保持全身平直。',
          ));
        } else {
          findings.push(finding(
            'push-up-alignment',
            avgStability < 0.65 ? 'clear' : 'mild',
            '俯卧撑身体不够平直',
            '全程收紧腰腹，尽量让身体像一块平板一样上下移动。',
          ));
        }
      }
      break;
    }
    case 'crunch': {
      if (avgRange < 0.8) {
        findings.push(finding(
          'crunch-shallow-lift',
          avgRange < 0.6 ? 'clear' : 'mild',
          '卷腹抬起幅度偏小',
          '用腹部发力把上背和肩胛卷离地面，不要只用脖子往前凑。',
        ));
      }
      if (avgStability < 0.8) {
        findings.push(finding(
          'crunch-sway',
          avgStability < 0.65 ? 'clear' : 'mild',
          '卷腹起落过程有点借力晃动',
          '放慢回落速度，感受腹部稳稳控制身体上下。',
        ));
      }
      break;
    }
    case 'sit-up': {
      if (avgRange < 0.8) {
        findings.push(finding(
          'sit-up-shallow-lift',
          avgRange < 0.6 ? 'clear' : 'mild',
          '仰卧起坐起身幅度还不够完整',
          '尽量坐起来让手肘靠近膝盖，回落时让背部贴回垫子；觉得吃力可先练卷腹过渡。',
        ));
      }
      if (avgStability < 0.8) {
        findings.push(finding(
          'sit-up-sway',
          avgStability < 0.65 ? 'clear' : 'mild',
          '起身过程有借力甩动',
          '匀速坐起和躺下，尽量不要靠惯性猛甩上半身或硬拽后脑勺。',
        ));
      }
      break;
    }
    case 'plank': {
      const sagValues = activeFrames.map(f => f.hipSagRatio).filter((v): v is number => v !== null);
      if (avgRange < 0.8) {
        const avgSag = sagValues.length ? mean(sagValues) : 0;
        if (avgSag > 0.03) {
          findings.push(finding(
            'plank-hip-sag',
            avgRange < 0.6 ? 'clear' : 'mild',
            '平板支撑时腰部往下塌了',
            '收紧肚子并夹紧臀部，把腰托平，如果腰开始酸就先停下休息。',
          ));
        } else if (avgSag < -0.03) {
          findings.push(finding(
            'plank-hip-pike',
            avgRange < 0.6 ? 'clear' : 'mild',
            '平板支撑时臀部抬得太高',
            '把臀部往下压一点，让肩、臀、脚尽量在一条直线上。',
          ));
        } else {
          findings.push(finding(
            'plank-alignment',
            avgRange < 0.6 ? 'clear' : 'mild',
            '平板支撑身体不够平直',
            '收紧腰腹和臀部，保持头、肩、臀、脚成一条直线。',
          ));
        }
      }
      if (avgStability < 0.8) {
        findings.push(finding(
          'plank-sway',
          avgStability < 0.65 ? 'clear' : 'mild',
          '支撑过程中身体有些晃动',
          '保持匀速呼吸别憋气，手肘稳稳撑在肩膀正下方。',
        ));
      }
      break;
    }
    case 'jump-rope': {
      if (avgRange < 0.8) {
        findings.push(finding(
          'jump-rope-low-bounce',
          avgRange < 0.55 ? 'clear' : 'mild',
          '起跳幅度偏小或动作较浅',
          '用前脚掌轻快有弹性地起跳，拍视频时尽量让全身完整入镜。',
        ));
      }
      if (avgStability < 0.8) {
        findings.push(finding(
          'jump-rope-uneven-rhythm',
          avgStability < 0.65 ? 'clear' : 'mild',
          '跳绳节奏忽快忽慢',
          '可以先稍微放慢摇绳速度，找准均匀的起跳节拍再提速。',
        ));
      }
      break;
    }
    case 'sit-and-reach': {
      if (avgRange < 0.8) {
        findings.push(finding(
          'sit-and-reach-short-reach',
          avgRange < 0.6 ? 'clear' : 'mild',
          '前屈拉伸的幅度还可以再舒展一点',
          '呼气时顺着双腿方向慢慢往前伸，量力而行，不要猛冲拉伤。',
        ));
      }
      const kneeAngles = activeFrames.map(f => f.kneeAngle).filter((v): v is number => v !== null);
      if (kneeAngles.length && percentile(kneeAngles, 0.2) < 162) {
        findings.push(finding(
          'sit-and-reach-knee-bend',
          percentile(kneeAngles, 0.2) < 153 ? 'clear' : 'mild',
          '前伸时膝盖有点微弯',
          '体测要求双腿全程伸直，膝盖尽量贴住地面，不用为了够远而弯腿。',
        ));
      }
      if (avgStability < 0.8) {
        findings.push(finding(
          'sit-and-reach-bouncing',
          avgStability < 0.65 ? 'clear' : 'mild',
          '前伸到最远后有点晃动或弹振',
          '伸到自己最远的位置后稳稳停住 2 秒以上，避免一顿一顿往前弹。',
        ));
      }
      break;
    }
    case 'balance': {
      const tilts = activeFrames.map(f => f.torsoInclination).filter((v): v is number => v !== null);
      if (avgRange < 0.8 || (tilts.length && percentile(tilts, 0.85) > 12)) {
        findings.push(finding(
          'balance-torso-tilt',
          avgRange < 0.6 ? 'clear' : 'mild',
          '单脚站立时上身有些歪斜',
          '支撑腿站直，抬起的那只脚离地更清晰一些，眼睛盯住前方一个固定点。',
        ));
      }
      if (avgStability < 0.8) {
        findings.push(finding(
          'balance-sway',
          avgStability < 0.65 ? 'clear' : 'mild',
          '单脚站立时身体晃动较明显',
          '微微收紧腹部和脚踝，把重心稳在支撑脚掌中间。',
        ));
      }
      break;
    }
  }
  return Object.freeze(findings);
}

export class JointMotionPlugin extends Service implements FitnessMotion {
  static provide = 'fitnessMotion';
  constructor(ctx: Context) { super(ctx, 'fitnessMotion'); }

  analyze(poses: PoseSequence, request: MotionRequest): MotionAnalysis {
    if (!isSupportedExercise(request.exercise)) {
      throw new FitnessError('UNSUPPORTED_EXERCISE', `动作分析暂不支持：${request.exercise}`);
    }
    if (!Number.isInteger(request.targetRepetitions) || request.targetRepetitions < 1 || request.targetRepetitions > 10_000
      || !request.sessionId.trim() || request.sessionId.length > 128 || !poses.frames.length) {
      throw new FitnessError('INVALID_WORKOUT', '动作分析请求缺少有效目标次数、会话标识或骨架帧');
    }
    const rule = getMotionRule(request.exercise);
    if (!rule) {
      throw new FitnessError('UNSUPPORTED_EXERCISE', `动作分析暂不支持：${request.exercise}`);
    }
    const baseProfile = rule.motion;
    const extracted = extract(poses, baseProfile);
    const features = Object.freeze(extracted.features.map(frame => Object.freeze({
      frameIndex: frame.frameIndex,
      timestampMs: frame.timestampMs,
      angle: frame.angle,
      confidence: frame.confidence,
      torsoInclination: frame.torsoInclination,
      bodyAlignment: frame.bodyAlignment,
      ...(frame.signal === null ? {} : { signal: frame.signal }),
    })));
    const profile = adaptProfile(baseProfile, extracted.features);
    type Detected = { repetitions: readonly MotionRepetition[]; discarded: number; interruptions: number; holds?: readonly MotionHold[] };
    const detect = (activeProfile: Profile): Detected => {
      switch (activeProfile.primitive) {
        case 'joint-cycle':
        case 'torso-lift-cycle':
          return detectCycle(extracted.features, activeProfile, extracted.foreshortened);
        case 'pull-cycle':
          return detectPullCycle(extracted.features, activeProfile);
        case 'spread-cycle':
          return detectSpreadCycle(extracted.features, activeProfile);
        case 'alignment-hold':
          return detectPlankHolds(extracted.features, activeProfile);
        case 'balance-hold':
          return detectBalanceHolds(extracted.features, activeProfile);
        case 'angle-hold':
          return detectAngleHolds(extracted.features, activeProfile);
        case 'reach-hold':
          return detectReachHolds(extracted.features, activeProfile);
        case 'vertical-oscillation':
          return detectOscillation(extracted.features, activeProfile);
        case 'alternating-lift':
        case 'alternating-flex':
        case 'alternating-hip-flex':
          return detectAlternating(extracted.features, activeProfile);
        case 'arm-oscillation':
          return detectArmOscillation(extracted.features, activeProfile);
      }
    };
    const detected = detect(profile);
    const holds = detected.holds;
    const interruptions = detected.interruptions;
    const repetitions = detected.repetitions;
    const validFrames = extracted.features.filter(frame => frame.angle !== null).length;
    const warnings: string[] = [];
    if (extracted.foreshortened) {
      warnings.push('正面或斜视角下关节面外弯曲产生二维透视缩短，已结合肢体纵向压缩估算等效屈曲角');
    }
    if (extracted.features.length - validFrames > 0) warnings.push(`${extracted.features.length - validFrames} 帧因关键点置信度不足、越界或退化几何被排除`);
    if (interruptions) warnings.push(`${interruptions} 个动作片段因超过 350ms 的有效帧间隔被中断`);
    if (detected.discarded) warnings.push(`${detected.discarded} 个片段未满足完整往返、幅度或时长要求，未计次`);
    if (!repetitions.length) {
      if (validFrames === 0) {
        warnings.push('没有检测到有效骨架帧（关键点置信度不足 0.3 或超出画面）；请确保单人全身完整入镜且光线充足');
      } else {
        warnings.push(profile.mode === 'hold' || profile.mode === 'reach'
          ? '没有检测到满足姿势与时长要求的连续保持片段；不能据此产生运动评分'
          : '没有检测到可信的完整动作周期；不能据此产生运动评分');
      }
    }
    const findings = buildMovementFindings(request.exercise, extracted.features, repetitions);
    const workout = Object.freeze({
      schemaVersion: '1.0' as const, sessionId: request.sessionId, exercise: request.exercise,
      targetRepetitions: request.targetRepetitions, repetitions: Object.freeze(repetitions),
      ...(findings.length ? { findings } : {}),
    });
    const base = {
      schemaVersion: '1.0' as const,
      policy: Object.freeze({ id: `joint-${profile.mode}-${request.exercise}`, version: profile.policyVersion, kind: 'heuristic' as const }),
      exercise: request.exercise, side: extracted.side, validFrames, rejectedFrames: extracted.features.length - validFrames,
      repetitions: Object.freeze(repetitions), features, warnings: Object.freeze(warnings),
      ...(findings.length ? { findings } : {}),
      workout,
    };
    const result: MotionAnalysis = Object.freeze(holds ? { ...base, holds: Object.freeze(holds) } : base);
    this.ctx.emit('fitness/motion-produced', result);
    return result;
  }
}
