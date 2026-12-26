---
type: project
title: 柏舟客服台项目说明
summary: 柏舟茶器内部工单与售后处理系统总览，承接邮件与站内工单、破损补发审批、退款授权与满意度统计
workspace: ws/desk
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-desk/blob/main/README.md
  - 用户确认（2026-11-22）
verified_on: 2026-11-22
aliases:
  - 客服系统项目总览
  - 柏舟客服台架构
  - desk 是做什么的
---
柏舟客服台（`desk.bozhou-tea.example`）供 12 名一线客服、2 名主管与值班研发协同处理售后，日均约 140 单，上新后一周峰值约 450 单/天。

## 资源

[域名](res-domain-primary.md)、[代码仓](res-repo-desk.md)、[沙箱](res-svc-desk-sandbox.md)、[企业SSO](res-acct-sso-idp.md)、[工单库](res-svc-postgres-desk.md)、[锁单Redis](res-svc-redis-session.md)、[附件桶](res-svc-attachment-store.md)、[邮件网关](res-svc-inbound-mail.md)、[工单搜索](res-svc-desk-search.md)、[标签清单](res-other-ticket-tags.md)。

## 计划与决策

- 计划：[SLA二期](plan-sla-automation-phase2.md)、[季度分区](plan-ticket-partition-2026.md)、[模板清理](plan-kb-macro-cleanup.md)。
- 决策：[退款权限](dec-refund-authority-v2.md)、[留存清理](dec-ticket-retention-v2.md)、[补偿券](dec-compensation-voucher.md)、[分级SLA](dec-escalation-sla-v2.md)、[入站限流](dec-webhook-rate-limit.md)、[禁AI直回](dec-ai-auto-reply.md)、[视频号接入](dec-wechat-kf-channel.md)。
- 技能：[[skills/desk-ticket-triage]]、[[skills/desk-weekly-csat-export]]。
