---
type: note
title: 客服工单队列积压告警阈值与值班介入规则
summary: 工作时段待首响 P1 达到 5 单或 P2 达到 30 单即发告警，客服主管须在 15 分钟内调配班次或启用临时应答
workspace: ws/desk
sources:
  - https://infra.bozhou-tea.example/alerts/desk-queue
verified_on: 2026-11-08
aliases:
  - 客服积压多少单会告警
  - 工单队列堆积怎么处理
---
监控每 2 分钟扫一次 `tickets` 待首响队列，按以下阈值向客服主管群与值班平台发告警（区别于商店结账告警 [[internal/shop/note-checkout-alert-thresholds]]）：

- **P1 积压告警（高优）**：待首响 P1 工单 **≥ 5 单**，或任一 P1 工单距 30 分钟首响上限仅剩 **10 分钟**未认领。
- **P2 积压告警（常规）**：待首响 P2 工单 **≥ 30 单**，或所有坐席平均未结单超过 25 单。
- **疑似批量事件告警**：15 分钟内带 `billing/dup-charge` 或 `breakage/transit` 标签的新单突增 ≥ 8 单，自动抄送当班研发检查是不是支付网关或仓库打包出了系统性问题。

收到高优告警后，值班主管 15 分钟内介入：把常规咨询组临时抽调去清 P1 破损/支付单，必要时在商店公告栏挂延迟提示。
