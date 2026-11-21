"""Video-overlay skeleton GIF89a renderer.

Reads sampled frames from the original video using OpenCV (applying the same
orientation handling as movenet_worker.py), draws anti-aliased MoveNet skeleton
limbs, haloed joints, and a subtle bottom phase/timeline bar, and encodes an
adaptive-palette looping GIF89a capped to <= maxBytes (default 1,800,000 B).

Protocol:
  - Reads one JSON request object from stdin.
  - Writes one JSON response object to stdout:
      {"width": W, "height": H, "frameCount": N, "bytes": B, "gifBase64": "..."}
  - On failure, writes {"code": "...", "message": "..."} to stderr and exits 1.
"""
from __future__ import annotations

import base64
import io
import json
import math
import sys
from pathlib import Path

KEYPOINT_NAMES = (
    'nose', 'left_eye', 'right_eye', 'left_ear', 'right_ear',
    'left_shoulder', 'right_shoulder', 'left_elbow', 'right_elbow',
    'left_wrist', 'right_wrist', 'left_hip', 'right_hip',
    'left_knee', 'right_knee', 'left_ankle', 'right_ankle',
)

COCO_BONES = (
    (0, 1, 'head'), (0, 2, 'head'), (1, 3, 'head'), (2, 4, 'head'),
    (5, 6, 'torso'), (5, 11, 'torso'), (6, 12, 'torso'), (11, 12, 'torso'),
    (5, 7, 'left'), (7, 9, 'left'),
    (6, 8, 'right'), (8, 10, 'right'),
    (11, 13, 'left'), (13, 15, 'left'),
    (12, 14, 'right'), (14, 16, 'right'),
)

# BGR colors for OpenCV drawing
COLOR_HALO = (15, 23, 26)
COLOR_LOW = (110, 99, 71)
COLOR_TORSO = (153, 211, 52)       # #34D399 emerald
COLOR_TORSO_REP = (183, 231, 110)  # #6EE7B7 mint
COLOR_LEFT = (129, 185, 16)        # #10B981 emerald-dark
COLOR_RIGHT = (248, 189, 56)       # #38BDF8 sky
COLOR_PEAK_TORSO = (11, 158, 245)  # #F59E0B amber
COLOR_PEAK_LIMB = (36, 191, 251)   # #FBBF24 bright amber
COLOR_HEAD = (184, 163, 148)       # #94A3B8 muted slate
COLOR_FACE_DOT = (133, 113, 251)   # #FB7185 coral
COLOR_WHITE = (248, 250, 252)      # #F8FAFC crisp white
COLOR_BAR_BG = (30, 25, 20)
COLOR_REP_SPAN = (94, 197, 34)     # #22C55E green
COLOR_HOLD_SPAN = (11, 158, 245)   # #F59E0B amber
COLOR_PLAYHEAD = (240, 232, 226)

# RGB equivalents of key skeleton accents injected into palette-training strip
# so the adaptive palette always retains crisp skeleton colors.
SKELETON_ACCENT_RGB = (
    (52, 211, 153),
    (16, 185, 129),
    (56, 189, 248),
    (245, 158, 11),
    (251, 191, 36),
    (248, 250, 252),
    (15, 23, 26),
    (34, 197, 94),
)

MIN_DELAY_MS = 50
MAX_DELAY_MS = 1500
DEFAULT_MAX_EDGE = 280
DEFAULT_MAX_FRAMES = 48
DEFAULT_MAX_BYTES = 1_800_000


class RenderError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def load_dependencies():
    try:
        import cv2
        import numpy as np
        from PIL import Image
    except ImportError as exc:
        raise RenderError('OVERLAY_UNAVAILABLE', f'Missing cv2/numpy/Pillow: {exc}') from exc
    return cv2, np, Image


def subsample_frames(frames: list[dict], max_frames: int) -> list[dict]:
    if len(frames) <= max_frames:
        return list(frames)
    if max_frames <= 1:
        return [frames[0]]
    stride = (len(frames) - 1) / (max_frames - 1)
    picked = []
    last_idx = -1
    for i in range(max_frames):
        idx = round(i * stride)
        if idx > last_idx:
            picked.append(frames[idx])
            last_idx = idx
    return picked


def compute_output_size(width: int, height: int, max_edge: int) -> tuple[int, int]:
    if width <= 0 or height <= 0:
        raise RenderError('VIDEO_INVALID', 'Invalid video dimensions')
    aspect = width / height
    if aspect >= 1.0:
        out_w = max_edge
        out_h = max(64, min(max_edge, round(max_edge / aspect)))
    else:
        out_h = max_edge
        out_w = max(64, min(max_edge, round(max_edge * aspect)))
    out_w = max(64, round(out_w / 2) * 2)
    out_h = max(64, round(out_h / 2) * 2)
    return out_w, out_h


def ensure_orientation(cv2, frame, expected_w: int, expected_h: int, rotation_degrees: float):
    fh, fw = frame.shape[:2]
    if (fw, fh) == (expected_w, expected_h):
        return frame
    if (fh, fw) == (expected_w, expected_h):
        rot = int(round(rotation_degrees)) % 360
        if rot == 90:
            return cv2.rotate(frame, cv2.ROTATE_90_CLOCKWISE)
        if rot == 270:
            return cv2.rotate(frame, cv2.ROTATE_90_COUNTERCLOCKWISE)
    if int(round(rotation_degrees)) % 360 == 180 and (fw, fh) == (expected_w, expected_h):
        return cv2.rotate(frame, cv2.ROTATE_180)
    return frame


def classify_phase(timestamp_ms: float, segments: list[dict]) -> str:
    for seg in segments:
        start_ms = float(seg.get('startMs', 0))
        end_ms = float(seg.get('endMs', 0))
        if start_ms <= timestamp_ms <= end_ms:
            if seg.get('kind') == 'hold':
                return 'hold'
            bottom_ms = seg.get('bottomMs')
            if bottom_ms is not None and abs(timestamp_ms - float(bottom_ms)) <= 160.0:
                return 'peak'
            return 'rep'
    return 'idle'


def draw_overlay(
    cv2,
    bgr,
    frame_meta: dict,
    video_w: int,
    video_h: int,
    start_ms: float,
    end_ms: float,
    segments: list[dict],
):
    out_h, out_w = bgr.shape[:2]
    sx = out_w / float(video_w)
    sy = out_h / float(video_h)
    ts = float(frame_meta['timestampMs'])
    phase = classify_phase(ts, segments)

    raw_kps = frame_meta.get('keypoints', [])
    pts: list[tuple[int, int, float]] = []
    for kp in raw_kps:
        px = int(round(float(kp['x']) * sx))
        py = int(round(float(kp['y']) * sy))
        conf = float(kp['confidence'])
        pts.append((px, py, conf))

    line_w = 2 if max(out_w, out_h) >= 220 else 1
    halo_w = line_w + 2

    if len(pts) == 17:
        # 1. Dark halo pass for bones
        for a, b, _group in COCO_BONES:
            x1, y1, c1 = pts[a]
            x2, y2, c2 = pts[b]
            if min(c1, c2) < 0.20:
                continue
            cv2.line(bgr, (x1, y1), (x2, y2), COLOR_HALO, halo_w if min(c1, c2) >= 0.35 else 2, cv2.LINE_AA)

        # 2. Colored bone pass
        for a, b, group in COCO_BONES:
            x1, y1, c1 = pts[a]
            x2, y2, c2 = pts[b]
            min_c = min(c1, c2)
            if min_c < 0.20:
                continue
            high = min_c >= 0.35
            if not high:
                color = COLOR_LOW
            elif phase in ('peak', 'hold'):
                color = COLOR_HEAD if group == 'head' else (COLOR_PEAK_TORSO if group == 'torso' else COLOR_PEAK_LIMB)
            elif group == 'torso':
                color = COLOR_TORSO_REP if phase == 'rep' else COLOR_TORSO
            elif group == 'left':
                color = COLOR_LEFT
            elif group == 'right':
                color = COLOR_RIGHT
            else:
                color = COLOR_HEAD
            cv2.line(bgr, (x1, y1), (x2, y2), color, line_w if high else 1, cv2.LINE_AA)

        # 3. Haloed joints on top
        for idx, (px, py, conf) in enumerate(pts):
            if conf < 0.22:
                continue
            is_face = idx <= 4
            radius = 2 if is_face else (3 if conf >= 0.45 else 2)
            if conf < 0.35:
                ring = COLOR_LOW
            elif phase in ('peak', 'hold'):
                ring = COLOR_PEAK_TORSO
            elif is_face:
                ring = COLOR_FACE_DOT
            else:
                ring = COLOR_LEFT if idx % 2 == 1 else COLOR_RIGHT
            cv2.circle(bgr, (px, py), radius + 1, COLOR_HALO, -1, cv2.LINE_AA)
            cv2.circle(bgr, (px, py), radius, ring, -1, cv2.LINE_AA)
            if conf >= 0.45 and not is_face:
                cv2.circle(bgr, (px, py), 1, COLOR_WHITE, -1, cv2.LINE_AA)

    # 4. Subtle translucent bottom phase/timeline bar
    bar_h = 9
    bar_y0 = max(0, out_h - bar_h)
    overlay = bgr[bar_y0:out_h, 0:out_w].copy()
    overlay[:] = COLOR_BAR_BG
    cv2.addWeighted(overlay, 0.68, bgr[bar_y0:out_h, 0:out_w], 0.32, 0, bgr[bar_y0:out_h, 0:out_w])

    track_x0 = 6
    track_w = max(12, out_w - 12)
    track_y0 = out_h - 6
    track_y1 = out_h - 3
    cv2.rectangle(bgr, (track_x0, track_y0), (track_x0 + track_w, track_y1), (66, 59, 42), -1)

    span = max(1.0, end_ms - start_ms)

    def to_x(ms: float) -> int:
        frac = max(0.0, min(1.0, (ms - start_ms) / span))
        return track_x0 + int(round(frac * track_w))

    for seg in segments:
        sx0 = to_x(float(seg.get('startMs', 0)))
        sx1 = max(sx0 + 1, to_x(float(seg.get('endMs', 0))))
        seg_color = COLOR_HOLD_SPAN if seg.get('kind') == 'hold' else COLOR_REP_SPAN
        cv2.rectangle(bgr, (sx0, track_y0), (sx1, track_y1), seg_color, -1)
        bottom_ms = seg.get('bottomMs')
        if bottom_ms is not None:
            bx = to_x(float(bottom_ms))
            cv2.rectangle(bgr, (max(track_x0, bx - 1), track_y0 - 1), (min(track_x0 + track_w, bx + 1), track_y1 + 1), COLOR_PEAK_LIMB, -1)

    play_x = to_x(ts)
    cv2.rectangle(bgr, (max(track_x0, play_x - 1), track_y0 - 2), (min(track_x0 + track_w, play_x + 1), track_y1 + 1), COLOR_PLAYHEAD, -1)

    # 5. Subtle top-left phase indicator dot
    badge_color = COLOR_PEAK_LIMB if phase in ('peak', 'hold') else (COLOR_TORSO_REP if phase == 'rep' else COLOR_LOW)
    cv2.circle(bgr, (9, 9), 4, COLOR_HALO, -1, cv2.LINE_AA)
    cv2.circle(bgr, (9, 9), 3, badge_color, -1, cv2.LINE_AA)
    return bgr


def read_sampled_video_frames(
    cv2,
    video_path: str,
    target_frames: list[dict],
    expected_w: int,
    expected_h: int,
    rotation_degrees: float,
) -> list[tuple[dict, object]]:
    if not Path(video_path).is_file():
        raise RenderError('VIDEO_INVALID', 'Video file does not exist')
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RenderError('VIDEO_INVALID', 'Cannot open video file')
    try:
        cap.set(cv2.CAP_PROP_ORIENTATION_AUTO, 1)
        by_index: dict[int, dict] = {}
        for item in target_frames:
            idx = int(item['frameIndex'])
            if idx not in by_index:
                by_index[idx] = item
        if not by_index:
            raise RenderError('VIDEO_INVALID', 'No target frames requested')
        max_index = max(by_index.keys())
        collected: list[tuple[dict, object]] = []
        current_index = 0
        while current_index <= max_index:
            if current_index in by_index:
                ok, frame = cap.read()
                if not ok or frame is None:
                    break
                frame = ensure_orientation(cv2, frame, expected_w, expected_h, rotation_degrees)
                collected.append((by_index[current_index], frame))
            else:
                if not cap.grab():
                    break
            current_index += 1
        if not collected:
            raise RenderError('VIDEO_INVALID', 'Could not decode any requested video frames')
        return collected
    finally:
        cap.release()


def encode_attempt(
    cv2,
    np,
    Image,
    sampled_pairs: list[tuple[dict, object]],
    video_w: int,
    video_h: int,
    segments: list[dict],
    max_edge: int,
    colors: int,
    max_frames: int,
) -> tuple[bytes, int, int, int]:
    if len(sampled_pairs) > max_frames:
        stride = (len(sampled_pairs) - 1) / max(1, max_frames - 1)
        pairs = [sampled_pairs[round(i * stride)] for i in range(max_frames)]
    else:
        pairs = sampled_pairs

    out_w, out_h = compute_output_size(video_w, video_h, max_edge)
    start_ms = float(pairs[0][0]['timestampMs'])
    end_ms = float(pairs[-1][0]['timestampMs'])

    rgb_images = []
    durations: list[int] = []
    for i, (meta, raw_bgr) in enumerate(pairs):
        resized = cv2.resize(raw_bgr, (out_w, out_h), interpolation=cv2.INTER_AREA)
        annotated = draw_overlay(cv2, resized, meta, video_w, video_h, start_ms, end_ms, segments)
        rgb = cv2.cvtColor(annotated, cv2.COLOR_BGR2RGB)
        rgb_images.append(Image.fromarray(rgb))
        if i < len(pairs) - 1:
            dt = float(pairs[i + 1][0]['timestampMs']) - float(meta['timestampMs'])
            durations.append(max(MIN_DELAY_MS, min(MAX_DELAY_MS, int(round(dt)))))
        else:
            avg_dt = int(round(sum(durations) / len(durations))) if durations else 140
            durations.append(max(200, min(MAX_DELAY_MS, avg_dt)))

    # Build a shared adaptive palette from evenly spaced sample frames + skeleton swatches
    # to avoid inter-frame palette flicker and maximize LZW/optimize compression.
    sample_count = min(8, len(rgb_images))
    sample_indices = [round(i * (len(rgb_images) - 1) / max(1, sample_count - 1)) for i in range(sample_count)]
    swatch_h = 8
    sheet = Image.new('RGB', (out_w, out_h * len(sample_indices) + swatch_h))
    for row, idx in enumerate(sample_indices):
        sheet.paste(rgb_images[idx], (0, row * out_h))
    swatch_w = max(1, out_w // len(SKELETON_ACCENT_RGB))
    swatch_arr = np.zeros((swatch_h, out_w, 3), dtype=np.uint8)
    for idx, rgb_color in enumerate(SKELETON_ACCENT_RGB):
        x0 = idx * swatch_w
        x1 = out_w if idx == len(SKELETON_ACCENT_RGB) - 1 else min(out_w, (idx + 1) * swatch_w)
        swatch_arr[:, x0:x1] = rgb_color
    sheet.paste(Image.fromarray(swatch_arr), (0, out_h * len(sample_indices)))

    palette_img = sheet.quantize(colors=colors, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    palettized = [
        img.quantize(palette=palette_img, dither=Image.Dither.FLOYDSTEINBERG)
        for img in rgb_images
    ]

    buf = io.BytesIO()
    palettized[0].save(
        buf,
        format='GIF',
        save_all=True,
        append_images=palettized[1:],
        duration=durations,
        loop=0,
        optimize=True,
        disposal=1,
    )
    return buf.getvalue(), out_w, out_h, len(palettized)


def render_overlay_gif(payload: dict) -> dict:
    cv2, np, Image = load_dependencies()
    video_path = str(payload.get('videoPath', ''))
    if not video_path:
        raise RenderError('VIDEO_INVALID', 'videoPath is required')
    frames = payload.get('frames')
    if not isinstance(frames, list) or not frames:
        raise RenderError('VIDEO_INVALID', 'frames must be a non-empty list')
    segments = payload.get('segments') if isinstance(payload.get('segments'), list) else []
    rotation_degrees = float(payload.get('rotationDegrees', 0.0))
    max_edge = max(96, min(360, int(payload.get('maxEdge', DEFAULT_MAX_EDGE))))
    max_frames = max(1, min(60, int(payload.get('maxFrames', DEFAULT_MAX_FRAMES))))
    max_bytes = max(32_768, min(DEFAULT_MAX_BYTES, int(payload.get('maxBytes', DEFAULT_MAX_BYTES))))

    initial_targets = subsample_frames(frames, max_frames)
    expected_w = int(payload.get('videoWidth', 0))
    expected_h = int(payload.get('videoHeight', 0))
    sampled_pairs = read_sampled_video_frames(cv2, video_path, initial_targets, expected_w, expected_h, rotation_degrees)
    actual_h, actual_w = sampled_pairs[0][1].shape[:2]
    video_w = expected_w if expected_w > 0 else actual_w
    video_h = expected_h if expected_h > 0 else actual_h

    # Step-down ladder guaranteeing hard <= max_bytes output budget.
    ladder = (
        (max_edge, 96, max_frames),
        (min(max_edge, 240), 64, min(max_frames, 40)),
        (min(max_edge, 200), 48, min(max_frames, 32)),
        (min(max_edge, 160), 32, min(max_frames, 24)),
        (min(max_edge, 144), 24, min(max_frames, 18)),
    )

    last_result = None
    for edge, colors, frame_cap in ladder:
        gif_bytes, out_w, out_h, count = encode_attempt(
            cv2, np, Image, sampled_pairs, video_w, video_h, segments, edge, colors, frame_cap
        )
        last_result = (gif_bytes, out_w, out_h, count)
        if len(gif_bytes) <= max_bytes:
            return {
                'width': out_w,
                'height': out_h,
                'frameCount': count,
                'bytes': len(gif_bytes),
                'gifBase64': base64.b64encode(gif_bytes).decode('ascii'),
            }

    assert last_result is not None
    raise RenderError(
        'OVERLAY_TOO_LARGE',
        f'Rendered GIF ({len(last_result[0])} bytes) still exceeded {max_bytes} byte budget',
    )


def main() -> int:
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            raise RenderError('INVALID_ARGUMENTS', 'Expected JSON request on stdin')
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            raise RenderError('INVALID_ARGUMENTS', 'Request must be a JSON object')
        result = render_overlay_gif(payload)
        sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(',', ':'), allow_nan=False))
        sys.stdout.write('\n')
        return 0
    except RenderError as exc:
        sys.stderr.write(json.dumps({'code': exc.code, 'message': str(exc)}, ensure_ascii=False) + '\n')
        return 1
    except Exception as exc:
        sys.stderr.write(json.dumps({'code': 'OVERLAY_FAILED', 'message': f'{type(exc).__name__}: {exc}'}, ensure_ascii=False) + '\n')
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
