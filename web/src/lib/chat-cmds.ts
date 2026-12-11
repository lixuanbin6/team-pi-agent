// chat-cmds.ts — PC-1 4.3：当前会话（id+role）共享点
// Chat 挂载/换线时登记，⌘K 命令面板据此拉取扩展命令（模块级单例，与 lib/sse 同风格；不经 props 层层下钻）
export type ChatCmdRef = { id: string; role: string };
let cur: ChatCmdRef | null = null;
export function setChatCmdRef(r: ChatCmdRef | null): void { cur = r; }
export function getChatCmdRef(): ChatCmdRef | null { return cur; }
