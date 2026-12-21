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

$("btnConnect").addEventListener("click", async () => {
  const center = $("center").value.trim();
  const token = $("token").value.trim();
  const name = $("name").value.trim();
  $("err").textContent = "";
  if (!center || !token) { $("err").textContent = "中心地址与 token 必填"; return; }
  $("btnConnect").disabled = true;
  try {
    await window.desk.connect({ center, token, name });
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
