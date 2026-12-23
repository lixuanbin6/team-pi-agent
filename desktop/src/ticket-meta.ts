// ticket-meta.ts — 工单元数据轻查（中心 state.json → {project, worktree, worktreeBranch}）
export interface TicketMeta { project?: string; worktree?: string }

export async function loadState(ticketId: string, center: string, token: string): Promise<TicketMeta | null> {
  try {
    const res = await fetch(`${center}/state`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) return null;
    const d = (await res.json()) as { tickets?: Record<string, TicketMeta> };
    return d.tickets?.[ticketId] ?? null;
  } catch { return null; }
}
