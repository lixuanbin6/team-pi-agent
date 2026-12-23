// renderer.js — 两态页面：未配置=向导；已配置=状态页。经 window.desk（preload 白名单桥）通信
const $ = (id) => document.getElementById(id);
const dotCls = (s) => s === "online" ? "dot-ok" : s === "error" ? "dot-bad" : "dot-wait";
const dotTxt = (s) => s === "online" ? "🟢 在线" : s === "error" ? "🔴 出错" : "🟡 连接中";

function render(s) {
  if (!s.configured) {
    $("wizard").classList.remove("hidden");
    $("statusPage").classList.add("hidden");
    return;
  }
  $("wizard").classList.add("hidden");
  $("statusPage").classList.remove("hidden");
  $("stStatus").textContent = dotTxt(s.status);
  $("stStatus").className = dotCls(s.status);
  $("stCenter").textContent = s.center || "—";
  $("stName").textContent = s.name || "—";
}

let useToken = false;
let useInvite = false;
const toggleField = (id, on) => $(id).classList.toggle("hidden", !on);
$("lnk-invite").addEventListener("click", (e) => { e.preventDefault(); useInvite = !useInvite; toggleField("f-invite", useInvite); });
$("lnk-token").addEventListener("click", (e) => { e.preventDefault(); useToken = !useToken; toggleField("f-token", useToken); });

$("btnConnect").addEventListener("click", async () => {
  const center = $("center").value.trim();
  const name = $("name").value.trim();
  const password = $("password").value.trim();
  const token = $("token").value.trim();
  const invite = $("invite").value.trim();
  $("err").textContent = "";
  if (!center) { $("err").textContent = "中心地址必填"; return; }
  if (useInvite) {
    if (!invite || !name || password.length < 8) { $("err").textContent = "邀请码/用户名必填，密码至少 8 位"; return; }
  } else if (useToken) {
    if (!name || !token) { $("err").textContent = "用户名与 token 必填"; return; }
  } else {
    if (!name || !password) { $("err").textContent = "用户名与密码必填"; return; }
  }
  $("btnConnect").disabled = true;
  try {
    let tokenOut = token;
    if (useInvite) {
      // 邀请码注册 → 拿会话 token
      const res = await fetch(center.replace(/\/+$/, "") + "/auth/register", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: invite, name, password }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? `注册失败（${res.status}）`);
      tokenOut = body.token;
    }
    await window.desk.connect(useToken ? { center, token, name } : { center, name, password: useInvite ? undefined : password, token: useInvite ? tokenOut : undefined });
  } catch (e) {
    $("err").textContent = String(e?.message ?? e);
  }
  $("btnConnect").disabled = false;
});

$("btnBoard").addEventListener("click", () => window.desk.openBoard());
$("btnAbout").addEventListener("click", () => {
  $("statusPage").classList.add("hidden");
  $("aboutPage").classList.remove("hidden");
  loadManifest();
});
$("btnReconfig").addEventListener("click", () => {
  $("wizard").classList.remove("hidden");
  $("statusPage").classList.add("hidden");
});

window.desk.onState(render);
window.desk.getState().then(render);

// ---------- 关于/下载更新页 ----------
const PLAT_LABEL = { "darwin-arm64": "macOS · Apple Silicon", "darwin-x64": "macOS · Intel", "win-x64": "Windows · x64", "win-arm64": "Windows · ARM" };
$("btnCheck").addEventListener("click", async () => {
  $("btnCheck").disabled = true; $("btnCheck").textContent = "检查中…";
  await window.desk.checkUpdate();
  $("btnCheck").disabled = false; $("btnCheck").textContent = "检查更新";
  loadManifest();
});
$("btnAboutBack").addEventListener("click", () => { $("aboutPage").classList.add("hidden"); $("statusPage").classList.remove("hidden"); });
async function loadManifest() {
  const v = await window.desk.getVersion();
  $("abVer").textContent = "v" + v.version;
  $("abPlatform").textContent = `${v.platform} · ${v.arch}`;
  try {
    const m = await window.desk.getManifest();
    if (m.error) { $("abLatest").textContent = m.error; return; }
    $("abLatest").textContent = "v" + m.version + (m.version > v.version ? "（有新版）" : "（已是最新）");
    const key = `${v.platform}-${v.arch}`.replace("win32", "win");
    const rows = Object.entries(m.files ?? {}).map(([k, f]) => {
      const isMine = k === key;
      return `<div class="dl-row"><span>${PLAT_LABEL[k] ?? k}${isMine ? "（本机）" : ""}</span><a href="#" data-url="${m.center}/client/download/${f}">下载</a></div>`;
    }).join("");
    $("dlRows").innerHTML = rows;
    $("dlRows").querySelectorAll("a").forEach((a) => a.addEventListener("click", async (e) => {
      e.preventDefault();
      a.textContent = "下载中…";
      // 下载到「下载」目录（主进程 fetch 直写，无浏览器 quarantine 问题）
      await fetch(a.dataset.url).then(async (r) => {
        const buf = Buffer.from(await r.arrayBuffer());
        // renderer 无 fs——经主进程写：走 desk:downloadFile
        await window.desk.downloadFile(a.dataset.url);
        a.textContent = "已下载 ✓";
      });
    }));
  } catch (e) { $("abLatest").textContent = "清单获取失败"; }
}
window.desk.onUiCommand?.((cmd) => {
  if (cmd === "open-about") { $("statusPage").classList.add("hidden"); $("wizard").classList.add("hidden"); $("taskPage").classList.add("hidden"); $("modelPage").classList.add("hidden"); $("aboutPage").classList.remove("hidden"); loadManifest(); }
});

// ---------- W-3 准备项目 ----------
window.desk.onUiCommand?.((cmd) => {
  if (cmd === "open-prepare") {
    $("statusPage").classList.add("hidden"); $("wizard").classList.add("hidden");
    $("preparePage").classList.remove("hidden");
    window.desk.listProjects().then((r) => {
      $("prepSel").innerHTML = (r.list ?? []).map((w) => `<option value="${w.name}">${w.name}</option>`).join("") || "<option>（无团队项目）</option>";
    });
  }
});
$("btnPrep").addEventListener("click", async () => {
  const name = $("prepSel").value;
  if (!name) return;
  $("btnPrep").disabled = true; $("taskOut2").textContent = "拉取中…";
  const r = await window.desk.prepareProject(name);
  $("taskOut2").textContent = (r.ok ? "✅ 就绪：" : "❌ ") + (r.dir || r.error || "");
  $("btnPrep").disabled = false;
});
$("btnPrepBack").addEventListener("click", () => { $("preparePage").classList.add("hidden"); $("statusPage").classList.remove("hidden"); });
