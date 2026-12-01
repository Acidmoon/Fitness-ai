# Fitness AI

基于 Cordis 的全插件化运动评价 MVP，现支持两条入口：

```text
运动记录 JSON → 输入校验 → 评分 → 建议 → JSON 输出
本地视频 → 文件接收 → MoveNet 骨架识别 → 动作分析 → 输入校验 → 评分 → 建议 → JSON 输出
```

运行时只负责插件装载与生命周期。骨架识别、动作分析、评分、建议、文件入口和证据保存分别由插件提供。当前支持 **22 种校园高频自重、热身与体测动作** 的结构化视频分析与未标定演示质量评分，全部规则集中在声明式规则表 [campus-rules.json](src/data/motion-rules/campus-rules.json)：

- **校园体测（8 项）**：`squat`（徒手深蹲）、`push-up`（标准俯卧撑）、`knee-push-up`（跪姿俯卧撑）、`sit-up`（仰卧起坐）、`pull-up`（引体向上）、`jump-rope`（跳绳）、`sit-and-reach`（坐位体前屈）、`balance`（单脚站立平衡测试，目标单位秒）。
- **热身与有氧激活（6 项）**：`jumping-jack`（开合跳）、`high-knees`（原地高抬腿）、`butt-kicks`（后踢腿跑）、`arm-circles`（手臂绕环）、`lunge`（弓步蹲）、`mountain-climber`（登山跑）。
- **自重力量与核心（8 项）**：`crunch`（卷腹）、`plank`（平板支撑，秒）、`side-plank`（侧平板支撑，秒）、`glute-bridge`（徒手臀桥）、`leg-raise`（地面仰卧举腿）、`wall-sit`（靠墙静蹲，秒）、`jump-squat`（徒手深蹲跳）、`superman`（超人式背伸展）。

动作库插件现已收窄为 **167 项校园自重、热身与体测精选离线目录**（从固定版本社区目录 [free-exercise-db](https://github.com/yuhonas/free-exercise-db) 筛选出的 159 项纯自重/热身/拉伸/单双杠/跳绳条目，剔除全部哑铃、杠铃、绳索、固定器械、举重与力量举条目 + 8 项项目自定义校园条目），全部条目具备完整离线中文本地化并支持调用方目标完成度评分；其中 22 项关联结构化启发式质量规则，其余 145 项明确返回质量标准尚不可用。社区目录与项目演示规则均不是官方体测评分标准。来源比较、许可与完整接口见 [动作库说明](docs/exercise-library.md)。

## 动作目录与评分标准

```sh
pnpm start exercises manifest
pnpm start exercises list --query squat --limit 10
pnpm start exercises list --category strength --equipment "body only" --muscle quadriceps
pnpm start exercises show Bodyweight_Squat
pnpm start exercises standard squat
pnpm start exercises score-goal examples/exercise-goal.json
```

最后一条输出目标完成度 **80 / 100**，`scoreKind` 为 `goal-completion`，`techniqueScore` 为空。此分数只表示所报告的 8 次占目标 10 次的比例。目标与观测可以使用次、秒或米，同一请求单位相同，由调用方选择适合训练方案的单位；不会把动作目录当成已经支持全部 167 项视频分析。

其他插件声明 `static inject = ['fitnessExercises']` 后，可调用 `manifest()`、`list(query)`、`get(idOrAlias)`、`getStandard(idOrAlias)` 和 `scoreGoal(value)`。服务契约见 [exercise-contracts.ts](src/exercise-contracts.ts)，跨端请求标准见 [exercise-goal.schema.json](schemas/exercise-goal.schema.json)，完整输入示例见 [exercise-goal.json](examples/exercise-goal.json)。22 项校园动作的别名、推荐机位、原语参数、评分权重与建议文案统一定义在 [campus-rules.json](src/data/motion-rules/campus-rules.json)，由 [motion-rules.ts](src/motion-rules.ts) 启动校验加载。

目录固定提交和 SHA-256，启动时不联网。精选后的 159 项上游条目中，`Side_Bridge`、`Side_Jackknife` 缺少上游步骤，输出保留原文并标记 `missing`。媒体权利尚未核实，本次仅保留固定提交的图片引用并标记 `mediaRights: "unverified"`，不打包图片文件。

## 运行 JSON 示例

需要 Node.js **24 或以上**、pnpm **11.7.0**。Cordis 固定为 `4.0.0-rc.11`。

```sh
pnpm install --frozen-lockfile
pnpm demo
pnpm start examples/squat-session.json
pnpm start --help
```

JSON 示例仍输出 **78.81 / 100** 分。直接执行 `node src/main.ts examples/squat-session.json` 可以获得纯 JSON 标准输出。成功退出码为 `0`，失败时标准错误输出包含错误码，退出码为 `1`。

## 用户数据库插件

后端由多个能力插件组合，用户存储通过独立的 PostgreSQL、数据加密、用户管理三个插件提供，运动历史的写入与查询由第四个插件提供。支持租户隔离、加密资料与登录身份、状态管理、版本控制、幂等写入、审计、事务 outbox 和在线资料删除；不依赖视频分析插件。

默认不启用用户库。按 [用户数据库部署说明](docs/user-database.md) 配置独立迁移/运行账号、TLS 和密钥，显式迁移、授权及创建租户后，可设置 `FITNESS_USERS_ENABLED=true` 加入应用，也可单独装配 [userDatabasePlugins](src/user-app.ts)。配置字段见 [.env.example](.env.example)，服务契约见 [user-contracts.ts](src/user-contracts.ts)。

```sh
pnpm users:db --help
pnpm users:db migrate
pnpm users:db grant <运行角色>
pnpm users:db key-init
pnpm users:db tenant-create <租户UUID> <名称>
pnpm users:db check
```

迁移步骤使用 `FITNESS_DATABASE_MIGRATION_URL`，普通业务只使用 `FITNESS_DATABASE_URL`。程序不自动加载 `.env`，可由部署系统注入环境或用 `node --env-file=.env src/user-db-main.ts ...`。数据库插件只提供可信后端服务接口，不承担登录、Token 或授权策略；登录、会话与令牌由独立的认证插件承担，见下文「账号与会话」。

升级现有库时顺序必须是 `migrate` → `grant <运行角色>` → `check`。**漏掉 `grant` 时 `check` 报的是 `DATABASE_ROLE_UNSAFE`「用户表的租户隔离配置不完整」，而不是「缺表权限」**：按字面排查容易误判成 RLS 配错，实际只是运行角色还没拿到新表的 DML 权限。`check` 校验全部十张用户表的强制 RLS，任何一张被手工 `NO FORCE ROW LEVEL SECURITY` 都会启动失败，不会静默降级安全配置。

## 视频入口

模型已放在 [models/movenet_lightning_fp16.tflite](models/movenet_lightning_fp16.tflite)，接口和指纹见 [模型说明](models/README.md)。原有后端只作为模型和测试环境的来源，识别插件不导入旧后端代码。

Python 依赖见 [python/requirements.txt](python/requirements.txt)。本机已使用 Python 3.13、LiteRT 2.2.0、NumPy 2.4.6、OpenCV Headless 5.0.0.93 完成测试。可使用已有的兼容环境，也可创建独立环境：

```powershell
# 使用 Python 3.13 创建环境；将 python 替换为本机对应解释器也可以
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r python/requirements.txt
$env:FITNESS_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path

pnpm start video "C:\videos\squat.mp4" --exercise squat --target 5 --artifacts artifacts/squat-run-001
pnpm start video "C:\videos\push-up.mp4" --exercise push-up --target 5
```

配置与选项：

- `FITNESS_PYTHON`：执行识别工作者的 Python 可执行文件；未设置时使用 `python`（Windows）或 `python3`。
- `FITNESS_MOVENET_MODEL`：可选模型路径；默认使用项目自带模型。当前适配器要求相同的 Lightning 张量接口。
- `--exercise`、`--target`：必填。`--exercise` 取 [campus-rules.json](src/data/motion-rules/campus-rules.json) 中声明的 22 项校园动作之一；`--target` 对周期/振荡/前屈动作是目标次数，对 `plank`/`side-plank`/`balance`/`wall-sit` 四项静态保持动作是目标保持秒数；目标不是人工标注的真实次数或体测合格线。
- `--sample-fps`：默认 10，允许 1–30；动作分析建议使用 10 或以上。低频采样可能无法满足动作连续性要求。
- `--session`：可选会话标识；默认生成 UUID。
- `--artifacts`：可选的**新目录**，保存中间证据，拒绝覆盖同名文件。

文件接收插件当前接收本地路径并校验文件，不复制或修改原视频。网络上传尚未实现；后续上传插件可以把落盘视频作为同一文件契约交给识别插件。

骨架识别通过独立 Python 子进程异步运行，每个任务加载一次模型，默认超时 120 秒，最多同时运行两个任务。插件卸载会终止在途识别并等待进程退出。视频预算为 180 秒、5400 个采样帧、16 兆像素以内；损坏解码和超预算会明确失败，不截断后继续评分。

## 骨架和动作证据

指定 `--artifacts` 后，按阶段保存：

| 文件 | 内容 |
| --- | --- |
| `poses.json` | 每帧 17 个关键点、原视频像素坐标、置信度、帧索引和时间戳，以及旋转、裁剪区域、模型 SHA-256、预处理版本和推理耗时 |
| `motion.json` | 使用的身体侧、有效帧、排除帧、关节角时序、动作周期起止与最低点、规则版本和警告 |
| `workout.json` | 提供给既有评分契约的规范化记录 |
| `assessment.json` | 评分、分项依据和建议 |

无完整周期时，保留前两份证据并返回 `INSUFFICIENT_DATA`。有周期但全部低于评分置信度门槛时，会额外保留运动记录，不生成评分文件。

[vision-contracts.ts](src/vision-contracts.ts) 定义骨架与运动服务契约。骨架使用 `schemaVersion: "1.0"`、`coordinateSpace: "image-pixels"`，x 向右、y 向下，左右指人体自身左右。每帧按 COCO/MoveNet 顺序包含 17 个带名称的关键点，每个点为 `{ name, x, y, confidence }`。

预处理先自动应用视频旋转，再执行人体自适应裁剪和 RGB 补边缩放。首个采样帧细化两次裁剪区域，后续根据上一帧调整；最终坐标全部还原到旋转后的原图像素。落在补边区域的坐标可能超出图像边界，骨架证据保留它们，动作分析排除这些点。时间戳使用解码器 PTS，不通过采样帧编号猜测动作时长。

## HTTP 入口（最小可用前端）

HTTP 入口是可选运行方式，只由 [http-main.ts](src/http-main.ts) 装载，不进入命令行清单，因此 CLI 模式不会被端口占住。入口提供 `fitnessHttp` 服务和视频相关的五个内置路由（认证与历史路由见后两节，按服务依赖条件注册）；页面插件只 import [http-contracts.ts](src/http-contracts.ts) 注册 `GET /`，不 import 入口实现。

```powershell
$env:FITNESS_VIDEO_ROOT = 'C:\videos'   # 必填，没有默认目录
$env:FITNESS_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
pnpm serve

# GET  /api/health
# GET  /api/videos?limit=100&offset=0
# GET  /api/exercises?query=squat
# GET  /api/exercises/{id}/standard
# POST /api/assessments   {"path":"squat.mp4","exercise":"squat","targetRepetitions":10}
```

- 只监听 `127.0.0.1:8787`，可用 `FITNESS_HTTP_HOST`、`FITNESS_HTTP_PORT` 覆盖；非回环地址会被直接拒绝，改绑需先经 owner 拍板。入口本身不做 CORS；登录与令牌由可选的认证插件提供，见下文「账号与会话」。
- `FITNESS_VIDEO_ROOT` 必须显式配置，不设默认值；未配置时视频相关请求返回 503 `INPUT_IO`。`POST` 的 `path` 可以是相对根目录或绝对路径，解析（含符号链接）后必须仍在根目录内，否则返回 400。响应一律不含本机绝对路径。
- 本轮只做同步请求，没有任务队列；一次真实视频评价通常数秒。失败统一返回 `{"error":{"code":"<FitnessErrorCode>","message":"..."}}`，状态码映射见 [HTTP 入口契约](docs/http-api-contract.md)。

## 账号与会话（可选装载）

认证是独立插件 [AuthPlugin](src/plugins/auth.ts)，服务名 `fitnessAuth`，依赖 `fitnessDatabase`、`fitnessUsers`、`fitnessUserDataProtection`。**只有在装载它之后**，HTTP 入口才会贡献 `/api/auth/*` 路由；不装载时这些路径返回 404，视频模式照常工作。

启用方式是设置 `FITNESS_USERS_ENABLED=true`：[http-main.ts](src/http-main.ts) 会依次装载用户库四件套（含 `WorkoutHistoryPlugin`）、认证插件，最后才装载 HTTP 入口（认证与历史路由都靠服务依赖条件注册，顺序反了就不会出现）。除该开关外还需 `FITNESS_TENANT_ID`、`FITNESS_DATABASE_URL`、`FITNESS_DATABASE_TLS`（回环明文用 `local`）及 `FITNESS_USER_ENCRYPTION_KEYS`/`FITNESS_USER_LOOKUP_KEY`；缺任何一项都直接启动失败，不回退内存用户库。

| 方法 | 路径 | 认证 | 说明 |
| --- | --- | --- | --- |
| `POST` | `/api/auth/register` | 否 | `{ identity, password, profile }` → `201 { token, expiresAt, user }` |
| `POST` | `/api/auth/login` | 否 | `{ identity, password }` → `200 { token, expiresAt, user }` |
| `POST` | `/api/auth/logout` | 是 | 吊销当前会话，`204`；已吊销或未知令牌重复登出仍是 `204` |
| `GET` | `/api/auth/me` | 是 | 当前 `UserAccount` |
| `POST` | `/api/auth/password` | 是 | `{ currentPassword, newPassword }`，`204`，并吊销其他会话 |

- 租户来自 `FITNESS_TENANT_ID`，**必填且不设默认租户**；未配置时认证插件启动失败。客户端提交的 `tenantId`/`userId` 一律被拒绝，身份只取自会话行。
- 密码用 Node 内置 `scrypt`（`N=16384, r=8, p=1`，每密码独立 16 字节盐，`timingSafeEqual` 校验），存储串形如 `scrypt$16384$8$1$<salt>$<hash>`；没有新增 npm 依赖，也**未做独立安全审计**。
- 会话令牌是 32 字节随机数，数据库只存 `fitnessUserDataProtection.fingerprint(['session-token', tenantId], token)` 的 HMAC 指纹，不存原文；登出、过期、吊销后一律 401。
- 登录连续失败达到 `FITNESS_AUTH_MAX_ATTEMPTS`（默认 5）后锁定 `FITNESS_AUTH_LOCK_MINUTES`（默认 15）分钟，期间即使密码正确也返回 429 `AUTH_LOCKED`。锁定到期后失败计数清零，用户重新获得完整的尝试次数，而不是每个锁定周期只剩一次机会。
- **传输方式只用 `Authorization: Bearer`，不用 Cookie。** 理由：将来 Android 客户端可复用同一契约；不依赖浏览器同源策略与 Cookie 行为，也没有 CSRF 面需要额外防护。
- 注册是**补偿式流程**：先建账号、再写凭据，失败则撤销账号；中间窗口可能短暂存在「有账号、无凭据」的记录，它无法登录，契约中已如实记录，未假装单事务。

装载顺序：数据库四件套（`PostgresPlugin`、`UserDataProtectionPlugin`、`UserDatabasePlugin`、`WorkoutHistoryPlugin`，清单见 [user-app.ts](src/user-app.ts)）与 `AuthPlugin` 先于 `HttpApiPlugin`。测试锁住了「清单中每个插件 `inject` 的服务都能在清单里找到提供者」，因此新增插件漏装配会先红在测试上，不会等到运行时路由静默不注册。

## 运动历史（可选装载）

历史路由由 `fitnessWorkoutHistory`（独立插件）提供，只有同时装载认证插件与历史插件时才注册；未装载时 `/api/workouts*` 返回 404。租户与用户只取自会话，请求体里出现 `tenantId`/`userId`/`actorId`/`verified` 一律 400。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/workouts` | 查询参数 `limit`(1–100，默认 20)、`after`、`exercise`、`from`、`to`；返回 `{ items, nextCursor }` |
| `POST` | `/api/workouts` | 写入一条记录，`201` 返回完整记录；`schemaVersion` 由服务端补齐 |
| `GET` | `/api/workouts/statistics` | 汇总：总次数、总观测次数、最近时间、按动作分组均分 |
| `GET` | `/api/workouts/{id}` | 单条记录；不存在与不属于本租户都返回 404 `WORKOUT_NOT_FOUND` |
| `DELETE` | `/api/workouts/{id}` | 删除，`204`；删不存在的记录同样 404 |

- `after` 是不透明游标，取上一页的 `nextCursor` 原样回传，不接受 offset。`id` 必须是 UUID，格式错误返回 400 而不是 404，避免把「写错路径」误当成「记录不存在」。
- `/api/workouts/statistics` 是静态段，路由匹配优先静态段，因此不会被 `/api/workouts/{id}` 当成记录 id。
- 评分与建议明细在库里整体加密，接口只做透传，不在 HTTP 层重算任何分数。

## 插件结构

[运行时](src/runtime.ts)不引用业务实现，[应用清单](src/app.ts)决定安装哪些插件。[基础契约](src/contracts.ts)和[视觉契约](src/vision-contracts.ts)约定服务、数据、事件和错误。

| 插件 | 提供的能力 | 主要消费方或依赖 |
| --- | --- | --- |
| [PostgresPlugin](src/plugins/postgres.ts) | `fitnessDatabase`：连接池、TLS、事务和生命周期 | 可选用户存储及其他数据库消费方 |
| [UserDataProtectionPlugin](src/plugins/user-data-protection.ts) | `fitnessUserDataProtection`：加密与 HMAC | 可选用户存储 |
| [UserDatabasePlugin](src/plugins/user-database.ts) | `fitnessUsers`：租户内用户、身份、版本、审计与 outbox | 数据库、数据保护服务 |
| [LocalFilePlugin](src/plugins/local-file.ts) | `fitnessFiles`：接收本地视频 | 视频流程 |
| [MoveNetPlugin](src/plugins/movenet.ts) | `fitnessPose`：视频到骨架时序 | 视频流程；Python 工作者 |
| [JointMotionPlugin](src/plugins/joint-motion.ts) | `fitnessMotion`：骨架到动作记录 | 视频流程 |
| [VideoAssessmentPlugin](src/plugins/video-assessment.ts) | `fitnessVideo`：视频评价流程 | 文件、骨架、动作、评分流程、证据服务 |
| [JsonArtifactsPlugin](src/plugins/json-artifacts.ts) | `fitnessArtifacts`：保存中间证据 | 视频流程 |
| [WorkoutInputPlugin](src/plugins/workout-input.ts) | `fitnessInput`：读取和校验运动记录 | 评分流程、命令行 |
| [ExerciseLibraryPlugin](src/plugins/exercise-library.ts) | `fitnessExercises`：876 项目录、逐动作标准、目标完成度评分 | 评分与命令行；可独立装载 |
| [RuleScoringPlugin](src/plugins/rule-scoring.ts) | `fitnessScoring`：动作质量分项评分 | 动作库标准、输入校验、评分流程 |
| [RuleAdvicePlugin](src/plugins/rule-advice.ts) | `fitnessAdvice`：生成建议 | 评分流程 |
| [AssessmentPlugin](src/plugins/assessment.ts) | `fitnessAssessment`：运动记录评价 | 输入、评分和建议服务 |
| [JsonReportPlugin](src/plugins/json-report.ts) | 结果 JSON 输出 | 完成事件 |
| [CliPlugin](src/plugins/cli.ts) | `fitnessCli`：命令行入口 | JSON、视频与动作库能力 |
| [HttpApiPlugin](src/plugins/http-api.ts) | `fitnessHttp`：`node:http` 监听、路由注册与错误映射 | 视频与动作库服务；仅由 `http-main.ts` 装载 |
| [WebPagePlugin](src/plugins/web-page.ts) | 向 `fitnessHttp` 注册 `GET /`，提供最小单页前端 | HTTP 入口插件；不提供服务名 |
| [AuthPlugin](src/plugins/auth.ts) | `fitnessAuth`：注册、登录、登出、令牌校验、改密、会话吊销 | 数据库、用户与数据保护服务；可选装载 |
| [WorkoutHistoryPlugin](src/plugins/workout-history.ts) | `fitnessWorkoutHistory`：运动历史写入、游标分页、统计与删除 | 数据库与数据保护服务；可选装载 |

提供方继承 Cordis `Service` 注册能力，消费方用 `static inject` 声明依赖。插件清单允许先写消费方，Cordis 根据依赖激活。结果分别通过 `fitness/pose-produced`、`fitness/motion-produced`、`fitness/assessment-completed` 和 `fitness/exercise-goal-scored` 广播；事件是同步通知，不存储或补发历史数据。

识别能力可以独立消费：声明依赖 `fitnessFiles`、`fitnessPose`，取得文件后调用 `await ctx.fitnessPose.estimate(file, { sampleFps: 10 })`。替换识别提供方时继续遵守同一骨架契约即可，动作分析不导入 MoveNet 实现。

当前一个作用域中的同名服务只有一个提供方。替换时先卸载旧提供方再加载新提供方；并行比较多个实现可使用 Cordis 隔离作用域。启动时缺少必需依赖会失败；运行中撤销依赖会使消费方暂停，重新提供后恢复。

## 动作分析规则

策略为 `joint-cycle-squat@0.3.0` / `joint-cycle-push-up@0.3.0`（其余六项为 `0.1.0`）。

- 在整段视频中选择总体关键点可靠性较高的一侧，避免逐帧左右切换制造动作。
- 深蹲使用髋—膝—踝角，俯卧撑使用肩—肘—腕角。当正面或大角度斜向拍摄导致二维平面角未低于 130°、但触地锚点（脚踝或手腕）稳定且躯干发生显著纵向位移时，结合肢体纵向透视压缩估算等效屈曲角，并在 `motion.warnings` 中显式注明。关键点门槛为 0.3，越界或退化几何不参与分析。
- 对关节角使用最近三帧的中值。深蹲 160°、俯卧撑 155° 作为返回伸展位置的门槛，下降 10° 后进入动作片段。
- 必须返回伸展位置、至少有 30° 角度变化、至少 4 个有效帧、时长 0.5–15 秒。有效帧间隔超过 350ms 会中断，不连接遮挡前后的半次动作。
- 完整往返的浅动作可以作为周期记录，幅度指标较低；周期次数不等于标准合格次数。
- 幅度为片段内角度变化除以 80°，截断至 0–1。
- 深蹲稳定性代理为 `clamp(1 - 躯干倾角标准差 / 45)`；俯卧撑代理为 `clamp(1 - abs(180 - 肩髋踝角) / 90)` 的平均值。
- 每次动作置信度为该片段中所需关键点置信度的平均值，保留原始模型分数尺度。

### 八类动作的二维演示测量方式

| 动作 | 模式 | 目标单位 | 主测量信号 | 判定要点 |
| --- | --- | --- | --- | --- |
| `squat` | 周期 (`cycle`) | 次 | 髋—膝—踝角 | 伸展阈值 160°，回落 10° 起算，变化 ≥30° |
| `push-up` | 周期 (`cycle`) | 次 | 肩—肘—腕角 | 伸展阈值 155°，回落 10° 起算，变化 ≥30° |
| `crunch` | 周期 (`cycle`) | 次 | 躯干抬离水平面的角度 | 按本段视频 10/90 分位自适应阈值；幅度 ≥20° |
| `sit-up` | 周期 (`cycle`) | 次 | 同上 | 同自适应阈值；幅度 ≥45°，要求明显大于卷腹 |
| `plank` | 静态支撑 (`hold`) | 秒 | 肩—髋—踝直线度 + 身体水平度 | 直线偏差 ≤25°、倾斜 ≤0.5、连续 ≥3 秒记一段 `MotionHold` |
| `jump-rope` | 垂直振荡 (`oscillation`) | 次 | 髋部高度（按体长归一化） | 相邻两次触地记一跳；振幅 ≥0.03 体长，稳定性按节拍一致性计算 |
| `sit-and-reach` | 前屈保持 (`reach`) | 次 | 侧面肩—髋—膝角 + 腕沿腿轴伸展比 + 膝角 | 侧面坐姿，双腿近水平（倾斜 ≤0.55）、膝角 ≥145°、髋角 ≤85°、伸展比 ≥0.55 且连续保持 ≥1.5 秒 |
| `balance` | 静态支撑 (`hold`) | 秒 | 双侧脚踝高度差（按体长归一化） + 躯干竖直度 | 正面/斜正面站姿，躯干倾角 ≤25°、单脚抬升 ≥0.06 体长、连续 ≥3 秒记一段 `MotionHold` |

这些是可替换的二维演示规则，尚未完成规则标定。特别是正面拍摄的膝角、肘角与实际三维关节角可能明显不同；坐位体前屈依赖侧面机位，单脚平衡依赖双侧脚踝清晰可见；远景、遮挡和多人画面也会影响结果。MoveNet SinglePose 不提供多人身份跟踪、三维骨架或动作类别识别。

## 运动记录与评分契约

JSON 示例见 [examples/squat-session.json](examples/squat-session.json)。必需字段为：

- `schemaVersion: "1.0"`，非空 `sessionId`、`exercise`，均最长 128 字符。
- `targetRepetitions`：1–10000 的整数（周期/前屈动作表示目标次数，`plank`/`balance` 表示目标保持秒数）。
- `repetitions`：1–10000 条记录，每条含 `rangeOfMotion`、`stability`、`confidence`（0–1）和 `durationMs`（1–600000 毫秒；上限 10 分钟以容纳静态支撑单段时长）。

评分策略为 `demo-<动作>-score@0.1.0`，建议策略为 `demo-workout-advice@0.2.0`。置信度低于 0.6 的记录不参与评分；全部排除时不产生评分。

| 分项 | 周期/前屈默认权重 | 分项值 |
| --- | --- | --- |
| 完成度 | 20（前屈 15 / 平衡 25） | 次数类 `min(可评估次数 / 目标次数, 1)`；秒数类 `min(有效保持总秒数 / 目标秒数, 1)` |
| 动作幅度 / 姿态标准度 | 40（跳绳 25 / 前屈 45 / 支撑与平衡 20） | 可评估动作的幅度或对齐平均值 |
| 稳定性 | 25（支撑与跳绳 30 / 平衡 35） | 可评估动作的稳定性平均值 |
| 节奏 / 保持时长 | 15（跳绳 25 / 支撑 30 / 平衡 20） | 每条取 `min(durationMs / tempo.minMs, tempo.maxMs / durationMs, 1)`，再取平均值 |

各动作节奏窗口分别为：`squat`/`push-up`/`sit-up` 2–5 秒、`crunch` 1.5–4 秒、`jump-rope` 0.4–1.2 秒、`sit-and-reach` 2–15 秒、`plank` 20–600 秒、`balance` 10–300 秒。分项贡献保留两位小数后相加，总分 0–100。建议针对置信度不足、完成度、幅度/姿态、稳定性及节奏/时长生成分动作提示。评分标准和建议均未经过人工真值校准，不代表学校体测标准。

## 验证与批量评估

```sh
pnpm check
```

该命令运行类型检查、110 项 Node.js 测试及 ESM 构建。用户数据库还需单独配置 `FITNESS_TEST_PG_BIN` 后运行 `pnpm test:database`，在隔离 PostgreSQL 实例上跑 35 项集成测试，验证真实约束、RLS、加密与备份恢复；不会将未运行的集成检查算作通过。源码使用 Node.js 原生 TypeScript 类型擦除；构建将相对导入转为 `.js`。`Bundler` 类型解析用于兼容 Cordis 当前发布包的声明文件。

```powershell
# 在已安装视觉依赖的 Python 环境下执行六项几何测试
& $env:FITNESS_PYTHON -m unittest discover -s tests -p test_movenet_worker.py -v

# 构建后的入口；models 和 python 目录也需要保留在项目根目录
node dist/main.js video "C:\videos\squat.mp4" --exercise squat --target 5

# 用户测试素材的批量评估；输出目录必须尚不存在
pnpm evaluate:videos "C:\videos" artifacts/evaluation-run-001
& $env:FITNESS_PYTHON scripts/render-pose-evidence.py "C:\videos" artifacts/evaluation-run-001 artifacts/evaluation-run-001/pose-evidence.jpg
```

[素材清单](examples/video-test-set.json)只记录人工查看后的运动类型和演示目标次数，没有逐次人工真值。未列入清单的视频只进行骨架提取，不猜测动作类型。批量结果包含每个视频的状态、周期数、评分、警告和耗时；不能把流程成功率当作识别准确率。

本地运动证据放在忽略版本跟踪的 `artifacts/` 中，现有视频测试见 [MoveNet 验证记录](docs/movenet-validation.md)。用户数据库已作为可选插件实现，部署与验证见 [用户数据库说明](docs/user-database.md)；HTTP 入口与最小单页前端已按最小契约实现；认证插件、`/api/auth/*` 与运动历史 `/api/workouts*` 已落地，迁移 001–003 和这两条链路的真实表行为已在隔离 PostgreSQL 上验证（见 `pnpm test:database`）。网络上传、实时摄像头和手环尚未实现；单页前端仍未接入登录与历史，这两块目前只有后端接口。

## 最小可用 Web 前端

当前放行的 Web 前端只有一页、一条流程：选一段**服务器本地**视频 → 分析 → 查看评分与建议。不做浏览器上传、不做登录、不做多页面，也不引入前端框架或构建工具链。

页面本身是插件 `WebPagePlugin`（`src/plugins/web-page.ts`），HTML 单文件放在 `src/assets/index.html`，构建时由 `scripts/copy-web-assets.ts` 复制到 `dist/assets/`。它是**路由贡献者而非能力提供方**：只 `import` [HTTP 契约](src/http-contracts.ts) 的类型，通过 `fitnessHttp.register(...)` 注册 `GET /`，不 `import` HTTP 插件实现，也不提供自己的服务名；插件卸载时注销该路由，因此不装载页面插件时 HTTP 入口仍可独立工作。

页面资源在**首次请求时**读取，不在启动期读取：资源缺失或未完整部署时只会让这一次请求失败，不会在入口已报告就绪后把整个进程打崩；读取失败不缓存，资源补上后同一插件即可恢复。

页面渲染的数值全部来自后端响应，前端不重算评分：总分 `score.total`、分项 `score.dimensions[]`、数据质量 `score.quality`、建议 `advice.items[]`、运动摘要与警告 `motion.*`。非 2xx 响应按统一错误信封原样展示 `error.code` 与 `error.message`。同步推理可能耗时数十秒，页面提供等待态与已等待秒数。

页面顶部固定标注：评分与建议来自未标定的演示规则，不代表体测标准，也不代表识别准确率（当前没有人工标注真值）。装载命令与接口清单见 [HTTP 入口契约](docs/http-api-contract.md)。

## 高校体适能双轴评分与个性化推荐（Phase 1）

- 评分结果在保持原有 `total` / `dimensions` / `quality` 兼容的前提下，新增纯动作规范分 `formScore`、通俗评级 `formLevel`/`formLabel`、具名动作细节 `findings` 及可选高校体能参考 `fitnessBenchmark`（单目 2D 不伪造坐位体前屈厘米等级）。
- 启用用户库后自动装载 `RecommendationPlugin`（服务名 `fitnessRecommendation`，迁移 `007`，强制 RLS 与加密存储），提供学生画像、今日安全个性化推荐与练后体感反馈接口。详见 [双轴评分与个性化推荐契约](docs/scoring-and-recommendation.md)。
