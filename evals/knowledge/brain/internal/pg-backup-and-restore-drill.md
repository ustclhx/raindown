---
type: note
title: PostgreSQL 持续 WAL 备份与每季度恢复演练记录
summary: 商店与客服两套 Postgres 均启用每日全备加持续 WAL 归档（保留 14 天 PITR），每季度演练一次恢复，RTO 目标 45 分钟
sources:
  - https://infra.bozhou-tea.example/backup/pg-pitr-policy
  - 用户确认（2026-10-30）
verified_on: 2026-10-30
aliases:
  - 数据库备份怎么做的
  - Postgres 恢复演练 RTO
  - 误删数据能恢复到几分钟前
---
取代早期单机夜间 `pg_dump` 做法（[[internal/pg-backup-script-legacy]]），商店订单库与客服工单库现统一通过 `pgBackRest` 备份至异地加密对象存储：

- **备份策略**：每日凌晨 02:30 做一次基础备份，WAL 日志实时持续归档（最大归档延迟 ≤ 60 秒），**保留 14 天** 任意时间点恢复（PITR）能力，另保留最近 6 个月每月 1 号的全量月度快照。
- **季度恢复演练**：每季度首月第 2 个周三，运维在隔离临时实例上随机抽取一个时间点执行完整 PITR 恢复并跑行数与业务校验 SQL。
- **实测指标**：目标 RTO ≤ 45 分钟、RPO ≤ 1 分钟；最近一次演练（`2026-10-14`）商店库 62GB 恢复耗时 **28 分钟**，客服库 48GB 恢复耗时 **22 分钟**。
