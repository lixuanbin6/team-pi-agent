# team-pi-agent 设计 v4：Harness Engineering 补强

> 承接 [DESIGN.md](DESIGN.md)（架构）、[DESIGN-v2.md](DESIGN-v2.md)（会话控制）、[DESIGN-v3.md](DESIGN-v3.md)（迭代中心化）。
> 依据：Harness Engineering 六层框架（上下文管理/工具系统/执行编排/状态记忆/评估观测/约束恢复）× pi-agent 现状差距分析。
> 结论：pi 状态机天生就是 Harness 形态，不重构，补 3 个缺口。**记忆（2.5 层）本期不做设计。**

## 0. 六层对照结论

| Harness 层 | pi 现状 | 动作 |
|---|---|---|
| 上下文管理 | 角色系统提示 + codegraph 按需取信息 | 补渐进式披露（§1） |
| 工具系统 | 白名单 × cwd × bash 过滤 | 无需动 |
| 执行编排 | 六阶段状态机 = 步骤/决策点/中间产物 | 无需动 |
| 状态与记忆 | artifacts 产物留痕 | **本期不做**（长期记忆待真实痛点出现再设计） |
| 评估与观测 | reviewer VERDICT，但"读代码打分"= 自评失真 | 补机器检查 + 环境验证（§2） |
| 约束校验恢复 | 约束强；恢复已修（中断补 toolResult） | 补架构规则机器化（§2 合并） |

## 1. 渐进式披露（Anthropic/OpenAI 实践 3.2.2）

**问题**：APPEND_SYSTEM.md + AGENTS.md 全量注入每个会话；工具说明、规范细节一次性进上下文——"塞太满等于什么都没说"。

**设计**：
- `projects/hlk-be-parent/APPEND_SYSTEM.md` 缩成目录页（~30 行）：分支纪律、JDK8 硬门禁、**指针列表**（规范细节在哪、用 read 去取）
- reviewer/developer 的 systemPrompt 已有 read 工具——只需目录页指路，agent 需要时自己读
- 规则：系统提示 ≤ 40 行；细节文档放 repo/docs/，指针写清路径

**验收**：同一任务（如 3809 续作）在新时间线跑，首条回复 token 数下降 ≥30%，且 agent 能按指针找到规范。

## 2. 评估机器化 + Evaluator 环境验证（实践 3.1.2 / 3.2.4）

**问题**：reviewer 读 diff 打分 → 自评失真（Anthropic 点名的失败模式）；资深经验在手册里但没变成可执行检查。

**设计**（两步，第二步可选）：

**Step 1 — 机器检查进 reviewer（零代码）**：
- `roles.json` reviewer 的 systemPrompt 追加：输出 VERDICT 前必须先列 checklist 段——逐项过 `_shared/skills/java-sdd-review/SKILL.md` 的检查项，每项给"已验证（证据）/未验证（原因）"
- 编译（mvn -pl）、测试跑数必须出现在证据里，不允许"看起来没问题"
- 这就是"把经验写成机器可执行的检查"——清单已存在，只缺强制引用

**Step 2 — 环境验证（Evaluator 雏形，做不做看 Step 1 效果）**：
- done 阶段 review-pass 门控前，kernel 加一道机器闸：`mvn -pl <module> test` 退出码非 0 → verdict 强制 FAIL（不等 reviewer 说）
- 只做编译+测试两件确定性强的事；接口真调/页面真点等 cased 阶段用例库回填后自然获得

**验收**：3809 若重跑 done 阶段，reviewer 回复含逐项 checklist；测试失败时即使 reviewer 给 PASS 也被机器闸弹回。

## 3. 上下文重置提示（实践 3.1.1）

**问题**：同阶段多轮长对话无兜底；Anthropic 结论——Compaction 不解决"上下文焦虑"，Reset（干净上下文+交接）才解决。

**设计**：pi 的阶段交接本来就是 Reset（产物即交接）。唯一缺口是**阶段内**长会话：
- UI：`/context` percent > 85 时，输入卡 ctx 用量条已有红档（>80 danger）——补一个 title 提示"建议 + 新对话 开新时间线（上下文重置）"
- 不做自动 compaction、不做自动重置——人看到红灯自己开新线，交接产物在 artifacts/

**验收**：percent > 85 时 hover 用量条可见提示文案。零后端改动。

## 4. 实施顺序

| # | 项 | 量 | 依赖 |
|---|---|---|---|
| 1 | §1 目录页化 APPEND_SYSTEM.md | 文档 ~30 行 | 无 |
| 2 | §2 Step1 reviewer checklist | roles.json 1 行 | 无 |
| 3 | §3 ctx 提示文案 | App.tsx 1 行 | 无 |
| 4 | §2 Step2 机器闸 | kernel ~15 行 + 测试 | Step 1 跑过一轮看效果再定 |

## 5. 风险

- 目录页化后 agent 找不到细节 → 指针必须带完整相对路径；验证标准就是 §1 的 token 对比
- checklist 强制化拖慢 reviewer → 清单项是既有 SKILL.md，不新增项；慢了再砍
- 机器闸误杀（测试本身 flaky）→ 退出码白名单：编译失败必杀；测试失败弹回 developing 由人裁决

## 6. 明确不做

- 长期记忆/项目记忆文件（MEMORY.md）——等跨工单复用口径的真实痛点出现
- 文档园丁 Agent、质量评分（QUALITY_SCORE.md）——2-8 人团队人工带宽够
- 自动 compaction——与 Reset 结论相反，不做
- 多 Agent 协作编排——六阶段够用（D8 维持）
