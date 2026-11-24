# 骨架预览动图与 Android 应用内更新契约

本文档记录两个独立 Cordis 插件的公开契约、存储边界、安全约束与实测体积：

1. **`SkeletonPreviewPlugin`**（服务名 `fitnessSkeletonPreview`，`src/plugins/skeleton-preview.ts`）
2. **`AppUpdatePlugin`**（服务名 `fitnessAppUpdates`，`src/plugins/app-update.ts`）

两者均通过共享 HTTP 入口的 `fitnessHttp.register(...)` 贡献路由，不改动 `src/runtime.ts`，消费方仅依赖 `src/skeleton-contracts.ts` 与 `src/app-update-contracts.ts`。

---

## 一、骨架预览插件（`fitnessSkeletonPreview`）

### 存储原则

- **不落盘原视频。**支持两种互补的骨架预览路径，共享同一对外 HTTP 契约：
  1. **原视频叠加骨架 GIF89a**（首选）：在 `POST /api/assessments` 分析期间（原视频尚在暂存区时）通过 `python/render_skeleton_gif.py`（复用 `FITNESS_PYTHON` + `cv2` + `PIL.Image`）将最多 48 帧抽样画面缩放到最长边 280px、叠加带深色描边的抗锯齿骨架与底部相位进度条，输出自适配 96 色循环 GIF89a（硬上限 `1,800,000` 字节，超限自动降档分辨率/色数/帧数）。渲染结果先暂存在插件自持的有界待认领 LRU 内存缓存中（默认上限 `32 MiB`、TTL `30 分钟`、插件卸载即清空），通过 `poseTrack.overlayGifId`（一次性 UUID）回传客户端；客户端调用 `PUT /api/workouts/{id}/pose-track` 时被一次性认领，经 `fitnessUserDataProtection` 按 48 KB 分片加密（AAD 绑定 `['skeleton-gif', tenantId, userId, workoutId, chunkIndex, totalChunks]`）写入 `fitness_users.workout_skeleton_gifs`（迁移 `006-skeleton-gifs.sql`）。
  2. **紧凑量化 `PoseTrack` + 纯 TS 骨架动图回退**：每条训练记录仍在 `fitness_users.workout_pose_tracks`（迁移 `005-pose-tracks.sql`）中保存一份加密 `PoseTrack`（剥离瞬态 `overlayGifId`）。当记录未关联原视频叠加 GIF（如历史旧记录或运行环境未安装 Python/Pillow）时，`GET /api/workouts/{id}/skeleton.gif` 无缝回退至纯 TypeScript GIF89a 编码器（`src/skeleton-gif.ts`，零新增 npm 依赖）按需渲染，并通过插件自持的有界内存 LRU 缓存（默认 `16 MiB`，可通过 `FITNESS_SKELETON_CACHE_BYTES` 调整或置 `0` 禁用，插件卸载时自动清空）避免重复解密/编码。

### 端到端链路

1. `POST /api/assessments` 保持全部既有字段不变，附带紧凑 `poseTrack`；当原视频叠加 GIF 渲染成功时附带可选 `poseTrack.overlayGifId`（渲染失败非致命，省略该字段并无缝回退）。
2. 客户端调用 `POST /api/workouts` 保存训练记录获得 `workoutId` 后，再调用受认证的 `PUT /api/workouts/{id}/pose-track` 上传 `poseTrack`（幂等 upsert；上传失败不影响训练记录本身；携带有效 `overlayGifId` 时同步消费并加密落库 `workout_skeleton_gifs`）。
3. 客户端在训练记录详情页请求 `GET /api/workouts/{id}/skeleton.gif`（携带 `Authorization: Bearer <token>`）：
   - 优先返回 `workout_skeleton_gifs` 中解密的原视频叠加 GIF（`ETag: "ovl-<16hex>-v1"`）；否则无缝回退至 `workout_pose_tracks` 按需渲染的纯骨架 GIF（`ETag: "skel-<16hex>-v1"`）。两者均返回 `200 image/gif`、`Cache-Control: private, max-age=86400`，支持 `If-None-Match` 返回 `304 Not Modified`。
   - 历史旧记录（无轨迹）或非本人记录：统一返回 `404 POSE_TRACK_NOT_FOUND`，不泄露记录是否存在。
   - 另提供受认证的 `GET /api/workouts/{id}/pose-track` 返回解密后的 `PoseTrack` JSON（不含瞬态 `overlayGifId`）。

### `PoseTrack` 契约（`schemaVersion: '1.0'`）

- `coordinateSpace`: `'normalized'`（相对旋转后视频帧 `width × height` 的 `0..1` 归一化坐标）
- `width`、`height`: 旋转后源视频帧宽高（像素，用于保持纵横比）
- `fps`: 降采样后的有效帧率（`0 < fps ≤ 10`）
- `coordScale`: `1000`（`x, y ∈ [0, 1000]` 整数，精度 0.1%，在 320px 动图上为 0.32px 亚像素精度）
- `confScale`: `100`（逐点置信度 `c ∈ [0, 100]` 整数）
- `modelId`、`modelSha256`、`motionPolicy`: 完整可追踪标识
- `segments`: 重复段（`kind: 'rep'`，含 `startMs`/`bottomMs`/`endMs`）与静态保持段（`kind: 'hold'`，含 `startMs`/`endMs`），最多 200 段
- `frames`: `1..150` 帧，每帧含严格递增的 `timestampMs` 与 51 个整数 `keypoints`（按 `KEYPOINT_NAMES` 顺序展开 17 个 COCO 关键点 `[x, y, c]`）
- 体积硬上限：`57,344` 字节（56 KiB，为 `UserDataProtectionPlugin` 64 KiB 明文上限留足余量）；超限返回 `413 POSE_TRACK_TOO_LARGE`。

### 实测体积（`src/skeleton-gif.ts` 纯 TS 16 色 4-bit LZW + 脏矩形增量编码）

| 场景 | 降采样帧数 / 帧率 | `PoseTrack` 明文 JSON | 加密信封（入库体积） | 按需渲染 GIF89a 体积（尺寸） |
| --- | --- | ---: | ---: | ---: |
| 短深蹲（23 帧 @ 10fps） | 13 帧 / 10 fps | 3,283 B (3.2 KB) | 4,424 B (4.3 KB) | 10,449 B (10.2 KB, 320×320) |
| 竖屏跳绳 10 次（80 帧 @ 10fps） | 80 帧 / 10 fps | 17,520 B (17.1 KB) | 23,406 B (22.9 KB) | 91,743 B (89.6 KB, 180×320) |
| 横屏平板支撑 10 秒（100 帧 @ 10fps） | 100 帧 / 10 fps | 21,335 B (20.8 KB) | 28,493 B (27.8 KB) | 6,640 B (6.5 KB, 320×180) |
| 长平板 30 秒（600 帧 @ 20fps 降采样） | 121 帧 / 4.01 fps | 27,390 B (26.7 KB) | 36,566 B (35.7 KB) | 8,350 B (8.2 KB, 320×320) |

### 安全、加密与租户隔离

- 迁移 `005-pose-tracks.sql` 创建 `fitness_users.workout_pose_tracks`，迁移 `006-skeleton-gifs.sql` 创建 `fitness_users.workout_skeleton_gifs`：
  - 两表均以 `(tenant_id, workout_id)` 为主键，并带复合外键 `(tenant_id, workout_id) REFERENCES fitness_users.workout_records(tenant_id, id) ON DELETE CASCADE`（删除训练记录自动级联清理轨迹与动图）。
  - 均启用 `ENABLE ROW LEVEL SECURITY` 与 `FORCE ROW LEVEL SECURITY`，并在 `src/user-migrations.ts` 的 `assertUserDatabase` 中将强制 RLS 检查表数更新为 13 张。
- 载荷均经 `fitnessUserDataProtection` 加密（`PoseTrack` AAD 为 `['pose-track', tenantId, userId, workoutId]`；原视频叠加 GIF 按 48 KB 分片加密，每片 AAD 为 `['skeleton-gif', tenantId, userId, workoutId, chunkIndex, totalChunks]`）；跨记录置换或交换分片必然解密失败。
- 日志与错误响应绝不输出明文关键点、原始轨迹或动图载荷。

---

## 二、Android 应用内更新发现插件（`fitnessAppUpdates`）

### 路由与契约

- **`GET /api/app/android/latest`**（公开路由，无需鉴权，响应头 `Cache-Control: no-cache`）
- 可选查询参数：`?currentVersionCode=<正整数>`；传入后响应附加布尔字段 `updateAvailable`（`versionCode > currentVersionCode`）。未知或非法查询参数返回 `400 INVALID_ARGUMENTS`。
- 配置环境变量：`FITNESS_APP_RELEASES_FILE`（指向服务端本地 JSON 清单文件）：
  - 未配置：返回 `503 APP_UPDATE_UNAVAILABLE`
  - 文件不存在：返回 `404 APP_UPDATE_NOT_FOUND`
  - JSON 非法或字段不合规范：返回 `503 APP_UPDATE_INVALID`（不泄漏本机文件路径）
- 按文件 `(mtimeMs, size)` 缓存并自动热重载，更新清单文件无需重启后端服务。

### 发布清单 JSON 格式示例

```json
{
  "schemaVersion": "1.0",
  "versionCode": 10,
  "versionName": "1.4.4",
  "minSupportedVersionCode": 1,
  "apkUrl": "https://cdn.example.com/releases/tishineng-v1.4.4-release.apk",
  "sha256": "9d120d6351248b7e095fb1ee0f705a988d17a4ddbd7dbbb3bb1558b63d542cea",
  "bytes": 1891390,
  "releaseNotes": [
    "支持 HTTP Range 断点续传与网络波动自动重连，解决下载卡住不动问题",
    "修复点击取消下载后界面卡死的问题，取消时自动保留已下载进度"
  ],
  "publishedAt": "2026-11-21T12:41:21.813Z",
  "mandatory": false
}
```

校验规则：
- 仅接受声明字段（严格拒绝未知键）。
- `apkUrl` **仅允许 `https:` 协议**，拒绝 `http:`、内嵌凭据及非法 URL。
- `minSupportedVersionCode` 必须在 `1..versionCode` 范围内。
- `sha256` 必须为 64 位十六进制串（响应归一化为小写）；`bytes` 必须为正整数；`publishedAt` 必须为带时区的 ISO 8601 时间。

### 发布与 CDN 分发工作流

后端本身只负责提供 `GET /api/app/android/latest` 清单发现接口，不托管 APK 文件，也不耦合客户端构建环境。当前生产采用「**客户端源码私有托管 + 本机签名构建 + COS CDN 主分发 + 本仓库 GitHub Releases 公开归档 + 服务端清单原子热重载**」链路：

1. **仓库与公开边界**
   - Android 客户端源码独立私密托管，**不放入本公开仓库**，也**不通过本公开仓库的 GitHub Actions 拉取私有客户端源码**（避免公开构建日志与凭据泄露风险）。
   - 本仓库的 **GitHub Releases**（Tag 约定 `app-v<versionName>`，例如 `app-v1.4.4`）仅作为公开安装包发布与版本归档渠道，附带版本化 APK 与 `SHA256SUMS.txt` 校验文件。
2. **端到端发布步骤**
   - 在客户端工程递增 `versionCode` 与 `versionName`，于本机执行 Gradle `assembleRelease` 生成签名安装包。
   - 将 APK 上传至对象存储与自定义 HTTPS CDN（路径 `releases/tishineng-v<versionName>-release.apk`，响应头 `Cache-Control: public, max-age=31536000, immutable`，支持 `Accept-Ranges: bytes`），并从公网 CDN 回源拉取验证文件体积与 SHA-256。
   - 按上述 `schemaVersion: "1.0"` 契约生成并严格校验发布清单 JSON。
   - 同步创建或更新 `Acidmoon/Fitness-ai` 对应 `app-v<versionName>` 的 GitHub Release（说明中同时给出国内 CDN 直链与 GitHub Release 备用附件）。
   - 通过临时文件写入 + `mv` 原子替换服务端 `FITNESS_APP_RELEASES_FILE`；`AppUpdatePlugin` 按 `(mtimeMs, size)` 自动热重载，无需重启后端进程，随后回查 `GET /api/app/android/latest` 确认线上返回与本次发布的 `versionCode`、`versionName`、`sha256`、`bytes`、`apkUrl` 完全一致。
3. **更新边界与运维约束**
   - 原生 Android 客户端走「应用内检查更新 → HTTPS Range 断点续传下载 → 体积与 SHA-256 严格校验 → 系统安装器安装」的整包更新流程，不涉及免安装静默替换原生代码。
   - **不可变 CDN 缓存保护**：由于版本化 APK 启用了长期 `immutable` 缓存，严禁使用不同哈希的新包覆盖已发布的同名对象；每次重新出包必须递增 `versionCode` 与 `versionName`。
   - **原子替换清单**：更新服务端清单必须先写同目录临时文件再 `mv` 覆盖，防止并发请求读到截断 JSON 触发 `503 APP_UPDATE_INVALID`。
   - **密钥隔离**：签名 keystore、对象存储凭证与服务器部署路径仅保留在本地/服务端忽略文件与环境变量中，绝不写入仓库源码、提交历史或公开 Release 说明。
