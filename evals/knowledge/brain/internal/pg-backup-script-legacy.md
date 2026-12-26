---
type: note
title: 旧版单机 pg_dump 夜间备份脚本说明（已废止）
summary: 早期每天凌晨 03:00 跑 cron pg_dump 导出 gzip 文件存本机盘，无 PITR 且最坏会丢一整天交易数据，已停用
verified_on: 2026-01-18
superseded_by: internal/pg-backup-and-restore-drill
aliases:
  - 旧 pg_dump 夜间备份脚本
  - 早期单机数据库导出备份
---
2025 年底公司还在单台云主机跑 Postgres 时，靠一条凌晨 03:00 的 `pg_dump -Fc` cron 把整库导成压缩包存到同机数据盘并每周同步一次到外部盘。

这种做法既无法恢复到误操作前一分钟（最坏丢 24 小时订单），也从未做过自动化恢复演练，且导库期间 I/O 抖动明显。2026-04 起已全面切换到 `pgBackRest` 持续 WAL 归档与季度恢复演练，见 [[internal/pg-backup-and-restore-drill]]。
