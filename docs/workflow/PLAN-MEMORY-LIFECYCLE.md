# PLAN: 记忆生命周期与去重机制（Memory-Lifecycle）— 一期

> 状态：**已批准实施（2026-12-16 owner 确认「可以，开工」）** ｜ 日期：2026-12-16 ｜ 来源：owner「记忆过多，有很多多余重复且过期的」+ 实测证据（scope=hlk-be-parent 434 条，前缀指纹检出 29 组重复涉及 90 条，最狠一组 ×11）
> 关联：TODO-MEMORY-UPGRADE §1（召回计数已上线，本计划是其存储侧配套）· 批次 6 重要性评分 · DESIGN-MEMORY.md

---

## 0. 根因（实测诊断）

1. **写入端没有「先查后写」**：memAdd 走 mem0 LLM 抽取，措辞级去重不可靠——同一件事换说法就存新条目（×9 命名规范、×11 云效 create 即此）
2. **类型两分类装不下三种东西**：带 ticket 的工单过程性事实被当 convention 长存（「发布 service-customer 至 2eb08817c1」工单早已完结）
3. **只增不减**：批次 6 召回计数只影响注入排序，存储层无淘汰通道

## 1. 一期范围（已批准）

### A. 存量合并脚本 `scripts/memory-merge.ts`
- 拉取指定 scope（或全部已知 workspace scope）全量记忆（GET /memories?user_id=&limit=2000；**注意 metadata 可能为 None**）
- 重复检测（保守两层）：①前 30 字符归一化指纹（去空白/【】|，。：）分组 ②组内再按文本相似度确认
- 每组保留**最优一条**（有 metadata.at 且最新、内容最完整=更长），其余 memDelete
- **dry-run 默认**（打印计划：组数/涉及条数/保留谁删谁）；`--apply` 先备份后删
- 备份：`artifacts/memory-cleanup/<时间戳>-<scope>.jsonl`（id/memory/metadata 全量字段，可 POST /memory/add 重灌）

### B. 生命周期 GC `src/core/memory-gc.ts`（挂 scheduler）
- 三分类生命周期（kind 判定 + 零召回 + 天数）：
  - **episodic**（带 ticket 的过程性）：工单 stage=deployed 或 archived 后 30 天 → 清
  - **correction**：180 天零召回 → 清
  - **convention**：365 天零召回 → 清
- 召回数据：memory-hits.json（批次 6 sidecar，读结构见 src/core/memory-hits.ts）
- 工单完结判定：ticket metadata 有工单号 → 查 state.json 的 stage
- 每日定时（复刻 startAgentsBackupWatch 模式：unref、stop 清首检）；删除前同样 jsonl 备份；报告 console + artifacts
- **干跑原则**：GC 首版只报告不删（跑一周看报告质量再开真删）——防误杀

### C. episodic 写入分类
- `MemKind` 加 `"episodic"`：memAdd 的 ticket 参数非空且未显式指定 kind → 默认 episodic（当前误落 convention）
- correction/convention 判定逻辑（G4 正则）不变

### D. 记忆健康指标
- `scripts/north-star.ts` 顺手加：总量 / 重复组数 /（有 memory-hits 时）零召回占比

## 2. 二期（本期不做，观察一个月月增曲线后定）
- 写入查重门禁（先 search 后 write：相似>0.75 一致→跳过；冲突→删旧存新）

## 3. 测试清单
- merge：指纹分组纯函数 / 最优保留规则 / metadata None 容错 / dry-run 不写 / 备份格式
- GC：三分类条件矩阵（kind×零召回×天数×工单状态）/ 干跑不删 / 备份先行
- episodic：带 ticket 默认分类 / 显式 kind 不覆盖 / 旧数据（无 kind）兼容

## 4. 边界（不动）
- memSearch / rerankByWeight（批次 6 注入侧，工作正常）
- mem0 server 本身（REST 契约不变）
- 判定参数（30/180/365 天）实现为常量，后续可提规范包

## 5. 风险
| # | 风险 | 防护 |
|---|---|---|
| 1 | 误删有价值记忆 | dry-run 默认 + GC 首版只报告 + jsonl 备份可重灌 |
| 2 | 重复误合并（前缀相同语义不同） | 指纹外再相似度确认 + 保守起见组内保留最长条 |
| 3 | scope 遍历漏 | 从 listWorkspaces() 取全部 + 显式 --scope 参数兜底 |
| 4 | 与并行会话改动冲突 | 只 add 本计划涉及文件，不用 git add -A |
