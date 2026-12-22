// build.js — esbuild 打包：主进程 + preload（renderer 为原生 html/js 免打包）
// agent-core 直接引用主仓库 runner-client/agent.ts（零拷贝复用——协议/工具执行/能力自检单源）
const esbuild = require("esbuild");
const path = require("node:path");
const fs = require("node:fs");

const here = __dirname;
const repo = path.resolve(here, "..");

Promise.all([
  esbuild.build({
    entryPoints: [path.join(here, "src/main.ts")],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    outfile: path.join(here, "dist/main.js"),
    external: ["electron"],
    sourcemap: "inline",
    // agent.ts 末尾 import.meta.main 自跑入口：CJS 无 import.meta；桌面版生命周期由 main.ts 控制——打包时替为 false
    define: { "import.meta.main": "false" },
  }),
  esbuild.build({
    entryPoints: [path.join(here, "src/preload.ts")],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    outfile: path.join(here, "dist/preload.js"),
    external: ["electron"],
    sourcemap: "inline",
  }),
]).then(() => {
  fs.cpSync(path.join(here, "src/renderer"), path.join(here, "dist/renderer"), { recursive: true });
  // D-4 本地优先：看板产物打进 app（本地 server 静态源 = 主仓库 dist/ui 最新构建）
  fs.cpSync(path.join(repo, "dist/ui"), path.join(here, "dist/ui"), { recursive: true });
  console.log("build ok");
});
