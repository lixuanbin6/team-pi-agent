export const base = import.meta.env.DEV ? "/api" : "";

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(base + path, body === undefined ? undefined : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({ error: r.statusText }));
  if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
  return data as T;
}
