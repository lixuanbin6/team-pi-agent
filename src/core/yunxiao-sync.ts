// yunxiao-sync.ts — 云效对接：状态直编回写 + 子任务自动关联（自 core/agent.ts 拆出，PLAN-v12 E 组工程收尾）
// 边界：只依赖 tickets/workspace/paths/yunxiao-team 叶子模块，不 import agent.ts（防成环）；SSE 事件由调用方（advance 等）发。
import { WF_ROOT } from "./paths";
import { loadState, saveState } from "./tickets";
import { getCurrentWorkspace } from "./workspace";
import { getYunxiaoTeamDefaults, isYunxiaoTicketId, resolveYunxiaoConfig, yunxiaoApiBase } from "../yunxiao-team";

// 云效子项查询缓存（工单号 → {items, at}），5 分钟
export const yxChildCache = new Map<string, { at: number; items: { serial: string; subject: string; status: string; assignee: string; url: string }[] }>();
// ponytail: 状态名 → 云效状态 identifier（探索者空间 Task 类型实测映射；Req 类可能不同，失败静默）
// 状态名 -> 云效状态 identifier：团队事实，单一真相源在 yunxiao-team.ts
// D-2：团队状态映射动态化（模块加载期快照会导致配置改后不生效——改调用时取）
const yxStatusMap = (): Record<string, string> => getYunxiaoTeamDefaults().statusIds;
// ponytail: 直编云效状态 = 本地镜像 + REST 回写（PUT workitems/:id {status}，实测空 200 即成功）；不弹闸门（单字段状态流转低风险）
export async function syncYunxiaoStatus(id: string, statusName: string): Promise<{ ok: boolean; message: string }> {
  try {
    if (!isYunxiaoTicketId(id) || !statusName) return { ok: false, message: "" };
    const { resolveYunxiaoToken } = await import("./secret-resolver");
    const tok = resolveYunxiaoToken() ?? "";
    if (!tok) return { ok: false, message: "云效 token 未配置（团队设置 → 云效）" };
    // 按工单所属工作区解析空间配置（不看进程级 env：那由最后建会话的工作区决定，多工作区会串）
    const yx = resolveYunxiaoConfig(loadState().tickets[id]?.project, getCurrentWorkspace, WF_ROOT);
    const org = yx.orgId;
    const H = { "x-yunxiao-token": tok, "content-type": "application/json" };
    const base = yunxiaoApiBase(org);
    const cond = (sn: string) => JSON.stringify({ conditionGroups: [[{ className: "string", fieldIdentifier: "serialNumber", format: "input", operator: "CONTAINS", toValue: null, value: [sn] }]] });
    let parentId = "";
    for (const cat of ["Req", "Task"]) {
      const r: any = await (await fetch(`${base}/workitems:search`, { method: "POST", headers: H, body: JSON.stringify({ spaceId: yx.spaceId, category: cat, conditions: cond(id) }) })).json();
      const found: any[] = Array.isArray(r) ? r : (r.workitems ?? r.items ?? []);
      parentId = found.find((x: any) => x.serialNumber === id)?.id ?? "";
      if (parentId) break;
    }
    if (!parentId) return { ok: false, message: "云效未找到该工单" };
    const sid = yxStatusMap()[statusName] ?? statusName;
    const res = await fetch(`${base}/workitems/${parentId}`, { method: "PUT", headers: H, body: JSON.stringify({ status: sid }) });
    // 400 = 云效拒绝流转（同状态/非法迁移，云效状态机管辖）——明确报给 UI，不静默
    if (res.status === 400) {
      const detail = (await res.json().catch(() => ({})))?.errorMessage ?? "云效拒绝该状态流转";
      return { ok: false, message: detail };
    }
    if (!res.ok && res.status !== 200 && res.status !== 204) return { ok: false, message: `回写失败 HTTP ${res.status}` };
    yxChildCache.delete(id);
    // ponytail: 顺手把云效侧负责人回填本地（看板「负责人」列的数据源——首次下拉回写后就有值）
    try {
      const w: any = await (await fetch(`${base}/workitems/${parentId}`, { headers: H })).json().then((d) => d?.workitem ?? d);
      const name = w?.assignedTo?.name ?? "";
      if (name) { const st = loadState(); if (st.tickets[id]) { st.tickets[id]!.yxAssignee = name; saveState(st); } }
    } catch {}
    return { ok: true, message: "" };
  } catch (e: any) { return { ok: false, message: e.message }; }
}

const yxPairLock = new Set<string>();
export async function autoPairRelated(serial: string): Promise<string[]> {
  if (yxPairLock.has(serial)) return [];
  yxPairLock.add(serial);
  try {
    const { resolveYunxiaoToken } = await import("./secret-resolver");
    const tok = resolveYunxiaoToken() ?? "";
    if (!tok) return [];
    // serial 是云效编号：先按编号找到本地工单拿它的工作区；找不到则用当前工作区
    const proj = Object.values(loadState().tickets).find((t) => t.id === serial)?.project;
    const yx = resolveYunxiaoConfig(proj, getCurrentWorkspace, WF_ROOT);
    const org = yx.orgId;
    const space = yx.spaceId;
    const H = { "x-yunxiao-token": tok, "content-type": "application/json" };
    const base = yunxiaoApiBase(org);
    const cond = JSON.stringify({ conditionGroups: [[{ className: "string", fieldIdentifier: "serialNumber", format: "input", operator: "CONTAINS", toValue: null, value: [serial] }]] });
    const r: any = await (await fetch(`${base}/workitems:search`, { method: "POST", headers: H, body: JSON.stringify({ spaceId: space, category: "Req", conditions: cond }) })).json();
    const found: any[] = Array.isArray(r) ? r : (r.workitems ?? r.items ?? []);
    const selfId = found.find((x: any) => x.serialNumber === serial)?.id ?? "";
    if (!selfId) return [];
    const sibs: string[] = [];
    for (const rel of await (await fetch(`${base}/workitems/${selfId}/relationRecords?relationType=SUB`, { headers: H })).json() ?? []) {
      const w: any = await (await fetch(`${base}/workitems/${rel.resourceId}`, { headers: H })).json().then((d: any) => d?.workitem ?? d).catch(() => null);
      if (w?.serialNumber) sibs.push(w.serialNumber);
    }
    const s = loadState();
    const me = s.tickets[serial];
    if (!me) return [];
    const paired: string[] = [];
    for (const sib of sibs) {
      if (s.tickets[sib]) {
        paired.push(sib);
        const a = new Set(me.related ?? []); a.add(sib); me.related = [...a];
        const o = s.tickets[sib];
        const b = new Set(o.related ?? []); b.add(serial); o.related = [...b];
      }
    }
    if (paired.length) { me.updatedAt = new Date().toISOString(); saveState(s); }
    return paired;
  } catch { return []; }
  finally { yxPairLock.delete(serial); }
}
