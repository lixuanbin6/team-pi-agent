import { extname, resolve, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
};
export const contentType = (file: string) => TYPES[extname(file)] ?? "application/octet-stream";

export function uiFile(root: string, pathname: string): string | null {
  const rel = decodeURIComponent(pathname.replace(/^\/ui\/?/, "")) || "index.html";
  const file = resolve(root, rel);
  const base = resolve(root);
  return file === base || file.startsWith(base + sep) ? file : null;
}
