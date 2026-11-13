// icons.tsx — P0 还债：16px 线性图标，统一 1.5 描边，替代散落的 Unicode 杂符
// 规则：fill none / stroke currentColor / 16 viewBox；命名与导航 tab id 对齐
const PATHS: Record<string, string> = {
  board: `<rect x="2" y="2.5" width="5" height="11" rx="1"/><rect x="9" y="2.5" width="5" height="7" rx="1"/><path d="M9 12.5h5"/>`,
  chat: `<path d="M2.5 4A1.5 1.5 0 0 1 4 2.5h8A1.5 1.5 0 0 1 13.5 4v6A1.5 1.5 0 0 1 12 11.5H8l-3.5 3v-3H4A1.5 1.5 0 0 1 2.5 10V4z"/>`,
  schedule: `<circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.5l2.5 1.5"/>`,
  mcp: `<path d="M8 2l6 6-6 6-6-6 6-6z"/>`,
  memory: `<circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="2"/>`,
  knowledge: `<path d="M3 2.5h7l3 3v8H3v-11z"/><path d="M10 2.5v3h3"/>`,
  providers: `<circle cx="8" cy="8" r="5.5"/><path d="M8 5.5v5M5.5 8h5"/>`,
  skills: `<path d="M8 2l1.8 4.2L14 8l-4.2 1.8L8 14l-1.8-4.2L2 8l4.2-1.8L8 2z"/>`,
  roles: `<circle cx="8" cy="5.5" r="2.5"/><path d="M3 13.5c0-2.5 2.2-4 5-4s5 1.5 5 4"/>`,
  wecom: `<path d="M3 6h8M8 3l3 3-3 3"/><path d="M13 10H5M8 7l-3 3 3 3"/>`,
  chev: `<path d="M6 3.5L10.5 8 6 12.5"/>`,
  back: `<path d="M13 8H3M7 4L3 8l4 4"/>`,
  wt: `<path d="M5 2L4 14M12 2l-1 12M2 6h12M2 10h12"/>`,
  archive: `<rect x="2" y="3" width="12" height="4" rx="1"/><path d="M3.5 7v6h9V7M6 10h4"/>`,
  close: `<path d="M4 4l8 8M12 4l-8 8"/>`,
  play: `<path d="M5 3l8 5-8 5V3z"/>`,
  trash: `<path d="M3 4.5h10M6 4.5V2.5h4v2M4.5 4.5l1 9h5l1-9"/>`,
  more: `<circle cx="3.5" cy="8" r="1"/><circle cx="8" cy="8" r="1"/><circle cx="12.5" cy="8" r="1"/>`,
};

export function Ico({ name, size = 16, className }: { name: string; size?: number; className?: string }) {
  return <svg
    className={className}
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.5}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
    dangerouslySetInnerHTML={{ __html: PATHS[name] ?? "" }}
  />;
}
