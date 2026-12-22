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
$("btnReconfig").addEventListener("click", () => {
  $("wizard").classList.remove("hidden");
  $("statusPage").classList.add("hidden");
});

window.desk.onState(render);
window.desk.getState().then(render);
