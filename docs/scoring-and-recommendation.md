# 高校体适能双轴评分与 Phase 1 个性化推荐契约

本文档记录面向高校体适能管理场景的两项后端能力升级：

1. **双轴评分与通俗细节反馈**（[contracts.ts](../src/contracts.ts)、[fitness-benchmarks.ts](../src/fitness-benchmarks.ts)、[joint-motion.ts](../src/plugins/joint-motion.ts)、[rule-scoring.ts](../src/plugins/rule-scoring.ts)、[rule-advice.ts](../src/plugins/rule-advice.ts)）
2. **Phase 1 个性化推荐与学生画像插件 `RecommendationPlugin`**（服务名 `fitnessRecommendation`，[recommendation-contracts.ts](../src/recommendation-contracts.ts)、[recommendation-engine.ts](../src/recommendation-engine.ts)、[recommendation.ts](../src/plugins/recommendation.ts)）

设计原则：**底层算法与常量对齐公开运动科学与高校体测标准，面向学生展示的文案全程使用日常大白话，不给用户堆砌专业黑话。**

---

## 一、双轴评分升级（100% 向后兼容）

`ScoreResult` 保留全部既有字段（`policy`、`standard`、`total`、`dimensions`、`quality`），新增以下可选字段：

- `formScore`（`0–100`）：纯动作规范分，仅由非完成度维度（幅度/姿态、稳定性、节奏）加权归一化得出，不因单次目标次数设大或设小而失真。
- `formLevel` / `formLabel`：通俗三档：
  - `standard`：`动作很规范`
  - `minor-flaw`：`基本到位，有小细节可微调`
  - `needs-work`：`动作有些变形，建议先放慢调整`
- `findings`：具名动作细节列表（`code`、`severity: 'mild' | 'clear'`、大白话 `summary` 与可立刻执行的 `tip`）。例如 `JointMotionPlugin` 可区分平板支撑/俯卧撑的塌腰（`*-hip-sag`）与抬臀（`*-hip-pike`）、深蹲前倾（`squat-torso-lean`）、坐位体前屈微弯膝（`sit-and-reach-knee-bend`）等。
- `fitnessBenchmark`（可选）：仅当请求附带或登录后读取到学生性别（`male` / `female`）与年级组（`freshman-sophomore` / `junior-senior` / `other`）且动作存在权威参考区间时返回，字段含 `level`（`excellent | good | pass | improve`）、`label`、`basis`、`observedValue`、`unit`、`note`。
  - **严格诚实边界**：单目 2D 视频无法在无物理标尺条件下换算坐位体前屈真实厘米数，因此 `sit-and-reach` **不返回** `fitnessBenchmark`，仅在建议中提示准确厘米数以体测仪为准。

当 `POST /api/assessments` 携带有效 `Authorization: Bearer <token>` 且用户已填写体适能画像时，服务端自动注入 `benchmarkContext` 返回 `fitnessBenchmark`；匿名调用不受影响。

---

## 二、学生体适能画像、推荐与练后反馈（迁移 `007`）

迁移 `src/data/user-database/007-student-profile-and-recommendations.sql` 新增 3 张租户隔离表，全部启用 `ENABLE ROW LEVEL SECURITY`、`FORCE ROW LEVEL SECURITY` 与复合外键：

| 表名 | 用途 | 加密与隔离说明 |
| --- | --- | --- |
| `fitness_users.student_profiles` | 学生最小体适能画像与运动前小确认（带 `version` 乐观锁） | 整包经 `fitnessUserDataProtection` 加密（AAD `['student-profile', tenantId, userId]`） |
| `fitness_users.recommendation_events` | 每日推荐快照（为去重与 Phase 2 离线评估预留埋点） | 计划载荷经 `fitnessUserDataProtection` 加密（AAD `['recommendation-event', tenantId, userId, id]`） |
| `fitness_users.workout_feedbacks` | 练后 1 键体感反馈（`easy` / `just-right` / `hard`，及可选不适部位与备注） | 不适部位与备注经 `fitnessUserDataProtection` 加密（AAD `['workout-feedback', tenantId, userId, id]`） |

`assertUserDatabase` 强制 RLS 检查表数同步更新为 **16 张**。

---

## 三、HTTP 接口（均需 `Authorization: Bearer <token>`）

1. **`GET /api/profile/fitness`**
   - 返回 `200`：`{ schemaVersion: "1.0", profile: StudentFitnessProfile | null }`
2. **`PUT /api/profile/fitness`**
   - 写入/更新学生画像（支持可选 `expectedVersion` 乐观锁，冲突返回 `409 PROFILE_VERSION_CONFLICT`；参数非法返回 `400 PROFILE_INVALID`）。
   - 核心字段：`sex`（`male | female | unspecified`）、`gradeGroup`（`freshman-sophomore | junior-senior | other`）、`goal`（`campus-test | fat-loss | strength | flexibility | maintain`）、`level`（`beginner | intermediate | advanced`）、`weeklyDays`（`1–7`）、`equipment`（自动保留 `body only`）、`discomfortAreas`（`knee | lower-back | shoulder | wrist | ankle`）、`safetyCheck`（`{ hasRiskFlag, confirmed? }`）。
3. **`GET /api/recommendations/today`**
   - 返回 `200 DailyRecommendation`，包含 `recommendationId`、`planDate`、`headline`、`safetyNotice`、`profileComplete` 与 2–3 条 `items`（含 `exerciseId`、`nameZh`、`supportsVideoAssessment`、`motionExercise`、`channel`、`sets`、`targetValue`、`targetUnit`、通俗 `reason` 与可选 `adjustmentNote`）。
   - 决策顺序：
     1. **安全护栏**：运动前确认有风险标记时暂停常规训练并提示咨询校医；自动避开画像与近 72 小时反馈的不适部位冲突动作；按经验等级与器械过滤。
     2. **双路召回**：优先为近 14 天评分缺陷（`findings`）匹配 878 动作库中的细节强化/放松过渡动作；其余名额按体测重点/训练目标召回并遵守**近 48 小时主肌群轮换**；若近 24 小时可穿戴步数 $\ge 12000$ 或活动能耗 $\ge 650\text{ kcal}$，自动安排恢复拉伸并调轻负荷。
     3. **渐进调量**：连续 2 次动作规范达标（`formScore >= 85`）且反馈“很轻松（`easy`）” $\rightarrow$ 目标量小幅提升；上次反馈“有点吃力（`hard`）”、跳过或动作分偏低（`< 70`） $\rightarrow$ 自动减量 15% 并给出通俗提示。
4. **`POST /api/recommendations/feedback`** / **`GET /api/recommendations/feedback?limit=20`**
   - 提交（`201`）或查询（`200`）练后体感反馈；动作名支持 878 动作库稳定 ID 或别名。
