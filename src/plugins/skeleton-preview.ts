import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Service, type Context } from 'cordis';
import { FitnessError } from '../contracts.ts';
import type { AuthPrincipal, FitnessAuth } from '../auth-contracts.ts';
import { DatabaseQueryError, type DatabaseRow, type DatabaseSession } from '../database-contracts.ts';
import { jsonResponse, type HttpRequest, type HttpResponse } from '../http-contracts.ts';
import type { MotionAnalysis, PoseSequence } from '../vision-contracts.ts';
import {
  compactPoseTrack,
  parsePoseTrack,
  POSE_TRACK_MAX_BYTES,
  SKELETON_OVERLAY_GIF_MAX_BYTES,
  stripOverlayGifId,
  type FitnessSkeletonPreview,
  type PoseTrack,
  type PoseTrackReceipt,
  type RenderedSkeletonGif,
} from '../skeleton-contracts.ts';
import { encodeSkeletonGif, skeletonEtagForHash } from '../skeleton-gif.ts';

/**
 * Skeleton preview plugin (`fitnessSkeletonPreview`).
 *
 * Supports two complementary preview paths under one unified contract:
 * 1. Video-overlay skeleton GIF89a rendered while the uploaded video is on disk
 *    via `python/render_skeleton_gif.py` (≤ 1.8 MB, stashed in a bounded pending
 *    in-memory LRU cache, consumed on `PUT /api/workouts/{id}/pose-track`, and
 *    stored encrypted via `fitnessUserDataProtection` in `workout_skeleton_gifs`).
 * 2. Compact encrypted `PoseTrack` stored in `workout_pose_tracks` with pure-TS
 *    on-demand stick-figure GIF89a rendering as a seamless fallback for older
 *    records or when Python/Pillow rendering is unavailable.
 *
 * Raw videos are never persisted, and plaintext keypoints/GIF bytes are never logged.
 */

export type OverlayGifRenderer = (
  videoPath: string,
  poses: PoseSequence,
  motion: MotionAnalysis,
) => Promise<RenderedSkeletonGif | undefined>;

export interface SkeletonPreviewConfig {
  /** Maximum total byte budget for the in-memory rendered GIF LRU cache (0 disables caching). */
  readonly maxCacheBytes?: number;
  /** Maximum total byte budget for pending unattached video-overlay GIFs (default 32 MiB). */
  readonly maxPendingOverlayBytes?: number;
  /** TTL in milliseconds for pending unattached video-overlay GIFs (default 30 min). */
  readonly pendingOverlayTtlMs?: number;
  /** Subprocess timeout in milliseconds for `python/render_skeleton_gif.py` (default 25s). */
  readonly overlayTimeoutMs?: number;
  /** Python executable override (defaults to `FITNESS_PYTHON`). */
  readonly python?: string;
  readonly pythonArgs?: readonly string[];
  /** Worker script path override (defaults to `python/render_skeleton_gif.py`). */
  readonly overlayWorkerPath?: string;
  /** Optional renderer hook (for tests or alternative video-overlay backends). */
  readonly renderOverlay?: OverlayGifRenderer;
}

const UUID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const DEFAULT_MAX_CACHE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_PENDING_OVERLAY_BYTES = 32 * 1024 * 1024;
const DEFAULT_PENDING_OVERLAY_TTL_MS = 30 * 60 * 1000;
const DEFAULT_OVERLAY_TIMEOUT_MS = 25_000;
const MAX_RAW_BODY_BYTES = 128 * 1024;
const MAX_WORKER_STDOUT_BYTES = 4 * 1024 * 1024;
/** 48,000 raw bytes encode to 64,000 base64url chars, safely under UserDataProtection's 64 KiB plaintext cap. */
const GIF_CHUNK_RAW_BYTES = 48_000;
const MAX_GIF_CHUNKS = Math.ceil(SKELETON_OVERLAY_GIF_MAX_BYTES / GIF_CHUNK_RAW_BYTES) + 2;
const CACHE_CONTROL_PRIVATE = 'private, max-age=86400';
const OVERLAY_RENDER_VERSION = 'v1';

interface Owner {
  readonly tenantId: string;
  readonly userId: string;
}

interface PendingOverlayEntry {
  readonly gif: RenderedSkeletonGif;
  readonly expiresAt: number;
}

type TrackRow = DatabaseRow & {
  content_sha256: string;
  sealed_track: string;
};

type OverlayGifRow = DatabaseRow & {
  gif_ciphertext: string;
  gif_bytes: number;
  width: number;
  height: number;
  frame_count: number;
  etag: string;
};

type UpsertRow = DatabaseRow & {
  updated_at: Date | string;
};

function parseUuid(value: unknown, label = 'id'): string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new FitnessError('INVALID_ARGUMENTS', `${label} 必须是 UUID`);
  }
  return value.toLowerCase();
}

function ownerOf(principal: AuthPrincipal): Owner {
  if (!principal || typeof principal !== 'object' || Array.isArray(principal)) {
    throw new FitnessError('AUTH_UNAUTHENTICATED', '鉴权主体无效');
  }
  const data = principal as unknown as Record<string, unknown>;
  for (const key of Object.keys(data)) {
    if (!['schemaVersion', 'tenantId', 'userId', 'sessionId'].includes(key)) {
      throw new FitnessError('AUTH_UNAUTHENTICATED', '鉴权主体无效');
    }
  }
  if (data.schemaVersion !== '1.0') throw new FitnessError('AUTH_UNAUTHENTICATED', '鉴权主体无效');
  parseUuid(data.sessionId, 'sessionId');
  return Object.freeze({
    tenantId: parseUuid(data.tenantId, 'tenantId'),
    userId: parseUuid(data.userId, 'userId'),
  });
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function resolveCacheLimit(configured?: number): number {
  if (configured !== undefined) {
    if (!Number.isInteger(configured) || configured < 0 || configured > 256 * 1024 * 1024) {
      throw new FitnessError('INVALID_ARGUMENTS', 'maxCacheBytes 必须是 0–268435456 的整数');
    }
    return configured;
  }
  const envRaw = process.env.FITNESS_SKELETON_CACHE_BYTES;
  if (envRaw === undefined || !envRaw.trim()) return DEFAULT_MAX_CACHE_BYTES;
  const parsed = Number(envRaw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 256 * 1024 * 1024) {
    throw new FitnessError('INVALID_ARGUMENTS', 'FITNESS_SKELETON_CACHE_BYTES 必须是 0–268435456 的整数');
  }
  return parsed;
}

function extractBearer(request: HttpRequest): string {
  const header = request.headers['authorization'];
  const match = typeof header === 'string' ? /^Bearer ([A-Za-z0-9_-]{1,512})$/i.exec(header) : null;
  if (!match) throw new FitnessError('AUTH_UNAUTHENTICATED', '缺少有效的 Bearer 令牌');
  return match[1]!;
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  for (const part of trimmed.split(',')) {
    const candidate = part.trim().replace(/^W\//i, '');
    if (candidate === etag) return true;
  }
  return false;
}

function hasGifHeader(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 14
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46
    && bytes[3] === 0x38 && (bytes[4] === 0x39 || bytes[4] === 0x37) && bytes[5] === 0x61;
}

function overlayEtagForBytes(bytes: Uint8Array): string {
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  return `"ovl-${digest}-${OVERLAY_RENDER_VERSION}"`;
}

export class SkeletonPreviewPlugin extends Service implements FitnessSkeletonPreview {
  static provide = 'fitnessSkeletonPreview';
  static inject = ['fitnessDatabase', 'fitnessUserDataProtection'];

  private readonly maxCacheBytes: number;
  private readonly maxPendingOverlayBytes: number;
  private readonly pendingOverlayTtlMs: number;
  private readonly overlayTimeoutMs: number;
  private readonly python: string;
  private readonly pythonArgs: readonly string[];
  private readonly overlayWorkerPath: string;
  private readonly customRenderer: OverlayGifRenderer | undefined;

  private readonly gifCache = new Map<string, RenderedSkeletonGif>();
  private cacheBytes = 0;

  private readonly pendingOverlays = new Map<string, PendingOverlayEntry>();
  private pendingOverlayBytes = 0;

  private closed = false;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly children = new Set<ChildProcess>();

  constructor(ctx: Context, config: SkeletonPreviewConfig = {}) {
    super(ctx, 'fitnessSkeletonPreview');
    this.maxCacheBytes = resolveCacheLimit(config.maxCacheBytes);
    this.maxPendingOverlayBytes = config.maxPendingOverlayBytes ?? DEFAULT_MAX_PENDING_OVERLAY_BYTES;
    this.pendingOverlayTtlMs = config.pendingOverlayTtlMs ?? DEFAULT_PENDING_OVERLAY_TTL_MS;
    this.overlayTimeoutMs = config.overlayTimeoutMs ?? DEFAULT_OVERLAY_TIMEOUT_MS;
    this.python = config.python ?? process.env.FITNESS_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
    this.pythonArgs = config.pythonArgs ?? ['-X', 'utf8'];
    this.overlayWorkerPath = config.overlayWorkerPath
      ?? fileURLToPath(new URL('../../python/render_skeleton_gif.py', import.meta.url));
    this.customRenderer = config.renderOverlay;

    ctx.effect(() => async () => {
      this.closed = true;
      this.clearCache();
      this.clearPendingOverlays();
      for (const child of this.children) {
        try { child.kill(); } catch { /* ignore */ }
      }
      this.children.clear();
      await Promise.allSettled([...this.pending]);
    });

    // Register HTTP routes only when both the HTTP entry point and auth service are mounted.
    ctx.inject(['fitnessHttp', 'fitnessAuth'], sub => {
      const auth = sub.fitnessAuth;
      sub.effect(() => sub.fitnessHttp.register({
        method: 'PUT',
        path: '/api/workouts/{id}/pose-track',
        handler: request => this.handlePutTrack(auth, request),
      }));
      sub.effect(() => sub.fitnessHttp.register({
        method: 'GET',
        path: '/api/workouts/{id}/skeleton.gif',
        handler: request => this.handleGetGif(auth, request),
      }));
      sub.effect(() => sub.fitnessHttp.register({
        method: 'GET',
        path: '/api/workouts/{id}/pose-track',
        handler: request => this.handleGetTrack(auth, request),
      }));
    });
  }

  compact(poses: PoseSequence, motion: MotionAnalysis): PoseTrack {
    return compactPoseTrack(poses, motion);
  }

  encodeGif(track: PoseTrack): RenderedSkeletonGif {
    return encodeSkeletonGif(stripOverlayGifId(parsePoseTrack(track)));
  }

  async prepareVideoOverlayGif(
    videoPath: string,
    poses: PoseSequence,
    motion: MotionAnalysis,
  ): Promise<string | undefined> {
    if (this.closed || this.maxPendingOverlayBytes <= 0) return undefined;
    try {
      const rendered = this.customRenderer
        ? await this.customRenderer(videoPath, poses, motion)
        : await this.runOverlayWorker(videoPath, poses, motion);
      if (this.closed || !rendered) return undefined;
      if (!hasGifHeader(rendered.bytes) || rendered.bytes.byteLength > SKELETON_OVERLAY_GIF_MAX_BYTES) {
        return undefined;
      }
      if (rendered.bytes.byteLength > this.maxPendingOverlayBytes) return undefined;
      const overlayGifId = randomUUID().toLowerCase();
      this.putPendingOverlay(overlayGifId, Object.freeze({
        bytes: rendered.bytes,
        width: rendered.width,
        height: rendered.height,
        frameCount: rendered.frameCount,
        etag: rendered.etag || overlayEtagForBytes(rendered.bytes),
      }));
      return overlayGifId;
    } catch {
      // Non-fatal: callers seamlessly fall back to pure-TS stick-figure GIF rendering.
      return undefined;
    }
  }

  private runOverlayWorker(
    videoPath: string,
    poses: PoseSequence,
    motion: MotionAnalysis,
  ): Promise<RenderedSkeletonGif | undefined> {
    const segments = [
      ...motion.repetitions.map(r => ({
        kind: 'rep',
        startMs: Math.round(r.startMs),
        bottomMs: Math.round(r.bottomMs),
        endMs: Math.round(r.endMs),
      })),
      ...(motion.holds ?? []).map(h => ({
        kind: 'hold',
        startMs: Math.round(h.startMs),
        endMs: Math.round(h.endMs),
      })),
    ];
    const requestPayload = JSON.stringify({
      videoPath,
      rotationDegrees: poses.video.rotationDegrees,
      videoWidth: poses.video.width,
      videoHeight: poses.video.height,
      frames: poses.frames.map(f => ({
        frameIndex: f.frameIndex,
        timestampMs: f.timestampMs,
        keypoints: f.keypoints,
      })),
      segments,
      exercise: motion.exercise,
      maxEdge: 280,
      maxFrames: 48,
      maxBytes: SKELETON_OVERLAY_GIF_MAX_BYTES,
    });

    const child = spawn(this.python, [...this.pythonArgs, this.overlayWorkerPath], {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    this.children.add(child);

    const operation = new Promise<RenderedSkeletonGif | undefined>(resolve => {
      let stdout = '';
      let outBytes = 0;
      let settled = false;
      let aborted = false;

      const finish = (result: RenderedSkeletonGif | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.children.delete(child);
        resolve(result);
      };

      const timer = setTimeout(() => {
        aborted = true;
        try { child.kill(); } catch { /* ignore */ }
        finish(undefined);
      }, this.overlayTimeoutMs);

      child.stdout!.setEncoding('utf8');
      child.stderr!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => {
        outBytes += Buffer.byteLength(chunk, 'utf8');
        if (outBytes > MAX_WORKER_STDOUT_BYTES) {
          aborted = true;
          try { child.kill(); } catch { /* ignore */ }
          finish(undefined);
          return;
        }
        stdout += chunk;
      });
      child.stderr!.on('data', () => { /* drain stderr without logging keypoints/paths */ });
      child.stdin!.on('error', () => { /* ignore EPIPE if worker exits early */ });
      child.once('error', () => finish(undefined));
      child.once('close', code => {
        if (this.closed || aborted || code !== 0) return finish(undefined);
        try {
          const parsed = JSON.parse(stdout) as {
            width?: unknown;
            height?: unknown;
            frameCount?: unknown;
            bytes?: unknown;
            gifBase64?: unknown;
          };
          if (typeof parsed.width !== 'number' || !Number.isInteger(parsed.width)
            || typeof parsed.height !== 'number' || !Number.isInteger(parsed.height)
            || typeof parsed.frameCount !== 'number' || !Number.isInteger(parsed.frameCount)
            || typeof parsed.gifBase64 !== 'string') {
            return finish(undefined);
          }
          const raw = Buffer.from(parsed.gifBase64, 'base64');
          const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
          if (!hasGifHeader(bytes) || bytes.byteLength > SKELETON_OVERLAY_GIF_MAX_BYTES) {
            return finish(undefined);
          }
          finish(Object.freeze({
            bytes,
            width: parsed.width,
            height: parsed.height,
            frameCount: parsed.frameCount,
            etag: overlayEtagForBytes(bytes),
          }));
        } catch {
          finish(undefined);
        }
      });

      child.stdin!.end(requestPayload, 'utf8');
    });

    this.pending.add(operation);
    return operation.finally(() => { this.pending.delete(operation); });
  }

  private prunePendingOverlays(now = Date.now()): void {
    for (const [id, entry] of this.pendingOverlays.entries()) {
      if (entry.expiresAt <= now) {
        this.pendingOverlays.delete(id);
        this.pendingOverlayBytes -= entry.gif.bytes.byteLength;
      }
    }
  }

  private putPendingOverlay(id: string, gif: RenderedSkeletonGif): void {
    const now = Date.now();
    this.prunePendingOverlays(now);
    const existing = this.pendingOverlays.get(id);
    if (existing) {
      this.pendingOverlayBytes -= existing.gif.bytes.byteLength;
      this.pendingOverlays.delete(id);
    }
    while (this.pendingOverlayBytes + gif.bytes.byteLength > this.maxPendingOverlayBytes && this.pendingOverlays.size > 0) {
      const oldestKey = this.pendingOverlays.keys().next().value as string;
      const oldest = this.pendingOverlays.get(oldestKey)!;
      this.pendingOverlays.delete(oldestKey);
      this.pendingOverlayBytes -= oldest.gif.bytes.byteLength;
    }
    this.pendingOverlays.set(id, { gif, expiresAt: now + this.pendingOverlayTtlMs });
    this.pendingOverlayBytes += gif.bytes.byteLength;
  }

  private peekPendingOverlay(id: string): RenderedSkeletonGif | undefined {
    const now = Date.now();
    this.prunePendingOverlays(now);
    const entry = this.pendingOverlays.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.pendingOverlays.delete(id);
      this.pendingOverlayBytes -= entry.gif.bytes.byteLength;
      return undefined;
    }
    return entry.gif;
  }

  private consumePendingOverlay(id: string): void {
    const entry = this.pendingOverlays.get(id);
    if (!entry) return;
    this.pendingOverlays.delete(id);
    this.pendingOverlayBytes -= entry.gif.bytes.byteLength;
  }

  private clearPendingOverlays(): void {
    this.pendingOverlays.clear();
    this.pendingOverlayBytes = 0;
  }

  private run<T>(tenantId: string, action: (session: DatabaseSession) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new FitnessError('CANCELLED', '骨架预览插件已卸载'));
    const operation = this.ctx.fitnessDatabase.transaction(async session => {
      await session.query("SELECT set_config('fitness.tenant_id', $1, true)", [tenantId]);
      const tenant = await session.query('SELECT id FROM fitness_users.tenants WHERE id=$1', [tenantId]);
      if (!tenant.rowCount) throw new FitnessError('TENANT_NOT_FOUND', '租户不存在或不可访问');
      return action(session);
    });
    this.pending.add(operation);
    return operation.finally(() => { this.pending.delete(operation); });
  }

  private aadContext(owner: Owner, workoutId: string): readonly string[] {
    return ['pose-track', owner.tenantId, owner.userId, workoutId];
  }

  private overlayChunkAad(owner: Owner, workoutId: string, index: number, total: number): readonly string[] {
    return ['skeleton-gif', owner.tenantId, owner.userId, workoutId, String(index), String(total)];
  }

  private sealOverlayGif(owner: Owner, workoutId: string, gifBytes: Uint8Array): string {
    if (!hasGifHeader(gifBytes) || gifBytes.byteLength > SKELETON_OVERLAY_GIF_MAX_BYTES) {
      throw new FitnessError('DATA_PROTECTION_FAILED', '骨架动图体积或格式无效');
    }
    const total = Math.ceil(gifBytes.byteLength / GIF_CHUNK_RAW_BYTES);
    const sealedChunks: string[] = new Array(total);
    for (let i = 0; i < total; i++) {
      const start = i * GIF_CHUNK_RAW_BYTES;
      const end = Math.min(gifBytes.byteLength, start + GIF_CHUNK_RAW_BYTES);
      const chunkB64 = Buffer.from(gifBytes.subarray(start, end)).toString('base64url');
      sealedChunks[i] = this.ctx.fitnessUserDataProtection.seal(
        this.overlayChunkAad(owner, workoutId, i, total),
        chunkB64,
      );
    }
    return sealedChunks.join('\n');
  }

  private openOverlayGif(owner: Owner, workoutId: string, ciphertext: string, expectedBytes: number): Uint8Array {
    if (typeof ciphertext !== 'string' || !ciphertext) {
      throw new FitnessError('DATA_PROTECTION_FAILED', '骨架动图解密失败');
    }
    const sealedChunks = ciphertext.split('\n');
    if (sealedChunks.length < 1 || sealedChunks.length > MAX_GIF_CHUNKS) {
      throw new FitnessError('DATA_PROTECTION_FAILED', '骨架动图解密失败');
    }
    const decodedBuffers: Buffer[] = new Array(sealedChunks.length);
    for (let i = 0; i < sealedChunks.length; i++) {
      let chunkB64: string;
      try {
        chunkB64 = this.ctx.fitnessUserDataProtection.open(
          this.overlayChunkAad(owner, workoutId, i, sealedChunks.length),
          sealedChunks[i]!,
        );
      } catch {
        throw new FitnessError('DATA_PROTECTION_FAILED', '骨架动图解密失败');
      }
      decodedBuffers[i] = Buffer.from(chunkB64, 'base64url');
    }
    const merged = Buffer.concat(decodedBuffers);
    const bytes = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
    if (bytes.byteLength !== expectedBytes || !hasGifHeader(bytes)) {
      throw new FitnessError('DATA_PROTECTION_FAILED', '骨架动图完整性校验失败');
    }
    return bytes;
  }

  private openTrack(owner: Owner, workoutId: string, sealed: string): PoseTrack {
    let plaintext: string;
    try {
      plaintext = this.ctx.fitnessUserDataProtection.open(this.aadContext(owner, workoutId), sealed);
    } catch {
      throw new FitnessError('DATA_PROTECTION_FAILED', '骨架轨迹解密失败');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext);
    } catch {
      throw new FitnessError('DATA_PROTECTION_FAILED', '骨架轨迹解密失败');
    }
    try {
      return stripOverlayGifId(parsePoseTrack(parsed));
    } catch {
      throw new FitnessError('DATA_PROTECTION_FAILED', '骨架轨迹格式校验失败');
    }
  }

  private cachePrefix(owner: Owner, workoutId: string): string {
    return `${owner.tenantId}:${owner.userId}:${workoutId}:`;
  }

  private cacheKey(owner: Owner, workoutId: string, discriminator: string): string {
    return `${this.cachePrefix(owner, workoutId)}${discriminator}`;
  }

  private getCached(key: string): RenderedSkeletonGif | undefined {
    const hit = this.gifCache.get(key);
    if (!hit) return undefined;
    this.gifCache.delete(key);
    this.gifCache.set(key, hit);
    return hit;
  }

  private putCached(key: string, gif: RenderedSkeletonGif): void {
    if (this.maxCacheBytes === 0 || gif.bytes.byteLength > this.maxCacheBytes) return;
    const existing = this.gifCache.get(key);
    if (existing) {
      this.cacheBytes -= existing.bytes.byteLength;
      this.gifCache.delete(key);
    }
    while (this.cacheBytes + gif.bytes.byteLength > this.maxCacheBytes && this.gifCache.size > 0) {
      const oldestKey = this.gifCache.keys().next().value as string;
      const oldest = this.gifCache.get(oldestKey)!;
      this.gifCache.delete(oldestKey);
      this.cacheBytes -= oldest.bytes.byteLength;
    }
    this.gifCache.set(key, gif);
    this.cacheBytes += gif.bytes.byteLength;
  }

  private invalidateOwnerWorkout(owner: Owner, workoutId: string): void {
    const prefix = this.cachePrefix(owner, workoutId);
    for (const [key, value] of this.gifCache.entries()) {
      if (key.startsWith(prefix)) {
        this.gifCache.delete(key);
        this.cacheBytes -= value.bytes.byteLength;
      }
    }
  }

  private clearCache(): void {
    this.gifCache.clear();
    this.cacheBytes = 0;
  }

  async save(principal: AuthPrincipal, workoutId: string, value: unknown): Promise<PoseTrackReceipt> {
    const owner = ownerOf(principal);
    const id = parseUuid(workoutId, 'workoutId');
    const parsed = parsePoseTrack(value);
    const overlayGifId = parsed.overlayGifId;
    const track = stripOverlayGifId(parsed);
    const canonical = JSON.stringify(track);
    const bytes = Buffer.byteLength(canonical, 'utf8');
    if (bytes > POSE_TRACK_MAX_BYTES) {
      throw new FitnessError('POSE_TRACK_TOO_LARGE', `骨架轨迹超过 ${POSE_TRACK_MAX_BYTES} 字节上限`);
    }
    const contentSha256 = createHash('sha256')
      .update(`${owner.tenantId}:${owner.userId}:${id}:${canonical}`)
      .digest('hex');
    const sealed = this.ctx.fitnessUserDataProtection.seal(this.aadContext(owner, id), canonical);

    const pendingOverlay = overlayGifId ? this.peekPendingOverlay(overlayGifId) : undefined;
    const sealedOverlay = pendingOverlay ? this.sealOverlayGif(owner, id, pendingOverlay.bytes) : undefined;

    try {
      const row = await this.run(owner.tenantId, async session => {
        // Enforce workout ownership inside the same tenant-scoped RLS transaction.
        const owned = await session.query(
          'SELECT id FROM fitness_users.workout_records WHERE tenant_id=$1 AND user_id=$2 AND id=$3',
          [owner.tenantId, owner.userId, id],
        );
        if (!owned.rowCount) throw new FitnessError('WORKOUT_NOT_FOUND', '运动历史不存在');

        const result = await session.query<UpsertRow>(
          `INSERT INTO fitness_users.workout_pose_tracks
            (tenant_id, workout_id, user_id, schema_version, frame_count, fps, payload_bytes, content_sha256, sealed_track, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp())
           ON CONFLICT (tenant_id, workout_id) DO UPDATE SET
             schema_version = EXCLUDED.schema_version,
             frame_count = EXCLUDED.frame_count,
             fps = EXCLUDED.fps,
             payload_bytes = EXCLUDED.payload_bytes,
             content_sha256 = EXCLUDED.content_sha256,
             sealed_track = EXCLUDED.sealed_track,
             updated_at = clock_timestamp()
           WHERE fitness_users.workout_pose_tracks.user_id = EXCLUDED.user_id
           RETURNING updated_at`,
          [owner.tenantId, id, owner.userId, track.schemaVersion, track.frames.length, track.fps, bytes, contentSha256, sealed],
        );
        const saved = result.rows[0];
        if (!saved) throw new FitnessError('WORKOUT_NOT_FOUND', '运动历史不存在');

        if (pendingOverlay && sealedOverlay !== undefined) {
          await session.query(
            `INSERT INTO fitness_users.workout_skeleton_gifs
              (tenant_id, workout_id, user_id, gif_ciphertext, gif_bytes, width, height, frame_count, etag, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp())
             ON CONFLICT (tenant_id, workout_id) DO UPDATE SET
               gif_ciphertext = EXCLUDED.gif_ciphertext,
               gif_bytes = EXCLUDED.gif_bytes,
               width = EXCLUDED.width,
               height = EXCLUDED.height,
               frame_count = EXCLUDED.frame_count,
               etag = EXCLUDED.etag,
               updated_at = clock_timestamp()
             WHERE fitness_users.workout_skeleton_gifs.user_id = EXCLUDED.user_id`,
            [
              owner.tenantId, id, owner.userId, sealedOverlay,
              pendingOverlay.bytes.byteLength, pendingOverlay.width, pendingOverlay.height,
              pendingOverlay.frameCount, pendingOverlay.etag,
            ],
          );
        }
        return saved;
      });

      if (overlayGifId && pendingOverlay) {
        this.consumePendingOverlay(overlayGifId);
      }
      this.invalidateOwnerWorkout(owner, id);
      return Object.freeze({
        schemaVersion: '1.0' as const,
        workoutId: id,
        frames: track.frames.length,
        fps: track.fps,
        bytes,
        updatedAt: iso(row.updated_at),
      });
    } catch (error) {
      if (error instanceof DatabaseQueryError && error.sqlState !== undefined && /^(22|23)/.test(error.sqlState)) {
        throw new FitnessError('POSE_TRACK_INVALID', '骨架轨迹违反数据库约束');
      }
      throw error;
    }
  }

  private async fetchOverlayRow(owner: Owner, workoutId: string): Promise<OverlayGifRow | undefined> {
    const result = await this.run(owner.tenantId, session => session.query<OverlayGifRow>(
      `SELECT gif_ciphertext, gif_bytes, width, height, frame_count, etag
       FROM fitness_users.workout_skeleton_gifs
       WHERE tenant_id=$1 AND user_id=$2 AND workout_id=$3`,
      [owner.tenantId, owner.userId, workoutId],
    ));
    return result.rows[0];
  }

  private async fetchTrackRow(owner: Owner, workoutId: string): Promise<TrackRow> {
    const result = await this.run(owner.tenantId, session => session.query<TrackRow>(
      `SELECT content_sha256, sealed_track FROM fitness_users.workout_pose_tracks
       WHERE tenant_id=$1 AND user_id=$2 AND workout_id=$3`,
      [owner.tenantId, owner.userId, workoutId],
    ));
    const row = result.rows[0];
    if (!row) throw new FitnessError('POSE_TRACK_NOT_FOUND', '该运动记录没有骨架预览轨迹');
    return row;
  }

  async get(principal: AuthPrincipal, workoutId: string): Promise<PoseTrack> {
    const owner = ownerOf(principal);
    const id = parseUuid(workoutId, 'workoutId');
    const row = await this.fetchTrackRow(owner, id);
    return this.openTrack(owner, id, row.sealed_track);
  }

  private renderOverlayRow(owner: Owner, workoutId: string, row: OverlayGifRow): RenderedSkeletonGif {
    const key = this.cacheKey(owner, workoutId, `ovl:${row.etag}`);
    const cached = this.getCached(key);
    if (cached) return cached;
    const bytes = this.openOverlayGif(owner, workoutId, row.gif_ciphertext, row.gif_bytes);
    const result: RenderedSkeletonGif = Object.freeze({
      bytes,
      width: row.width,
      height: row.height,
      frameCount: row.frame_count,
      etag: row.etag,
    });
    this.putCached(key, result);
    return result;
  }

  private renderTrackRow(owner: Owner, workoutId: string, row: TrackRow): RenderedSkeletonGif {
    const key = this.cacheKey(owner, workoutId, `trk:${row.content_sha256}`);
    const cached = this.getCached(key);
    if (cached) return cached;
    const track = this.openTrack(owner, workoutId, row.sealed_track);
    const encoded = encodeSkeletonGif(track);
    const etag = skeletonEtagForHash(row.content_sha256);
    const result: RenderedSkeletonGif = Object.freeze({
      bytes: encoded.bytes,
      width: encoded.width,
      height: encoded.height,
      frameCount: encoded.frameCount,
      etag,
    });
    this.putCached(key, result);
    return result;
  }

  async renderGif(principal: AuthPrincipal, workoutId: string): Promise<RenderedSkeletonGif> {
    const owner = ownerOf(principal);
    const id = parseUuid(workoutId, 'workoutId');
    const overlayRow = await this.fetchOverlayRow(owner, id);
    if (overlayRow) return this.renderOverlayRow(owner, id, overlayRow);
    const trackRow = await this.fetchTrackRow(owner, id);
    return this.renderTrackRow(owner, id, trackRow);
  }

  private async authenticate(auth: FitnessAuth, request: HttpRequest): Promise<AuthPrincipal> {
    const token = extractBearer(request);
    return await auth.authenticate(token);
  }

  private async handlePutTrack(auth: FitnessAuth, request: HttpRequest): Promise<HttpResponse> {
    const principal = await this.authenticate(auth, request);
    const workoutId = parseUuid(request.params['id'] ?? '', 'id');
    if (Buffer.byteLength(request.body, 'utf8') > MAX_RAW_BODY_BYTES) {
      throw new FitnessError('POSE_TRACK_TOO_LARGE', '骨架轨迹请求体超过上限');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(request.body);
    } catch {
      throw new FitnessError('INVALID_ARGUMENTS', '请求体必须是合法 JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new FitnessError('POSE_TRACK_INVALID', 'poseTrack 必须是 JSON 对象');
    }
    const raw = parsed as Record<string, unknown>;
    for (const forbidden of ['tenantId', 'userId', 'actorId', 'verified', 'principal'] as const) {
      if (forbidden in raw) {
        throw new FitnessError('INVALID_ARGUMENTS', `请求体不得包含身份字段：${forbidden}`);
      }
    }
    const receipt = await this.save(principal, workoutId, raw);
    return jsonResponse(200, receipt);
  }

  private async handleGetGif(auth: FitnessAuth, request: HttpRequest): Promise<HttpResponse> {
    const principal = await this.authenticate(auth, request);
    const owner = ownerOf(principal);
    const workoutId = parseUuid(request.params['id'] ?? '', 'id');

    // Prefer stored video-overlay GIF when present; seamlessly fall back to stick-figure GIF.
    const overlayRow = await this.fetchOverlayRow(owner, workoutId);
    if (overlayRow) {
      if (matchesIfNoneMatch(request.headers['if-none-match'], overlayRow.etag)) {
        return {
          status: 304,
          headers: { etag: overlayRow.etag, 'cache-control': CACHE_CONTROL_PRIVATE },
          body: '',
        };
      }
      const gif = this.renderOverlayRow(owner, workoutId, overlayRow);
      return {
        status: 200,
        headers: {
          'content-type': 'image/gif',
          'cache-control': CACHE_CONTROL_PRIVATE,
          etag: gif.etag,
        },
        body: gif.bytes,
      };
    }

    const row = await this.fetchTrackRow(owner, workoutId);
    const etag = skeletonEtagForHash(row.content_sha256);
    if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
      return {
        status: 304,
        headers: { etag, 'cache-control': CACHE_CONTROL_PRIVATE },
        body: '',
      };
    }
    const gif = this.renderTrackRow(owner, workoutId, row);
    return {
      status: 200,
      headers: {
        'content-type': 'image/gif',
        'cache-control': CACHE_CONTROL_PRIVATE,
        etag: gif.etag,
      },
      body: gif.bytes,
    };
  }

  private async handleGetTrack(auth: FitnessAuth, request: HttpRequest): Promise<HttpResponse> {
    const principal = await this.authenticate(auth, request);
    const owner = ownerOf(principal);
    const workoutId = parseUuid(request.params['id'] ?? '', 'id');
    const row = await this.fetchTrackRow(owner, workoutId);
    const etag = `"track-${row.content_sha256.slice(0, 16)}-v1"`;
    if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
      return {
        status: 304,
        headers: { etag, 'cache-control': CACHE_CONTROL_PRIVATE },
        body: '',
      };
    }
    const track = this.openTrack(owner, workoutId, row.sealed_track);
    return {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': CACHE_CONTROL_PRIVATE,
        etag,
      },
      body: JSON.stringify(track),
    };
  }
}
