// yunxiao.ts — 云效 REST 直连（搜索/子项/状态回写/关联配对）+ 写闸门状态
// 写闸门：agent 起草 → 人 confirm（签发一次性 10min 写令牌）→ 扩展放行 create/update
import { join } from "node:path";
import { loadState, saveState } from "./tickets";

// 云效子项查询缓存（工单号 → {items, at}），5 分钟
export const yxChildCache = new Map<string, { at: number; items: { serial: string; subject: string; status: string; assignee: string; url: string }[] }>();
// ponytail: 状态名 → 云效状态 identifier（探索者空间 Task 类型实测映射；Req 类可能不同，失败静默）
const YX_STATUS_MAP: Record<string, string> = { "未开始": "f98acc0cbd850d327325903227", "进行中": "100010", "已完成": "100014", "已阻塞": "100012" };
// ponytail: 直编云效状态 = 本地镜像 + REST 回写（PUT workitems/:id {status}，实测空 200 即成功）；不弹闸门（单字段状态流转低风险）

const yxPairLock = new Set<string>();
// ponytail: 云效写草稿来源会话——写工具（yunxiao_create_task 等）发起时盖印，/yunxiao/confirm 回传 src 给 UI 路由续跑（此前回 UI selected，弹窗确认回错对话）
export let yunxiaoDraftSrc = "";
export const setYunxiaoDraftSrc = (v: string) => { yunxiaoDraftSrc = v; };

export async function syncYunxiaoStatus(id: string, statusName: string): Promise<{ ok: boolean; message: string }> {
  try {
    if (!/^HLKCRM-\d+$/.test(id) || !statusName) return { ok: false, message: "" };
    const tok = process.env.YUNXIAO_ACCESS_TOKEN ?? "";
    if (!tok) return { ok: false, message: "未配置 YUNXIAO_ACCESS_TOKEN" };
    const cfg = (() => { try { return JSON.parse(process.env.YUNXIAO_SPACE_CONFIG ?? "{}"); } catch { return {}; } })();
    const org: string = cfg.orgId ?? "68b533edefefeec54ed622b6";
    const H = { "x-yunxiao-token": tok, "content-type": "application/json" };
    const base = `https://openapi-rdc.aliyuncs.com/oapi/v1/projex/organizations/${org}`;
    const cond = (sn: string) => JSON.stringify({ conditionGroups: [[{ className: "string", fieldIdentifier: "serialNumber", format: "input", operator: "CONTAINS", toValue: null, value: [sn] }]] });
    let parentId = "";
    for (const cat of ["Req", "Task"]) {
      const r: any = await (await fetch(`${base}/workitems:search`, { method: "POST", headers: H, body: JSON.stringify({ spaceId: cfg.spaceId ?? "f9464a01e909d4da2a63b54e5d", category: cat, conditions: cond(id) }) })).json();
      const found: any[] = Array.isArray(r) ? r : (r.workitems ?? r.items ?? []);
      parentId = found.find((x: any) => x.serialNumber === id)?.id ?? "";
      if (parentId) break;
    }
    if (!parentId) return { ok: false, message: "云效未找到该工单" };
    const sid = YX_STATUS_MAP[statusName] ?? statusName;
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

export async function autoPairRelated(serial: string): Promise<string[]> {
  if (yxPairLock.has(serial)) return [];
  yxPairLock.add(serial);
  try {
    const tok = process.env.YUNXIAO_ACCESS_TOKEN ?? "";
    if (!tok) return [];
    const cfg = (() => { try { return JSON.parse(process.env.YUNXIAO_SPACE_CONFIG ?? "{}"); } catch { return {}; } })();
    const org: string = cfg.orgId ?? "68b533edefefeec54ed622b6";
    const space: string = cfg.spaceId ?? "f9464a01e909d4da2a63b54e5d";
    const H = { "x-yunxiao-token": tok, "content-type": "application/json" };
    const base = `https://openapi-rdc.aliyuncs.com/oapi/v1/projex/organizations/${org}`;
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
