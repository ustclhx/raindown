---
type: note
title: 内容站摄影原片与媒体桶备份保留策略
summary: 摄影未压缩原片冷归档保留 5 年并做异地双副本，线上 AVIF/WebP 成品图可由原片随时重算不做二次备份
workspace: ws/journal
sources:
  - https://infra.bozhou-tea.example/storage/lifecycle-journal
verified_on: 2026-10-03
aliases:
  - 摄影原图保存多久
  - 内容站图片备份规则
---
茶志过去三年累计拍摄了 1.4TB 窑口现场与器物微距原片，为控制存储费用，[[internal/journal/res-svc-media-bucket]] 实行分层保留策略：

- **摄影原片（`archive/raw-shoots/`）**：上传 30 天后自动转入低频/归档冷存储，**保留 5 年**，开启对象版本控制与跨区域异步复制（防止误删或单区故障）。需要取回重修时通过后台发解冻请求，约 1–3 小时可读。
- **线上成品图（`public/articles/`）**：不做跨区冷备（节省约 65% 存储费），因为任意文章的 AVIF/WebP/JPEG 均可从原片和脚本参数完全重算；仅保留 30 天软删除防脚本误清理。
- **区分**：这是内容站媒体备份；数据库 PITR 备份见 [[internal/pg-backup-and-restore-drill]]，客服工单破损照仅保留 180 天（[[internal/desk/dec-ticket-retention-v2]]）。
