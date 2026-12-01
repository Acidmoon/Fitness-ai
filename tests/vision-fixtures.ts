import { KEYPOINT_NAMES, type Keypoint, type PoseSequence, type SupportedExercise } from '../src/vision-contracts.ts';

export const CYCLE = [170, 170, 170, 150, 130, 100, 90, 90, 110, 140, 160, 170, 170];

export function makePoses(angles: readonly number[] = CYCLE, exercise: SupportedExercise = 'squat'): PoseSequence {
  return {
    schemaVersion: '1.0', coordinateSpace: 'image-pixels',
    model: { id: 'fixture-pose', sha256: '0'.repeat(64), inputSize: 192, inputDtype: 'uint8', runtime: 'fixture' },
    video: {
      name: 'fixture.mp4', width: 1000, height: 1000, sourceFps: 10,
      totalFrames: angles.length, decodedFrames: angles.length, durationMs: angles.length * 100,
      rotationDegrees: 0, timestampSource: 'decoder-pts',
    },
    sampling: { requestedFps: 10, sampledFrames: angles.length },
    performance: { elapsedMs: 1, inferenceMs: 1 },
    frames: angles.map((angle, index) => {
      const radians = angle * Math.PI / 180;
      const coordinates: Partial<Record<Keypoint['name'], [number, number]>> = exercise === 'squat' ? {
        left_shoulder: [500, 150], left_hip: [500, 300], left_knee: [500, 500],
        left_ankle: [500 + 200 * Math.sin(radians), 500 - 200 * Math.cos(radians)],
      } : {
        left_shoulder: [300, 300], left_elbow: [500, 300],
        left_wrist: [500 - 200 * Math.cos(radians), 300 + 200 * Math.sin(radians)],
        left_hip: [650, 300], left_ankle: [900, 300],
      };
      return {
        frameIndex: index, timestampMs: index * 100,
        keypoints: KEYPOINT_NAMES.map(name => ({
          name, x: coordinates[name]?.[0] ?? 100, y: coordinates[name]?.[1] ?? 100,
          confidence: name.startsWith('right_') ? 0.5 : 0.9,
        })),
      };
    }),
  };
}

/** Build a pose sequence from absolute keypoint coordinates; specified points get 0.9 confidence. */
export function makeFrames(
  series: readonly Record<string, readonly [number, number]>[],
  stepMs = 100,
  options: { readonly bilateral?: boolean; readonly confidence?: number } = {},
): PoseSequence {
  const high = options.confidence ?? 0.9;
  return {
    schemaVersion: '1.0', coordinateSpace: 'image-pixels',
    model: { id: 'fixture-pose', sha256: '0'.repeat(64), inputSize: 192, inputDtype: 'uint8', runtime: 'fixture' },
    video: {
      name: 'fixture.mp4', width: 1000, height: 1000, sourceFps: 10,
      totalFrames: series.length, decodedFrames: series.length, durationMs: series.length * stepMs,
      rotationDegrees: 0, timestampSource: 'decoder-pts',
    },
    sampling: { requestedFps: 10, sampledFrames: series.length },
    performance: { elapsedMs: 1, inferenceMs: 1 },
    frames: series.map((coordinates, index) => ({
      frameIndex: index, timestampMs: index * stepMs,
      keypoints: KEYPOINT_NAMES.map(name => ({
        name,
        x: coordinates[name]?.[0] ?? 100,
        y: coordinates[name]?.[1] ?? 100,
        confidence: options.bilateral
          ? (coordinates[name] ? high : 0.5)
          : (name.startsWith('right_') ? 0.5 : high),
      })),
    })),
  };
}

/** Torso lift in degrees for crunch/sit-up: 0 = lying flat, 90 = sitting upright. */
export function crunchSeries(lifts: readonly number[], hip: [number, number] = [500, 700]): Record<string, [number, number]>[] {
  return lifts.map(lift => {
    const radians = lift * Math.PI / 180;
    return {
      left_shoulder: [hip[0] + 200 * Math.cos(radians), hip[1] - 200 * Math.sin(radians)],
      left_hip: hip, left_knee: [hip[0] + 150, hip[1] - 50], left_ankle: [hip[0] + 300, hip[1]],
    };
  });
}

/** Straight plank line; `sag` bends the hip downward from 180°. */
export function plankSeries(frames: number, sag = 0): Record<string, [number, number]>[] {
  return Array.from({ length: frames }, () => ({
    left_shoulder: [300, 600], left_hip: [500, 600 + sag], left_knee: [600, 600 + sag], left_ankle: [700, 600],
  }));
}

/** Vertical hip oscillation; one jump spans `perJump` frames. */
export function jumpSeries(jumps: number, perJump = 8, amplitude = 20): Record<string, [number, number]>[] {
  const offsets = [amplitude, amplitude / 2, 0, -amplitude / 2, -amplitude, -amplitude / 2, 0, amplitude / 2];
  const series: Record<string, [number, number]>[] = [];
  for (let jump = 0; jump < jumps; jump++) {
    for (let index = 0; index < perJump; index++) {
      const y = 450 + offsets[index % offsets.length]!;
      series.push({ left_shoulder: [500, 250], left_hip: [500, y], left_ankle: [500, 650] });
    }
  }
  return series;
}

/**
 * Side-view seated sit-and-reach: hip at (300, 700), legs extending right along +x.
 * `hipAngleDeg` controls trunk flexion toward the thighs (smaller = deeper forward reach).
 * `kneeBendPx` raises the knee upward to simulate bent knees.
 */
export function sitAndReachSeries(
  frames: number,
  options: {
    readonly hipAngleDeg?: number;
    readonly kneeBendPx?: number;
    readonly reachRatio?: number;
    readonly bounceDeg?: number;
    readonly legDropPx?: number;
  } = {},
): Record<string, [number, number]>[] {
  const baseHipAngle = options.hipAngleDeg ?? 50;
  const kneeBendPx = options.kneeBendPx ?? 0;
  const reachRatio = options.reachRatio ?? 1.05;
  const bounceDeg = options.bounceDeg ?? 0;
  const legDropPx = options.legDropPx ?? 0;
  const hip: [number, number] = [300, 700];
  const ankle: [number, number] = [700, 700 + legDropPx];
  const knee: [number, number] = [500, 700 - kneeBendPx + legDropPx / 2];
  const legDx = ankle[0] - hip[0];
  const legDy = ankle[1] - hip[1];

  return Array.from({ length: frames }, (_, index) => {
    const hipAngle = baseHipAngle + (bounceDeg ? (index % 2 === 0 ? bounceDeg : -bounceDeg) : 0);
    const radians = hipAngle * Math.PI / 180;
    return {
      left_hip: hip,
      left_knee: knee,
      left_ankle: ankle,
      left_shoulder: [hip[0] + 220 * Math.cos(radians), hip[1] - 220 * Math.sin(radians)],
      left_wrist: [hip[0] + reachRatio * legDx, hip[1] + reachRatio * legDy - 25],
    };
  });
}

/**
 * Bilateral upright single-leg balance hold.
 * `ankleLiftPx` lifts the non-standing ankle upward (smaller y) from the floor y=800.
 */
export function balanceSeries(
  frames: number,
  options: {
    readonly ankleLiftPx?: number;
    readonly torsoTiltDeg?: number;
    readonly swayDeg?: number;
    readonly standingSide?: 'left' | 'right';
    readonly horizontal?: boolean;
  } = {},
): Record<string, [number, number]>[] {
  const ankleLiftPx = options.ankleLiftPx ?? 80;
  const baseTilt = options.torsoTiltDeg ?? 0;
  const swayDeg = options.swayDeg ?? 0;
  const standingSide = options.standingSide ?? 'left';

  return Array.from({ length: frames }, (_, index) => {
    if (options.horizontal) {
      return {
        left_shoulder: [250, 500], right_shoulder: [250, 540],
        left_hip: [500, 500], right_hip: [500, 540],
        left_ankle: [750, 500], right_ankle: [750, 440],
      };
    }
    const tilt = baseTilt + (swayDeg ? (index % 2 === 0 ? swayDeg : -swayDeg) : 0);
    const radians = tilt * Math.PI / 180;
    const midHipX = 500;
    const midHipY = 500;
    const torsoLen = 220;
    const midShoulderX = midHipX + torsoLen * Math.sin(radians);
    const midShoulderY = midHipY - torsoLen * Math.cos(radians);
    const leftAnkleY = standingSide === 'left' ? 800 : 800 - ankleLiftPx;
    const rightAnkleY = standingSide === 'right' ? 800 : 800 - ankleLiftPx;
    return {
      left_shoulder: [midShoulderX - 40, midShoulderY],
      right_shoulder: [midShoulderX + 40, midShoulderY],
      left_hip: [midHipX - 30, midHipY],
      right_hip: [midHipX + 30, midHipY],
      left_ankle: [midHipX - 25, leftAnkleY],
      right_ankle: [midHipX + 25, rightAnkleY],
    };
  });
}

/**
 * Front-view portrait squat where the knee bends out-of-plane toward the camera:
 * planar 2D hip-knee-ankle angle only dips to ~150°, while hip and shoulder
 * descend vertically toward planted ankles.
 */
export function frontSquatSeries(
  hipDropsPx: readonly number[] = [0, 0, 0, 35, 80, 125, 145, 145, 115, 65, 20, 0, 0],
): Record<string, [number, number]>[] {
  return hipDropsPx.map(drop => ({
    left_shoulder: [460, 240 + drop * 1.1],
    left_hip: [470, 485 + drop],
    left_knee: [458 - drop * 0.08, 670 + drop * 0.45],
    left_ankle: [470, 825],
  }));
}

/**
 * High-oblique side-view push-up where planar 2D elbow angle stays >= 145°,
 * while shoulder and hip descend toward planted wrists.
 */
export function obliquePushUpSeries(
  shoulderDropsPx: readonly number[] = [0, 0, 0, 22, 50, 75, 85, 85, 65, 35, 10, 0, 0],
): Record<string, [number, number]>[] {
  return shoulderDropsPx.map(drop => ({
    left_shoulder: [680 + drop * 0.8, 260 + drop],
    left_elbow: [655 + drop * 0.3, 455 + drop * 0.45],
    left_wrist: [670, 615],
    left_hip: [440 + drop * 0.4, 270 + drop * 0.85],
    left_ankle: [160, 440],
  }));
}

/** Front-view pull-up: wrists planted high on bar, shoulders and nose rise as elbows bend. */
export function pullUpSeries(
  progress: readonly number[] = [0, 0, 0, 0.25, 0.6, 0.9, 1, 0.9, 0.55, 0.2, 0, 0, 0],
  swayPx = 0,
): Record<string, [number, number]>[] {
  return progress.map((p, idx) => {
    const shiftX = swayPx ? Math.sin(idx) * swayPx : 0;
    const shoulderY = 380 - p * 165;
    const elbowOut = p * 95;
    const elbowY = 280 - p * 25;
    const noseY = shoulderY - 55;
    const hipY = shoulderY + 210;
    return {
      nose: [500 + shiftX, noseY],
      left_wrist: [435, 180], right_wrist: [565, 180],
      left_elbow: [435 - elbowOut + shiftX * 0.3, elbowY], right_elbow: [565 + elbowOut + shiftX * 0.3, elbowY],
      left_shoulder: [440 + shiftX * 0.6, shoulderY], right_shoulder: [560 + shiftX * 0.6, shoulderY],
      left_hip: [455 + shiftX, hipY], right_hip: [545 + shiftX, hipY],
    };
  });
}

/** Front-view jumping jack: 0 = feet together + arms down, 1 = feet wide + arms overhead. */
export function jumpingJackSeries(
  phases: readonly number[] = [0, 0, 0, 0.4, 0.85, 1, 0.85, 0.35, 0, 0, 0],
): Record<string, [number, number]>[] {
  return phases.map(p => ({
    left_shoulder: [440, 300], right_shoulder: [560, 300],
    left_wrist: [420 - p * 30, 500 - p * 360], right_wrist: [580 + p * 30, 500 - p * 360],
    left_hip: [460, 520], right_hip: [540, 520],
    left_ankle: [480 - p * 130, 820], right_ankle: [520 + p * 130, 820],
  }));
}

/** Alternating high knees: each step lifts left or right knee toward hip height. */
export function highKneesSeries(steps = 4, framesPerStep = 6, liftPx = 180): Record<string, [number, number]>[] {
  const wave = [0, 0.45, 0.9, 1, 0.6, 0.1];
  const out: Record<string, [number, number]>[] = [];
  for (let step = 0; step < steps; step++) {
    const leftActive = step % 2 === 0;
    for (let f = 0; f < framesPerStep; f++) {
      const w = wave[f % wave.length]!;
      out.push({
        left_shoulder: [450, 260], right_shoulder: [550, 260],
        left_hip: [460, 480], right_hip: [540, 480],
        left_knee: [460, 680 - (leftActive ? w * liftPx : 0)],
        right_knee: [540, 680 - (!leftActive ? w * liftPx : 0)],
      });
    }
  }
  return out;
}

/** Alternating butt kicks: knees flex toward 75° (105° bend) alternatively. */
export function buttKicksSeries(steps = 4, framesPerStep = 6, bendDeg = 100): Record<string, [number, number]>[] {
  const wave = [0, 0.4, 0.85, 1, 0.55, 0.1];
  const out: Record<string, [number, number]>[] = [];
  for (let step = 0; step < steps; step++) {
    const leftActive = step % 2 === 0;
    for (let f = 0; f < framesPerStep; f++) {
      const w = wave[f % wave.length]!;
      const lRad = (180 - (leftActive ? w * bendDeg : 5)) * Math.PI / 180;
      const rRad = (180 - (!leftActive ? w * bendDeg : 5)) * Math.PI / 180;
      out.push({
        left_shoulder: [480, 240], right_shoulder: [520, 240],
        left_hip: [480, 460], right_hip: [520, 460],
        left_knee: [480, 660], right_knee: [520, 660],
        left_ankle: [480 + 180 * Math.sin(lRad), 660 - 180 * Math.cos(lRad)],
        right_ankle: [520 + 180 * Math.sin(rRad), 660 - 180 * Math.cos(rRad)],
      });
    }
  }
  return out;
}

/** Mountain climber: horizontal plank posture with alternating hip flexion toward chest. */
export function mountainClimberSeries(steps = 4, framesPerStep = 6, flexDeg = 85): Record<string, [number, number]>[] {
  const wave = [0, 0.45, 0.9, 1, 0.55, 0.1];
  const out: Record<string, [number, number]>[] = [];
  for (let step = 0; step < steps; step++) {
    const leftActive = step % 2 === 0;
    for (let f = 0; f < framesPerStep; f++) {
      const w = wave[f % wave.length]!;
      const lAngle = (175 - (leftActive ? w * flexDeg : 5)) * Math.PI / 180;
      const rAngle = (175 - (!leftActive ? w * flexDeg : 5)) * Math.PI / 180;
      out.push({
        left_shoulder: [300, 520], right_shoulder: [310, 520],
        left_hip: [520, 520], right_hip: [530, 520],
        left_knee: [520 - 170 * Math.cos(lAngle), 520 + 170 * Math.sin(lAngle)],
        right_knee: [530 - 170 * Math.cos(rAngle), 520 + 170 * Math.sin(rAngle)],
        left_ankle: [760, 560], right_ankle: [770, 560],
      });
    }
  }
  return out;
}

/** Front-view arm circles: both wrists oscillate smoothly above and below shoulder level. */
export function armCirclesSeries(cycles = 3, perCycle = 10, radiusPx = 120): Record<string, [number, number]>[] {
  const out: Record<string, [number, number]>[] = [];
  for (let c = 0; c < cycles; c++) {
    for (let f = 0; f < perCycle; f++) {
      const theta = (f / perCycle) * Math.PI * 2;
      const dy = Math.cos(theta) * radiusPx;
      out.push({
        left_shoulder: [440, 320], right_shoulder: [560, 320],
        left_wrist: [320, 320 - dy], right_wrist: [680, 320 - dy],
        left_hip: [460, 540], right_hip: [540, 540],
      });
    }
  }
  return out;
}

/** Side-view wall sit: upright torso with knee bent at `kneeAngleDeg` (90° ideal). */
export function wallSitSeries(frames: number, kneeAngleDeg = 90, torsoTiltDeg = 3): Record<string, [number, number]>[] {
  const tiltRad = torsoTiltDeg * Math.PI / 180;
  const kneeRad = kneeAngleDeg * Math.PI / 180;
  return Array.from({ length: frames }, () => ({
    left_shoulder: [360 + 220 * Math.sin(tiltRad), 520 - 220 * Math.cos(tiltRad)],
    left_hip: [360, 520],
    left_knee: [560, 520],
    left_ankle: [560 - 200 * Math.cos(kneeRad), 520 + 200 * Math.sin(kneeRad)],
  }));
}

/** Side-view angle cycle for glute-bridge (hip angle), leg-raise (hipAnkle angle), knee-push-up (elbow), superman (backArch). */
export function sideAngleSeries(
  angles: readonly number[],
  kind: 'knee-push-up' | 'glute-bridge' | 'leg-raise' | 'superman',
): Record<string, [number, number]>[] {
  return angles.map(angle => {
    const rad = angle * Math.PI / 180;
    if (kind === 'knee-push-up') {
      return {
        left_shoulder: [300, 400], left_elbow: [500, 400],
        left_wrist: [500 - 180 * Math.cos(rad), 400 + 180 * Math.sin(rad)],
        left_hip: [650, 400], left_knee: [820, 400],
      };
    }
    if (kind === 'glute-bridge') {
      return {
        left_shoulder: [300, 700], left_hip: [500, 700],
        left_knee: [500 - 180 * Math.cos(rad), 700 - 180 * Math.sin(rad)],
        left_ankle: [720, 700],
      };
    }
    if (kind === 'leg-raise') {
      return {
        left_shoulder: [300, 700], left_hip: [500, 700],
        left_knee: [500 - 160 * Math.cos(rad), 700 - 160 * Math.sin(rad)],
        left_ankle: [500 - 320 * Math.cos(rad), 700 - 320 * Math.sin(rad)],
      };
    }
    return {
      left_shoulder: [300, 700], left_hip: [500, 700],
      left_knee: [660, 700],
      left_ankle: [500 - 300 * Math.cos(rad), 700 - 300 * Math.sin(rad)],
    };
  });
}
