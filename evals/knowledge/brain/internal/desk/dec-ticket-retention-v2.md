---
type: decision
title: 客服工单文字留存 3 年、附件 180 天自动清理策略
summary: 普通工单文本保留 3 年、破损照片附件 180 天后自动清除以控制存储与隐私风险，涉诉工单加 legal-hold 豁免
workspace: ws/desk
sources:
  - task:T-2026-306
  - 用户确认（2026-08-30）
verified_on: 2026-10-28
status: approved
decided_on: 2026-08-30
expected_outcome: 对象存储账单下降 60%，并减少历史客户隐私照片长期滞留风险
aliases:
  - 工单数据保存多久
  - 破损照片多久自动删除
  - 客服记录保留年限
---
取代早期"工单和照片全部永久保存"的做法（[[internal/desk/dec-ticket-retention-v1]]），2026-09 起按数据类型分级留存：

1. **工单文本与审批流水**：在 [[internal/desk/res-svc-postgres-desk]] 按季度分区保留 **3 年**（满足财务审计与售后复查需要），满 3 年的季度分区由运维确认无豁免单后整体归档并摘除（[[internal/desk/note-ticket-partition-ops]]）。
2. **客户上传的图片附件**（开箱破损照、快递面单、微信截图）：在 [[internal/desk/res-svc-attachment-store]] 仅保留 **180 天**，到期自动物理删除，因为溪流物流保价理赔窗口只有 30 天，且长期存放带收件人面单的照片增加隐私泄漏面。
3. **涉诉豁免**：涉及消费纠纷、市监投诉或大额理赔争议的工单，由客服主管打上 `legal-hold` 标记，文本与附件均暂停自动清理直至结案解除。
