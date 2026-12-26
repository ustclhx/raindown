---
type: resource
resource_kind: service
title: 旧版 IMAP 定时拉信服务（已停用）
summary: 早期通过每 3 分钟定时轮询 IMAP 邮箱把客户来信同步进工单，常出现附件截断与 3 分钟以上延迟，已下线
workspace: ws/desk
sources:
  - https://infra.bozhou-tea.example/legacy/desk-imap-poller
  - 用户确认（2026-01-20）
verified_on: 2026-01-20
superseded_by: internal/desk/res-svc-inbound-mail
---
客服台一期尚未接邮局入站 Webhook 时，靠一个定时守护进程每 3 分钟用 IMAP 账号登录 `support@bozhou-tea.example` 拉取未读邮件并标为已读。

实测中遇到两类顽疾：大尺寸苹果手机开箱照片（>8MB）经常在 IMAP 流解析时超时截断导致工单丢图；邮箱锁连接偶发挂死时半小时不拉信也没告警。2026-03 已彻底停用并迁移至实时入站 Webhook 网关，现行配置见 [[internal/desk/res-svc-inbound-mail]]。
