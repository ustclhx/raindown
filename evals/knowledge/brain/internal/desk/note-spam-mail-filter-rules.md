---
type: note
title: 客服收件箱垃圾广告与自动回复过滤规则
summary: 组合 SPF/DKIM 校验、黑名单关键词与发件频控拦截推销垃圾信，避免污染分诊队列与 CSAT 分母
workspace: ws/desk
verified_on: 2026-07-02
---
`support@bozhou-tea.example` 公开写在网站页脚，每天会收到 40–70 封代开发票、SEO 推广和伪造催款垃圾邮件。入站解析器按四条规则预筛：

- **认证失败降权**：SPF 与 DKIM 同时失败且正文含外部短链的，直接打 `spam` 标并归入垃圾箱（保留 30 天供人工误判捞回）。
- **关键词正则**：命中高频灰产推销词且不带任何 `BZ202` 订单号或已注册客户邮箱的，自动折入垃圾队列。
- **休假/退信循环**：遵循 [[internal/desk/dec-webhook-rate-limit]]，遇到 `Auto-Submitted` 或 `MAILER-DAEMON` 退信不建新单也不自动回执。
- **每周抽检**：每周三上午由分诊组快速扫一眼过去 7 天的自动拦截列表，防止正常海外邮箱或小众企业邮被误伤。
