// agent.ts — P0-c agent 路由域（events/ask/prompt）：SSE 事件流 / 人工应答 / 对话主入口
// 纯移动自 kernel.ts routes 表；agent 能力经 AG 命名空间注入，SSE 总线直连 core/bus
import { join } from "node:path";
import { mkdirSync, renameSync, existsSync } from "node:fs";
import { HIST_DIR, WF_ROOT, workspaceConfigFile } from "../core/paths";
import { readHistFile, histFile, curSeq, setActiveSeq, loadHist, writeHist, appendHist } from "../core/history";
import { getPlanState } from "../core/plan-store";
import { upsert } from "../core/tickets";
import { isConvId, convTicket, touchConv, patchConv } from "../core/conv-store";
import { auditHere } from "../core/audit";
import type { DispatchDecision } from "../core/dispatch"; // G-R1 对话智能路由（判定实现在 core/dispatch）
import { getWorkflowFor, resolveStage, projectTypeOf, type TicketKind, type TicketScale } from "../core/workflow";
import { contractInjectForTicket } from "../contract";
import { memCfgOf, memSearch, renderMemoryBlock, type MemCfg } from "../memory";
import { getCurrentWorkspace } from "../core/workspace";
import { emit, listeners, type Listener } from "../core/bus";
import { deriveDecisionState } from "../core/decision-board";
import { cancelDecision, loadDecisionRecord, serviceNow, submitAnswers } from "../core/decision-store";
import { guardedWrite } from "../core/decision-gate";
import { listExtensionCommands, parseSlash, runExtensionCommand } from "../core/extension-ui"; // PC-1 4.3：斜杠命令（SDK 升级需回归，同 extension-ui）
import { routeParam } from "./types";
import type * as Agent from "../core/agent";
import type { RouteTable } from "./types";

// G-R1：独立对话路由判定器（kernel 按灰度开关 DISPATCH_ENABLED 注入；缺省 = 不启用，路由行为完全不变）
export interface AgentDeps { ag: typeof Agent; dispatch?: { classify: (message: string) => Promise<DispatchDecision> } }

// 决策变更 SSE（阶段二·任务 5 ask 桥）：每次成功变更 emit(bus,"pi:decision",{id,state})——
// 与 routes/decisions.ts 同一全局约束落点（经 ask 卡答题/关卡后决策列表实时刷新，任务 6 前端消费）。
// 不从 decisions.ts 导入同款助手：保持路由域互不依赖，不为此扩 decisions.ts 导出面。
function emitDecisionChanged(id: string): void {
  const record = loadDecisionRecord(id);
  if (!record) return; // 写成功后立回读理论不可达；防御：宁缺不假
  emit({ type: "pi:decision", id, state: deriveDecisionState(record, serviceNow()) });
}

export const agentRoutes = ({ ag, dispatch }: AgentDeps): RouteTable => ({
    "GET /events": () => {
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          const send: Listener = (frame) => { try { controller.enqueue(enc.encode(frame)); } catch { listeners.delete(send); } };
          listeners.add(send);
          // 定期注释帧防代理超时 + 作为存活信号
          const keepAlive = setInterval(() => { try { controller.enqueue(enc.encode(": ka\n\n")); } catch { clearInterval(keepAlive); listeners.delete(send); } }, 15000);
          (send as any)._ka = keepAlive;
        },
        cancel() { /* 单连接场景：断开由 enqueue throw 兜底清理 */ },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
    },
    "POST /ask": async (req) => {
      const { id, answer } = await req.json().catch(() => ({ id: "", answer: "" }));
      const ask = ag.pendingAsks.get(String(id));
      if (!ask) return Response.json({ ok: false, error: "问题不存在或已超时" }, { status: 404 });
      const answerText = String(answer ?? "").trim();
      // —— 决策落盘桥（阶段二·任务 5）：先落盘，再拆 pending/timer、resolve ——
      // 落盘失败（写异常或 ok:false 冲突/过期/已取消）→ 500 且不 resolve、不清 pendingAsks：
      // timer 仍活着，agent 走 90 秒超时（不假装成功）；记录保持原状，答案可后续经决策列表补交。
      const rid = ask.recordId;
      const NO_ANSWER = "（用户未填写，按你建议的默认方案继续）";
      if (answerText === "__cancel__") {
        // 卡片关闭=未作答：取消决策记录（card-dismissed），agent 拿空答复同款兜底文案，不假设同意或拒绝
        if (rid) {
          let cancelled: boolean;
          try {
            cancelled = guardedWrite(() => cancelDecision(rid, "user", "card-dismissed"));
          } catch (err) {
            return Response.json({ ok: false, error: `决策落盘失败，关卡未生效：${err instanceof Error ? err.message : String(err)}` }, { status: 500 });
          }
          if (cancelled) emitDecisionChanged(rid); // 记录不存在（false）= 无变更，不发事件
        }
      } else if (rid) {
        const finalAnswer = answerText || NO_ANSWER;
        let submitted: { ok: true } | { ok: false; reason: string };
        try {
          // 记录层存真实答案（answerText 原值，空提交即空串，不落兑底模板——审计不失真）；
          // 唤醒层 resolve 用 finalAnswer（模板兑底，agent 契约不变）——落盘与唤醒解耦（修复循环第 1 轮·重要#1）
          submitted = guardedWrite(() => submitAnswers(rid, "user", { answer: answerText }));
        } catch (err) {
          return Response.json({ ok: false, error: `决策落盘失败，答案未提交：${err instanceof Error ? err.message : String(err)}` }, { status: 500 });
        }
        if (!submitted.ok) {
          return Response.json({ ok: false, error: `决策落盘失败（${submitted.reason}），答案未提交，请稍后经决策列表重试` }, { status: 500 });
        }
        emitDecisionChanged(rid);
      }
      ag.pendingAsks.delete(String(id));
      clearTimeout(ask.timer);
      emit({ key: ask.key, type: "ask", id: String(id), event: "answered" });
      // 阶段三·任务 4：旧「确认创建」子串代签发段已删除——字句永远不签发授权，
      // 云效写唯一入口 = 批准清单 POST /decisions/:id/approve（三闸并存，见 core/yunxiao-exec.ts）。
      ask.resolve(answerText && answerText !== "__cancel__" ? answerText : NO_ANSWER);
      return Response.json({ ok: true });
    },
    "POST /prompt": async (req): Promise<Response> => {
      // {id, message} 默认角色=当前阶段绑定；{id, role, message} 显式召唤（受门控）
      // ---------- F-1 对话即任务包：Pi Desk WebView 会话（x-desk-runner 头）→ 派回本机执行 ----------
      // 对话在哪发生，循环就在哪跑：客户端里的对话用客户端的 key+工具（个人 key 直连模型，
      // 本机工具直达），中心只做记账（结果回写会话历史+SSE 推流）。消除「客户端里说没有执行器」的绕圈。
      const deskRunner = req.headers.get("x-desk-runner")?.trim();
      const deskBody = deskRunner ? await req.clone().json().catch(() => ({} as any)) : {};
      if (deskRunner && !deskBody.steer) {
        const { enqueueDispatch } = await import("../core/dispatcher");
        try {
          const id = String(deskBody.id ?? "");
          const message = String(deskBody.message ?? "");
          const role = deskBody.role ? String(deskBody.role) : undefined;
          if (!id || !message.trim()) throw new Error("id/message 必填");
          const t0 = isConvId(id) ? convTicket(id) : upsert(id);
          const roleName0 = role ?? resolveStage((t0 as { kind?: TicketKind }).kind, getWorkflowFor(t0.project)[t0.stage], (t0 as { scale?: TicketScale }).scale, projectTypeOf(t0.project)).role;
          const task = enqueueDispatch(id, {
            stage: (t0 as { stage?: string }).stage ?? "developing",
            labels: ["task-package"],
            instruction: `[会话 ${id}${roleName0 ? ` · ${roleName0}` : ""}] ${message.slice(0, 2000)}`,
          });
          auditHere("prompt.desk", `${id}:${deskRunner}`, `task ${task.id} 派回本机执行`);
          return Response.json({ reply: "", async: true, deskTaskId: task.id, note: "本机执行中（你的 key + 你的电脑）——结果将实时推送到对话流" });
        } catch (e) {
          // 派发失败（如同票同阶段在途）→ 回退中心循环（老路径）
          auditHere("prompt.desk.fallback", String(deskBody.id ?? "?"), (e as Error).message.slice(0, 120));
        }
      }
      try {
        const { id, message, role, thinking, model, image, steer, msgId, dispatch: dispatchReq } = await req.json();
        const t = isConvId(id) ? convTicket(id) : upsert(id); // v11：c- 会话不落 state.json
        // 默认角色按分流后的绑定关系解析（PLAN-FE-BE-WORKFLOW P2.1）：前端工单 developing 默认落 fe-developer；
        // 显式传 role 仍照常（门控在 runRole）——前端 UI 批次会把「开始开发」按钮的显式 developer 改为默认解析，后端先保证默认路径正确
        let roleName = role ?? resolveStage((t as { kind?: TicketKind }).kind, getWorkflowFor(t.project)[t.stage], (t as { scale?: TicketScale }).scale, projectTypeOf(t.project)).role;
        if (!roleName) return Response.json({ error: `阶段 ${t.stage} 无绑定角色，显式传 role` }, { status: 400 });
        // ---------- G-R1 对话智能路由（仅独立会话 c-*；灰度，挂不上判定器则整段跳过=旧行为） ----------
        // 一次轻量分类（不跑工具）定三态：answer=只读角色直答 / to-ticket=写操作转工单（不直答） / ask=人工选角色。
        // 排除：插话（steer 是同一回合的补充，不换角色）、斜杠命令（扩展命令自管语义）、会话正忙（消息要入队，队列按会话线隔离，换角色会串线）。
        let dispatchInfo: DispatchDecision | undefined;
        const isConvMsg = Boolean(dispatch) && isConvId(id) && !steer && dispatchReq !== false && typeof message === "string" && Boolean(message.trim()) && !message.trim().startsWith("/");
        if (isConvMsg && dispatch) {
          const convKey = `${id}:${roleName}`;
          if (!ag.pendingQueue(convKey).length && !ag.sessions.get(convKey)?.agent.state.isStreaming) {
            const d = await dispatch.classify(message);
            auditHere("dispatch", `${id}:${d.action}`, `${d.role ?? "-"} ${d.reason}`);
            if (d.action !== "answer") {
              // to-ticket：写操作类诉求不直答（专业角色只在自己的工单阶段动手）；ask：候选角色交前端弹窗单选
              return Response.json({ reply: "", async: false, dispatch: d });
            }
            // answer：换到路由到的只读角色跑本轮——会话 key 沿用 convs 既有机制（id:role），角色边界（工具白名单×cwd）照常生效。
            // 空会话（尚无消息）把路由结果落进 conv 角色：会话身份随之稳定，刷新/重开仍能看到这轮答案；有内容的会话不动角色（不遮旧线）。
            if (d.role && d.role !== roleName) {
              try { if (!loadHist(`${id}:${roleName}`).length) patchConv(id, { role: d.role }); } catch { /* 落库失败不影响本轮 */ }
              roleName = d.role;
            }
            dispatchInfo = { ...d, role: roleName };
          }
        }
        auditHere("prompt", `${id}:${roleName}`, message.slice(0, 100)); // A2：对话审计（operator 由 kernel 上下文注入）
        // 超长输入前置校验：避免 GLM 400（内容超上下文）转成难懂的 502
        if (message.length > 200_000) return Response.json({ error: `消息过长（${message.length} 字符）。请精简后分批发送，或存为文件让 agent 用 read 读取。` }, { status: 400 });
        await ag.runRole(id, roleName, (thinking || model) ? { thinking, model } : undefined); // 建立/复用会话 + 门控校验
        const key = `${id}:${roleName}`;
        const session = ag.sessions.get(key)!;
        // PC-1 4.3：斜杠命令派发——扩展命令即时执行（pi 原生：流式中也可执行、不排队、自管模型交互）。
        // 未知命令给人话提示（此前：流式中 steer 抛 SDK 错、空闲时整条发给模型）。/clear 归 kernel，走下方原分支。
        const cmdText = message.trim();
        if (cmdText.startsWith("/") && cmdText !== "/clear" && !cmdText.startsWith("/clear ")) {
          const parsed = parseSlash(cmdText);
          const known = parsed ? listExtensionCommands(session).some((c) => c.name === parsed.name) : false;
          if (!parsed || !known) return Response.json({ error: `未知命令 ${cmdText.split(/\s+/)[0]}——不是内核或已装插件的命令；已注册命令见 ⌘K 命令面板「命令」组。` }, { status: 400 });
          ag.withAgentSlot(session.agent.state.model.provider, () => {
            ag.watchArm(key); // 命令可能经 sendMessage 触发模型回合——看门狗同口径武装
            return runExtensionCommand(session, parsed.name, parsed.args).then((ok) => { if (!ok) throw new Error(`命令 /${parsed.name} 执行失败`); });
          }, key).then(async () => { try { await session.waitForIdle(); } catch {} ag.watchStop(key); emit({ key: ag.ekey(key), type: "done" }); }) // 兕底 watchStop：不触发模型回合的命令收不到 agent_settled（回合收尾的 watchStop 不会走）
            .catch((e: any) => { ag.lastErrorOf.set(key, e.message ?? "command failed"); emit({ key: ag.ekey(key), type: "error", message: e.message ?? "命令执行失败" }); });
          return Response.json({ reply: "", command: parsed.name, async: true });
        }
        emit({ key: ag.ekey(key), type: "model", source: "accepted", provider: session.agent.state.model.provider, model: session.agent.state.model.id, thinking: "" }); // ponytail: 立即回 busy 帧——memSearch/排队期间 UI 打点不再空窗
        // 对话页直招 developer/reviewer 时，首条消息前注入前序产物摘要——对话和阶段执行拿同样的上下文
        const priorArts = Object.entries(t.artifacts ?? {}).filter(([, a]) => Boolean(a));
        // ponytail: 身份/产物注入不再独立成轮（旧实现 await 完整 LLM 回合 → 首条消息 /prompt 阻塞 30s+）——拼进首条用户消息头部，0 额外往返
        let injectPrefix = "";
        if (!session.agent.state.isStreaming && !ag.sessionPromptedInjected.has(`${key}#${curSeq(key)}`) && !loadHist(key, curSeq(key)).some((m) => m.who === "system" && m.text.includes("已注入"))) {
          ag.sessionPromptedInjected.add(`${key}#${curSeq(key)}`);
          // 工单身份必带（agent 由此知道去云效看哪个需求）；有产物再附产物全文
          const ident = `当前工单：${id}。本会话历史中出现的其他工单号与本任务无关，一切以 ${id} 为准（云效 workItemId 用 yunxiao_call/search_workitems 按编号查询）。`;
          const summary = priorArts.map(([st, a]: [string, any]) => `【${st}${a.verdict ? ` verdict=${a.verdict}` : ""}】${(a.reply ?? "").slice(0, 8000)}`).join("\n\n");
          // 设计文档物理路径（worktree docs/）——摘要之外给 read 入口，超长设计自己读全文
          const designHint = t.worktree ? `设计文档（如需全文）：在当前工作目录 find docs/ 找文件名含 ${id} 的设计文档并 read。` : "";
          const body = priorArts.length
            ? `以下是本工单的前序产物摘要（含需求设计/审查结论），作为后续工作的上下文：\n\n${summary}\n\n${designHint}\n${ident}`
            : `${ident} 这是新工单，暂无前序产物——用户指令会指向具体任务，涉及需求内容时先查云效。`;
          injectPrefix = `${body}\n\n---\n\n`;
          // P2.2 定向契约注入：前端工单 developing 阶段的首条消息带过滤后契约段（developing 非自动阶段不走 execStage，
          // 对话首条注入是契约流转的真正通道；与 UI devKickoffPrompt 双通道同源）。契约未就绪也注入提示（先做页面骨架）
          if (t.stage === "developing" && projectTypeOf(t.project) === "frontend") {
            try { injectPrefix += `## 后端 API 契约（定向注入，consumers 含本端）\n${(await contractInjectForTicket(String(id))).text}\n\n---\n\n`; }
            catch (e: any) { console.warn(`[contract] ${id} 契约注入失败（不阻断）:`, e?.message ?? e); }
          }
          appendHist(key, "system", priorArts.length ? `📎 已注入前序产物：${priorArts.map(([st]) => st).join("、")} + 工单身份（随首条消息注入）` : `📎 已注入工单身份：${id}（随首条消息注入）`);
        }
        // Hermes 同款：运行中插话 → 进 kernel 队列（卡片可视化，可删/上移），idle 后按序发出
        // /clear 特殊处理：立即清上下文+瘦 JSON（不排队）；旧行挪进 archive 子目录（对话仍在磁盘，不占会话列表）
        if (message.trim() === "/clear" || message.trim() === "/clear --history") {
          const keepDecisions = message.trim() === "/clear";
          const next = curSeq(key) + 1;
          const oldSeq = curSeq(key);
          const old = (() => { try { return readHistFile(histFile(key, oldSeq)); } catch { return null; } })();
          const decisions = keepDecisions ? (old?.decisions ?? []) : [];
          const seed = decisions.length ? { msgs: [{ at: new Date().toISOString(), role: key.slice(key.lastIndexOf(":") + 1), who: "system", text: `📎 本工单历史口径决议（/clear 继承，与这些结论冲突时先问用户）：\n${decisions.map((d) => `- ${d}`).join("\n")}` } as any] } : { msgs: [] };
          writeHist(key, next, { ...seed, decisions });
          setActiveSeq(key, next);
          ag.disposeSession(key);
          // ponytail: 旧行（>0 条消息）挪 archive 子目录——不在 /conversations 列出，磁盘可查；/clear --history 连决议都不带
          if (old && (old.msgs ?? []).length > 0) {
            try {
              const arcDir = join(HIST_DIR, "archive");
              mkdirSync(arcDir, { recursive: true });
              const oldFile = histFile(key, oldSeq);
              if (existsSync(oldFile)) renameSync(oldFile, join(arcDir, `${key.slice(0, key.lastIndexOf(":")).replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, "_")}__${key.slice(key.lastIndexOf(":") + 1)}__${oldSeq}.${Date.now()}.json`));
            } catch { /* 挪不动就留着，只是列表多一条 */ }
          }
          return Response.json({ reply: "", cleared: true, seq: next });
        }
        // ⚡立即插入：统一走 removeQueued（内存 + WAL 同步删，避免 drain 双发）
        if (steer && msgId) ag.removeQueued(key, msgId);
        // 三段语义：队列非空或已暂停 → 一律入队（不夺跳队首）；未暂停且队列有货 → 顺带恢复 drain
        // 空队列的暂停无意义（暂停只为了扣住已排队消息）——直接解除并直发，防「停止一次后所有消息静默滞留」
        if (!ag.pendingQueue(key).length && ag.isQueuePaused(key)) ag.resumeQueue(key);
        // 粘贴图落盘桥接：一次落盘，三通道共用——模型侧 image content 照发；文本附路径给 zai_vision_call 等路径型视觉工具。
        let imagePath: string | null = null;
        if (image) imagePath = ag.saveAttachment(image);
        const messageWithPath = imagePath ? `${message}\n\n[附件] 图片已保存: ${imagePath}` : message;
        if (!steer && (ag.pendingQueue(key).length || ag.isQueuePaused(key))) {
          ag.enqueueQueued(key, messageWithPath, image);
          if (!ag.isQueuePaused(key)) ag.drainQueue(key, session);
          const q = ag.pendingQueue(key);
          // 队列卡全文返回：UI 展示/插话都用原文，后端不再 slice 截断（截断会让「插话」把半截话发进模型）
          return Response.json({ reply: "", queued: true, queue: q.map((x) => ({ id: x.id, text: x.text })) });
        }
        if (session.agent.state.isStreaming) {
          // ⚡ steer：当前轮工具调用结束即送达（同一任务内生效，不等整个任务完成）——pi SDK 原生插话通道
          if (steer) {
            appendHist(key, "user", message, image);
            session.steer(messageWithPath, ag.toImages(image)).catch((e: any) => { ag.lastErrorOf.set(key, e.message ?? "steer failed"); });
            return Response.json({ reply: "", steered: true });
          }
          const q = ag.pendingQueue(key);
          ag.enqueueQueued(key, messageWithPath, image); // 入队即落盘（pending WAL），kernel 重启不丢
          ag.drainQueue(key, session); // 挂后台：idle 后自动按序发
          // 队列卡全文返回（与上方入队分支同口径）
          return Response.json({ reply: "", queued: true, queue: q.map((x) => ({ id: x.id, text: x.text })) });
        }
        appendHist(key, "user", message, image);
        if (isConvId(id)) touchConv(id); // 会话列表 updatedAt
        const images = image ? [{ type: "image" as const, data: image.replace(/^data:\w+\/\w+;base64,/, ""), mimeType: image.startsWith("data:image/png") ? "image/png" : "image/jpeg" }] : undefined;
        // ponytail: 记忆每轮注入（对标 Hermes）——冷启动全量之外，每条 user 消息按消息内容检索 4 条，长会话新纠偏即时生效（写读对称）
        // mem0 不可达静默跳过（与冷启动一致）；命中不落盘 UI（渲染层 stripMemoryBlock 已剥除）
        // G4：续会话恢复/压缩后（memoryDirty）→ 本轮改注入完整 role-tuned 块（框架+日期）；
        // 常规轮次仍按消息内容检索，但统一经 renderMemoryBlock 渲染（框架行 + 每条日期）。
        let memPrefix = "";
        if (!ag.isGlobalConv(key)) {
          const mc2 = ((): MemCfg | null => { try { return memCfgOf(join(WF_ROOT, "memory.json"), workspaceConfigFile(t.project ?? getCurrentWorkspace())); } catch { return null; } })();
          if (mc2) {
            if (ag.takeMemoryDirty(key)) {
              memPrefix = await ag.buildMemoryBlock({ ticketId: id, roleName, project: t.project ?? getCurrentWorkspace() });
            } else {
              // ponytail: 检索不阻塞发送（3s 超时也嫌久）——与 prompt 竞速，慢了就本轮不带记忆
              const hits = await Promise.race([memSearch(mc2, message.slice(0, 500), 4).catch(() => []), new Promise<[]>((r) => setTimeout(() => r([] as never), 1200))]);
              memPrefix = renderMemoryBlock(hits);
            }
          }
        }
        // 异步执行：/prompt 立即返回，客户端通过 SSE 和 /history 轮询获取生成过程与结果
        // （同步等待会在 Bun idleTimeout 255s 时掐断连接——"对话莫名中断"的根因）
        // ponytail: 终态帧必发——prompt 异常路径只 lastErrorOf 不发 SSE，UI busy 永挂（借鉴 Wa-PiAgent 委派终态帧必发）
        // ponytail: watchdog 在排队期间计时会误杀未启动的会话（并发>2 时第 3 个工单等槽 >2min 即被 abort）——获槽后重置计时
        // 有进行中计划卡的会话：每轮提醒工具上报纪律（首次创建靠工具表自明，不无条件注入省 token）
        // 文案规格钉死（PLAN-CARD-REDESIGN §5.2）；正文 PLAN 块仍作兜底解析
        const planHint = getPlanState(key).active?.status === "active"
          ? "[计划卡] 创建或更新任务计划时调用 set_plan 工具（标题 + 步骤文本数组）；某步开始、完成或失败时调用 update_step 上报该步真实状态（pending/doing/done/failed）。不要靠在正文重发 PLAN:/STEP 文本块来同步进度；正文中的计划文本仅作兜底解析。\n"
          : "";
        // 合并收尾提示：工单钉了 worktree 且处于收尾阶段（testing/cased/done）时提醒可用合并提案
        const mergeHint = t.worktree && ["testing", "cased", "done"].includes(t.stage)
          ? "[合并收尾] 工单已到收尾阶段：如需合并 feature 分支，调用 propose_gitlab_merge 起草合并提案（系统会做纯净自检并弹批准卡）。不要直接 push 或在文本里征求合并确认。\n"
          : "";
        ag.withAgentSlot(session.agent.state.model.provider, () => {
          ag.watchArm(key); // 获得槽位：看门狗每轮重武装（watchTouch 只拨表不武装——复用会话第 2+ 轮裸奔，静默断流永无终态）
          // 发送前 kernel 轨压缩检查（批次 4 双轨压缩；压缩失败自动继续发送）
          return ag.maybeCompactBeforeSend(key, session).then(() =>
            session.prompt(`${injectPrefix}${memPrefix}${planHint}${mergeHint}${messageWithPath}`, images ? { images } : undefined)
          ).catch((e: any) => {
            const msg = e.message ?? "prompt failed";
            ag.lastErrorOf.set(key, msg);
            emit({ key: ag.ekey(key), type: "error", message: msg });
          })
        }, key).then(async () => {
          try { await session.waitForIdle(); } catch {}
          emit({ key: ag.ekey(key), type: "done" }); // 终态帧必发：即使 agent_end 被静默断流吞掉，UI 也不挂 busy（与 scheduler runPromptSafe 无条件发 done 同口径，重复 done UI 已兼容）
        });
        return Response.json({ reply: "", async: true, ...(dispatchInfo ? { dispatch: dispatchInfo } : {}) });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    // PC-1 4.3：扩展命令列表（⌘K 面板数据源）——只读；会话不存在时先建（绑定后命令才注册得上）
    "GET /commands": async (req) => {
      try {
        const url = new URL(req.url);
        const id = url.searchParams.get("id") ?? "";
        const role = url.searchParams.get("role") ?? undefined;
        const t = isConvId(id) ? convTicket(id) : upsert(id);
        const roleName = role ?? resolveStage((t as { kind?: TicketKind }).kind, getWorkflowFor(t.project)[t.stage], (t as { scale?: TicketScale }).scale, projectTypeOf(t.project)).role;
        if (!roleName) return Response.json({ error: `阶段 ${t.stage} 无绑定角色，显式传 role` }, { status: 400 });
        await ag.runRole(id, roleName);
        const session = ag.sessions.get(`${id}:${roleName}`)!;
        // 拉列表不产生回合事件 → 立即停看门狗（建会话时 watchStart 已武装；不停则 2 分钟后误报僵死并强杀会话）
        ag.watchStop(`${id}:${roleName}`);
        return Response.json({ id, role: roleName, commands: listExtensionCommands(session) });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
    // PC-1 4.3：执行扩展命令（name 经 G7 式参数路由传入；args 自由文本）。立即返回，模型回合走 SSE/watchdog 同口径
    "POST /commands/:name": async (req) => {
      try {
        const name = routeParam(req, "name");
        const { id, role, args } = await req.json().catch(() => ({}) as any);
        if (!id || !name) return Response.json({ error: "需要 id 与命令名" }, { status: 400 });
        const t = isConvId(id) ? convTicket(id) : upsert(id);
        const roleName = role ?? resolveStage((t as { kind?: TicketKind }).kind, getWorkflowFor(t.project)[t.stage], (t as { scale?: TicketScale }).scale, projectTypeOf(t.project)).role;
        if (!roleName) return Response.json({ error: `阶段 ${t.stage} 无绑定角色，显式传 role` }, { status: 400 });
        await ag.runRole(id, roleName);
        const key = `${id}:${roleName}`;
        const session = ag.sessions.get(key)!;
        auditHere("command", `${id}:${roleName}`, `/${name} ${String(args ?? "").slice(0, 100)}`);
        const known = listExtensionCommands(session).some((c) => c.name === name);
        if (!known) return Response.json({ error: `未知命令 /${name}——已注册命令见 ⌘K 命令面板` }, { status: 404 });
        ag.withAgentSlot(session.agent.state.model.provider, () => {
          ag.watchArm(key);
          return runExtensionCommand(session, name, String(args ?? "")).then((ok) => { if (!ok) throw new Error(`命令 /${name} 执行失败`); });
        }, key).then(async () => { try { await session.waitForIdle(); } catch {} ag.watchStop(key); emit({ key: ag.ekey(key), type: "done" }); }) // 兕底 watchStop：同 /prompt 斜杠分支，不触发模型回合的命令无人停看门狗
          .catch((e: any) => { ag.lastErrorOf.set(key, e.message ?? "command failed"); emit({ key: ag.ekey(key), type: "error", message: e.message ?? "命令执行失败" }); });
        return Response.json({ ok: true, command: name, async: true });
      } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
    },
});
