# Fitness AI（体适能 AI 管家）

面向高校体测与日常自重训练的插件化运动分析与评价平台。

通过单目视频即可完成人体姿态估计、动作周期/保持段识别、双轴规范评分、可解释纠错建议与骨架回放，并配套学生体适能档案、每日训练推荐、可穿戴生理指标聚合与 Android 客户端热更新分发。

---

## 核心特性

- **校园动作库与声明式规则引擎**：内置 **167 项**离线中文化校园自重与热身动作目录（无健身房重器械）；**22 项**高频动作由 [campus-rules.json](src/data/motion-rules/campus-rules.json) 单一信源驱动识别、评分与建议。
- **双轴评分与骨架回放**：兼顾动作规范分（`formScore` + 具名动作细节）与高校体能参考（`fitnessBenchmark`），支持紧凑骨架轨迹（`PoseTrack`）与骨架叠加 GIF 回放预览。
- **个性化训练闭环**：支持高校体适能档案、安全风险筛查、每日训练推荐与练后体感反馈自动调量，以及心率、血氧、步数等可穿戴指标记录与趋势统计。
- **全插件化与多租户安全**：基于 **Cordis**（TypeScript / Node.js 24）解耦为 26 个按需装载插件；用户与训练数据基于 **PostgreSQL** 实现多租户强制 RLS、字段加密、幂等写入与不可变迁移。
- **多端交付**：后端提供公开 HTTP/JSON 契约与轻量单页 Web 入口，配套独立 Android 原生客户端（Kotlin + Jetpack Compose + Material 3），签名安装包归档见本仓库 [Releases](https://github.com/Acidmoon/Fitness-ai/releases)。

---

## 系统架构

```text
Android 原生客户端 / Web 单页 / CLI
               │  HTTP / JSON (Bearer Token)
┌──────────────▼──────────────────────────────────────┐
│           Cordis 插件化后端 (Node.js 24)             │
│  视频分析链路：上传/文件 → MoveNet (Python) → 动作分析 │
│               → 双轴评分 → 建议 → 骨架预览/证据       │
│  业务与数据层：认证与邮箱验证 · 训练历史 · 可穿戴指标  │
│               体适能推荐 · 应用更新发现               │
└──────────────┬──────────────────────────────────────┘
               │
   PostgreSQL (强 RLS / 加密)  +  MoveNet Lightning (TFLite)
```

---

## 支持 AI 评估的 22 项校园动作

| 场景 | 数量 | 覆盖动作 |
| --- | :---: | --- |
| **校园体测** | 8 | 徒手深蹲、俯卧撑、跪姿俯卧撑、仰卧起坐、引体向上、跳绳、坐位体前屈、单脚站立平衡 |
| **热身与有氧** | 6 | 开合跳、原地高抬腿、后踢腿跑、手臂绕环、弓步蹲、登山跑 |
| **自重力量与核心** | 8 | 卷腹、平板支撑、侧平板支撑、徒手臀桥、地面仰卧举腿、靠墙静蹲、徒手深蹲跳、超人式背伸展 |

> 其余 145 项校园拉伸与自重动作提供完整中文步骤指引与目标完成度评分。

---

## 快速开始

环境要求：**Node.js >= 24**、**pnpm 11.7.0**；视频分析需配置 Python 视觉环境（[python/requirements.txt](python/requirements.txt)），账号与历史功能需配置 PostgreSQL（[.env.example](.env.example)）。

```bash
# 1. 安装依赖并运行示例评分与全量校验
pnpm install --frozen-lockfile
pnpm demo
pnpm check

# 2. 本地视频分析（需提前设置 FITNESS_PYTHON）
pnpm start video ./squat.mp4 --exercise squat --target 10

# 3. 启动 HTTP 服务（启用 PostgreSQL 完整能力请按 docs/user-database.md 初始化后开启 FITNESS_USERS_ENABLED=true）
export FITNESS_VIDEO_ROOT="/path/to/videos"
pnpm serve
```

---

## 文档导航

- [HTTP 接口契约](docs/http-api-contract.md) — 接口路由、请求体与统一错误码
- [校园动作库说明](docs/exercise-library.md) — 167 项动作目录来源与 22 项规则说明
- [双轴评分与推荐契约](docs/scoring-and-recommendation.md) — 动作规范分、体测参考与推荐逻辑
- [认证、历史与数据平面](docs/auth-history-contract.md) / [上传与穿戴指标](docs/data-plane-contract.md) — 业务接口细则
- [骨架预览与客户端更新](docs/skeleton-preview-and-app-update.md) — 骨架回放与 Android 热更新清单
- [用户数据库部署运维](docs/user-database.md) — PostgreSQL 迁移、角色权限与加密配置
- [MoveNet 验证记录](docs/movenet-validation.md) — 实测基线与识别限制

---

## 说明与边界

当前 22 项动作分析与评分基于单目 2D 关键点几何规则构建，属于可追踪版本的启发式示范模型，尚未完成大规模人工真值标定；评估结果供日常练习参考，不替代学校体测现场专业器材的正式成绩判定。
