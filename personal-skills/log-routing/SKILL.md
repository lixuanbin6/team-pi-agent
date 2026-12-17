---
name: log-routing
description: "Use when triaging HLK prod issues via ES logs."
---

# HLK 日志路由表

| 目标 | index 模式 | ES 入口 | 关键字段 |
|---|---|---|---|
| HLK nginx 访问 | .ds-logs-nginx_gateway_hlk-default-* | /es2 | message.request, message.status, message.request_time |
| HLK 应用日志 | .ds-logs-spring_logs_hlk-default-* | /es | message.level, message.class(带行号), message.service, message.stackTrace, message.traceId |
| Admin nginx | nginx_gateway_admin* | /es2 | message.request_uri |

- nginx 无拆分字段：路径搜 `--path kw`（自动 wildcard message.request），状态用 `--msg "status: 500"`
- spring 定位直接用 message.class（自带 类:行号），如 `com.qisheng.cashier.service.impl.InvoiceMqServiceImpl:310`
- traceId 串联：同一 trace 跨服务，用 `--msg "traceId: xxx"` 查

## 查询入口
`python3 $PI_OPS_WS/scripts/es_query.py <index模式> [--from 15m] [--level ERROR] [--merchant ID] [--path kw] [--msg kw] [-n 20]`
凭据已在 .env（ES_URL=https://stghlk.meiguanjia.net/es2，无需账密，自签证书已 -k）

## 定位流程
1. 现象 → 判断层（慢=nginx，报错=spring）
2. es_query.py 查样本
3. message.class 已带行号 → $HLK_REPO 看上下文（只读）
4. 输出：
   【关键错误】<error message>
   【代码定位】Class#method:line — <一句话原因>
