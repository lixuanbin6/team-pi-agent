// yunxiao-mcp-client.ts — 云效 MCP stdio 客户端（统一决策阶段三·任务 1）
//
// 自 pi-workflows-bootstrap/extensions/yunxiao-write.ts:17-81 移植 StdioMcp（行为对齐），
// 三点 kernel 适配：
//   ①callToolResult 的 {text,isError} 改为三态 McpCallResult（接口节钉死不得改名）——
//     business=isError 真返回/协议层明确拒绝（结果确定）；timeout=调用超时（默认 120s）；
//     transport=进程崩溃/spawn 失败/写入失败/通道不可用（结果未知）。三态是执行器
//     歧义判定的输入：business→failed 停批，timeout/transport→verify 停批。
//   ②删写窗口令牌逻辑（YUNXIAO_TOKEN_UNTIL/YUNXIAO_WRITE_DRAFT 属旧入口，任务 4 退出；
//     写授权改由 approveItems→checkActionAllowed→guardedWrite 三闸承担，客户端不再自设闸）。
//   ③command/args 构造注入（测试 spawn 仓内 fixture 假桩，不连真实服务）；
//     默认仍为 npx -y alibabacloud-devops-mcp-server，initialize 90s / call 120s 同扩展。
//
// TEAM_PI_MCP_CALL_TIMEOUT_MS 仅为测试钩子（收窄 120s 超时），生产不得设置。
import { spawn, type ChildProcess } from "node:child_process";

const SERVER_CMD = "npx";
const SERVER_ARGS = ["-y", "alibabacloud-devops-mcp-server"];
const INIT_TIMEOUT_MS = 90_000;
const CALL_TIMEOUT_MS = 120_000;
// 白名单同扩展：create/update 工单 + 评论；attachment 上传需要时再放
const ALLOWED = /^create_work_item$|^update_work_item$|^create_work_item_comment$/;

// ---------- 三态结果（接口节钉死，不得改名）----------
export type McpFailKind = "business" | "timeout" | "transport";
export type McpCallResult = { ok: true; text: string } | { ok: false; kind: McpFailKind; text: string };

type JsonRpcResp = { id?: number | string | null; result?: unknown; error?: { message?: string } };
/** rpc 的三种出路：应答 / 超时 / 崩溃（进程退出、spawn 失败、写入失败）——绝不用 reject 表达远端结果 */
type RpcOutcome = { t: "resp"; r: JsonRpcResp } | { t: "timeout"; ms: number } | { t: "crash"; message: string };
type Waiter = (o: RpcOutcome) => void;

/** 带 kind 的内部错误：ready()（initialize）失败向上标注意图，call 统一转三态 */
class McpError extends Error {
  constructor(readonly kind: McpFailKind, message: string) { super(message); }
}

export class YunxiaoMcpClient {
  private command: string;
  private args: string[];
  private child: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, Waiter>();
  private buffer = "";
  private inited: Promise<void> | null = null;

  constructor(opts?: { command?: string; args?: string[] }) {
    this.command = opts?.command ?? SERVER_CMD;
    this.args = opts?.args ?? SERVER_ARGS;
  }

  /** 测试钩子：收窄调用超时（默认 120s 同扩展）；逐次读取便于用例内改 env */
  private callTimeoutMs(): number {
    const raw = Number(process.env.TEAM_PI_MCP_CALL_TIMEOUT_MS ?? 0);
    return Number.isFinite(raw) && raw > 0 ? raw : CALL_TIMEOUT_MS;
  }

  private ensureChild(): ChildProcess {
    if (this.child && this.child.exitCode === null) return this.child;
    const child = spawn(this.command, this.args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
    child.stdout!.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString();
      let idx: number;
      while ((idx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line.startsWith("{")) continue;
        try {
          const msg = JSON.parse(line) as JsonRpcResp;
          if (typeof msg.id === "number" && this.pending.has(msg.id)) { this.pending.get(msg.id)!({ t: "resp", r: msg }); this.pending.delete(msg.id); }
        } catch { /* 非 JSON 行忽略 */ }
      }
    });
    // 进程崩溃/spawn 失败：所有在途调用按 transport 兜底（结果未知），并复位会话状态。
    // 处理器绑定所属子进程实例：close() 后旧进程的 exit 事件不得误伤重建后的新会话。
    const self = child;
    const failPending = (message: string) => {
      if (this.child !== self) return; // 已被 close/重建取代，事件过时
      this.child = null;
      this.inited = null;
      for (const [id, w] of [...this.pending]) { w({ t: "crash", message }); this.pending.delete(id); }
    };
    child.on("exit", () => failPending("云效 MCP 进程退出"));
    child.on("error", (err) => failPending(`云效 MCP 进程启动失败: ${err.message}`));
    this.child = child;
    return child;
  }

  private rpc(method: string, params: Record<string, unknown> | undefined, timeoutMs: number): Promise<RpcOutcome> {
    const child = this.ensureChild();
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ t: "timeout", ms: timeoutMs }); }, timeoutMs);
      this.pending.set(id, (o) => { clearTimeout(timer); resolve(o); });
      try {
        child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
      } catch (err) {
        // 写入失败（进程已死 EPIPE 等）= 连接失败 → transport
        this.pending.delete(id);
        clearTimeout(timer);
        resolve({ t: "crash", message: `写入云效 MCP 失败: ${(err as Error).message}` });
      }
    });
  }

  /** initialize（90s 超时同扩展）；失败即清缓存，下次调用重试握手而非永久卡死 */
  private async ready(): Promise<void> {
    this.inited ??= (async () => {
      const init = await this.rpc(
        "initialize",
        { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "team-pi-agent", version: "0.1.0" } },
        INIT_TIMEOUT_MS,
      );
      if (init.t === "timeout") throw new McpError("timeout", `云效 MCP initialize 超时 (${INIT_TIMEOUT_MS / 1000}s)`);
      if (init.t === "crash") throw new McpError("transport", init.message);
      if (init.r.error) throw new McpError("transport", init.r.error.message ?? "initialize 失败");
      this.child!.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    })();
    try {
      await this.inited;
    } catch (err) {
      this.inited = null; // 不缓存失败：通道恢复后下次调用重新握手
      throw err;
    }
  }

  /**
   * 白名单同扩展（create/update/comment）；名单外同步抛错——那是编程错误，
   * 不是远端结果，不属于三态（与扩展 callToolResult 的拒绝口径一致）。
   */
  call(tool: string, args: Record<string, unknown>): Promise<McpCallResult> {
    if (!ALLOWED.test(tool)) throw new Error(`拒绝调用 ${tool}：写客户端只允许 create_work_item/update_work_item/create_work_item_comment`);
    return (async (): Promise<McpCallResult> => {
      try {
        await this.ready();
      } catch (err) {
        if (err instanceof McpError) return { ok: false, kind: err.kind, text: err.message };
        return { ok: false, kind: "transport", text: (err as Error).message };
      }
      const r = await this.rpc("tools/call", { name: tool, arguments: args }, this.callTimeoutMs());
      if (r.t === "timeout") return { ok: false, kind: "timeout", text: `云效 MCP ${tool} 超时 (${r.ms / 1000}s)——结果未知，按待核实处理` };
      if (r.t === "crash") return { ok: false, kind: "transport", text: r.message };
      // JSON-RPC 协议层 error（如 Invalid params）：请求已达且被明确拒绝，操作确定未执行
      // → 与 isError 同归 business（确定失败），而非结果未知的 transport
      if (r.r.error) return { ok: false, kind: "business", text: r.r.error.message ?? `${tool} 失败` };
      const result = r.r.result as { content?: { type: string; text?: string }[]; isError?: boolean } | undefined;
      const text = (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n") || JSON.stringify(r.r.result);
      // isError 真返回（isError:true 在 JSON-RPC 层也是「正常返回」）= 云效明确拒绝 → business
      if (result?.isError === true) return { ok: false, kind: "business", text };
      return { ok: true, text };
    })();
  }

  close(): void {
    if (this.child && this.child.exitCode === null) this.child.kill();
    this.child = null;
    this.inited = null;
    this.pending.clear();
    this.buffer = "";
  }
}
