"""Unit tests for python/render_skeleton_gif.py."""
from __future__ import annotations

import base64
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'python'))

import render_skeleton_gif as renderer  # noqa: E402


def _make_synthetic_video(path: Path, width: int, height: int, num_frames: int, fps: float = 15.0) -> None:
    import cv2
    import numpy as np

    fourcc = cv2.VideoWriter_fourcc(*'mp4v')
    writer = cv2.VideoWriter(str(path), fourcc, fps, (width, height))
    assert writer.isOpened(), 'Failed to open OpenCV VideoWriter'
    try:
        for i in range(num_frames):
            # Textured gradient background + moving colored block to mimic real video complexity
            frame = np.zeros((height, width, 3), dtype=np.uint8)
            frame[:, :, 0] = np.linspace(40, 160, width, dtype=np.uint8)[None, :]
            frame[:, :, 1] = np.linspace(30, 140, height, dtype=np.uint8)[:, None]
            frame[:, :, 2] = (60 + (i * 5) % 120)
            cx = int(width * 0.5)
            cy = int(height * (0.35 + 0.15 * (i % 10) / 10.0))
            cv2.rectangle(frame, (cx - 40, cy - 50), (cx + 40, cy + 70), (200, 180, 160), -1)
            writer.write(frame)
    finally:
        writer.release()


def _make_keypoints(width: int, height: int, phase: float) -> list[dict]:
    cx = width * 0.5
    drop = height * 0.12 * phase
    coords = {
        'nose': (cx, height * 0.16 + drop),
        'left_eye': (cx - 8, height * 0.14 + drop),
        'right_eye': (cx + 8, height * 0.14 + drop),
        'left_ear': (cx - 16, height * 0.16 + drop),
        'right_ear': (cx + 16, height * 0.16 + drop),
        'left_shoulder': (cx - width * 0.12, height * 0.28 + drop),
        'right_shoulder': (cx + width * 0.12, height * 0.28 + drop),
        'left_elbow': (cx - width * 0.16, height * 0.42 + drop),
        'right_elbow': (cx + width * 0.16, height * 0.42 + drop),
        'left_wrist': (cx - width * 0.18, height * 0.54 + drop),
        'right_wrist': (cx + width * 0.18, height * 0.54 + drop),
        'left_hip': (cx - width * 0.09, height * 0.52 + drop),
        'right_hip': (cx + width * 0.09, height * 0.52 + drop),
        'left_knee': (cx - width * 0.11, height * 0.72 + drop * 0.4),
        'right_knee': (cx + width * 0.11, height * 0.72 + drop * 0.4),
        'left_ankle': (cx - width * 0.10, height * 0.90),
        'right_ankle': (cx + width * 0.10, height * 0.90),
    }
    return [
        {'name': name, 'x': round(coords[name][0], 2), 'y': round(coords[name][1], 2), 'confidence': 0.92}
        for name in renderer.KEYPOINT_NAMES
    ]


class RenderSkeletonGifTest(unittest.TestCase):
    def test_renders_landscape_video_overlay_gif89a_via_subprocess_protocol(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            video_path = Path(tmp) / 'squat.mp4'
            width, height, total = 640, 360, 60
            _make_synthetic_video(video_path, width, height, total, fps=15.0)
            frames = [
                {
                    'frameIndex': i,
                    'timestampMs': round(i * (1000.0 / 15.0), 2),
                    'keypoints': _make_keypoints(width, height, abs(((i % 20) - 10) / 10.0)),
                }
                for i in range(0, total, 1)
            ]
            req = {
                'videoPath': str(video_path),
                'rotationDegrees': 0,
                'videoWidth': width,
                'videoHeight': height,
                'frames': frames,
                'segments': [
                    {'kind': 'rep', 'startMs': 300, 'bottomMs': 1000, 'endMs': 1700},
                    {'kind': 'rep', 'startMs': 2000, 'bottomMs': 2700, 'endMs': 3400},
                ],
                'exercise': 'squat',
                'maxEdge': 280,
                'maxFrames': 48,
                'maxBytes': 1_800_000,
            }

            proc = subprocess.run(
                [sys.executable, '-X', 'utf8', str(ROOT / 'python' / 'render_skeleton_gif.py')],
                input=json.dumps(req),
                text=True,
                capture_output=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, f'Worker failed: {proc.stderr}')
            out = json.loads(proc.stdout)
            gif_bytes = base64.b64decode(out['gifBase64'])
            self.assertEqual(len(gif_bytes), out['bytes'])
            self.assertLessEqual(len(gif_bytes), 1_800_000)
            self.assertEqual(out['width'], 280)
            self.assertEqual(out['height'], 158)
            self.assertLessEqual(out['frameCount'], 48)
            self.assertTrue(gif_bytes.startswith(b'GIF89a'))

            im = Image.open(io.BytesIO(gif_bytes))
            self.assertEqual(im.format, 'GIF')
            self.assertEqual(im.size, (280, 158))
            self.assertEqual(im.n_frames, out['frameCount'])
            self.assertEqual(im.info.get('loop'), 0)
            for idx in range(im.n_frames):
                im.seek(idx)
                rgb = im.convert('RGB')
                # Ensure original video background colors + skeleton overlay are both present (not black!)
                colors = rgb.getcolors(maxcolors=65536)
                self.assertIsNotNone(colors)
                self.assertGreater(len(colors), 20)

    def test_enforces_portrait_aspect_and_strict_max_bytes_stepdown(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as tmp:
            video_path = Path(tmp) / 'portrait.mp4'
            width, height, total = 360, 640, 30
            _make_synthetic_video(video_path, width, height, total, fps=10.0)
            frames = [
                {
                    'frameIndex': i,
                    'timestampMs': i * 100.0,
                    'keypoints': _make_keypoints(width, height, (i % 10) / 10.0),
                }
                for i in range(total)
            ]
            # Deliberately tight cap to verify automatic step-down ladder works cleanly
            result = renderer.render_overlay_gif({
                'videoPath': str(video_path),
                'rotationDegrees': 0,
                'videoWidth': width,
                'videoHeight': height,
                'frames': frames,
                'segments': [{'kind': 'hold', 'startMs': 500, 'endMs': 2500}],
                'exercise': 'plank',
                'maxEdge': 280,
                'maxFrames': 48,
                'maxBytes': 250_000,
            })
            gif_bytes = base64.b64decode(result['gifBase64'])
            self.assertLessEqual(len(gif_bytes), 250_000)
            self.assertGreater(result['height'], result['width'])
            im = Image.open(io.BytesIO(gif_bytes))
            self.assertEqual(im.format, 'GIF')
            self.assertEqual(im.n_frames, result['frameCount'])


if __name__ == '__main__':
    unittest.main()
