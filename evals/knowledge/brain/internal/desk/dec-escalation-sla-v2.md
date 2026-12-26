---
type: decision
title: 客服工单分级响应与解决 SLA（P1 30 分钟首响 / P2 2 小时首响）
summary: 取代旧版统一 4 小时首响，按破损与支付异常定 P1（30 分钟首响、4 小时解决），常规物流与开票定 P2（2 小时首响）
workspace: ws/desk
sources:
  - task:T-2026-346
  - 用户确认（2026-09-25）
verified_on: 2026-11-14
status: approved
decided_on: 2026-09-25
expected_outcome: P1 破损与支付异常工单 30 分钟首响超时率压至 5% 以内，周度 CSAT 回升至 92% 以上
measure:
  metric: over_threshold
  source: desk-p1-first-reply
  threshold:
    field: value
    op: gt
    value: 30
  baseline: 22
  target: 5
  observe_days: 30
  min_samples: 80
judge_on: 2026-11-10
aliases:
  - 客服响应时间要求
  - P1 工单多久必须回复
  - 客服 SLA 分级标准
---
旧版全品类统一 4 小时首响（[[internal/desk/dec-escalation-sla-v1]]）让刚收到碎杯子或重复扣款的顾客在焦急等待中直接给差评。2026-09 起按严重度拆分四级 SLA（工作时段 09:00–21:00）：

| 级别 | 典型场景 | 人工首响上限 | 解决/给明确方案上限 |
|---|---|---|---|
| **P1** | 到货破损、重复扣款/扣款未生单、错发孤品 | **30 分钟** | **4 小时** |
| **P2** | 超 72 小时未揽收、退款超 24 小时未到账、错开发票 | **2 小时** | **24 小时** |
| **P3** | 釉色养护咨询、未出库改址、专栏阅读疑问 | 4 小时 | 48 小时 |
| **P4** | 合作询盘与功能建议 | 1 工作日 | 3 工作日 |

P1 首响要求已同步落入规范 [[norms/desk-first-response-sla]]，自动预警与派单配套见 [[internal/desk/plan-sla-automation-phase2]]。
