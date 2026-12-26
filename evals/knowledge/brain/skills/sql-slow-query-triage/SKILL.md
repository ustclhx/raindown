---
name: sql-slow-query-triage
description: 排查 PostgreSQL 慢查询、连接池打满与索引失效的标准流程，适用于商店订单库与客服工单库
metadata:
  version: "1"
  aliases: 慢 SQL 排查、数据库查询变慢怎么查、EXPLAIN 分析步骤、pg_stat_statements 用法
---
# PostgreSQL 慢查询排查

当慢查询均值超 200ms 或连接池占用超 80% 时，按以下三步定位，切勿直接在生产库盲目加索引。

## 1. 抓当前阻塞与高耗语句

用只读账号查活跃长查询：

```sql
SELECT pid, now() - query_start AS dur, wait_event_type, left(query, 100)
FROM pg_stat_activity
WHERE state <> 'idle' AND now() - query_start > interval '2 seconds'
ORDER BY dur DESC;
```

再按 `total_exec_time` 查 `pg_stat_statements` 前 10 条，区分单条极慢还是高频中慢打满 CPU。

## 2. 看执行计划与缓冲命中

在预发或只读副本对典型查询跑 `EXPLAIN (ANALYZE, BUFFERS)`（不对写语句直接跑 `ANALYZE`），重点检查：大表 `Seq Scan`、复合索引列顺序失配、`Buffers: shared read` 偏高，以及 `Rows Removed by Filter` 远大于返回行（常因缺条件索引或 `autovacuum` 滞后）。

## 3. 止血与根治

失控报表查询先用 `pg_cancel_backend(<pid>)` 取消并改连只读副本；新增索引必须遵守 [[norms/db-migration-backward-compat]]，大表一律 `CREATE INDEX CONCURRENTLY` 加 `lock_timeout = '3s'`。
