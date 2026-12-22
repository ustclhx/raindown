import type { InternalRule, Scheduler } from '../scheduler/index.ts'

/**
 * 配置核对（add-observations-and-triage D8；tasks 3.6）：把数据源与角色文件里的定时设置同步成调度器的
 * 内部规则。启动时、官方入口写入后、以及 `delivery/expiry.ts` 的 30 秒清扫里各调一次 `sync()`。
 *
 * - 同步读文件、同步算规则：不会有"慢的旧读覆盖新的"；不用目录修改时间做缓存，也不加文件监听。
 * - 每组按（规则编号，cron）算指纹，和上次相同就不动调度器（不重新登记、不多出计时）；不同才
 *   `setInternalRules` 整组替换。第 3 节只有 `probe:` 一组，第 4 节往 `groups` 里加 `auto:`。
 */
export interface ConfigRuleGroup {
  /** 命名空间，例如 `probe:`。 */
  prefix: string
  /** 同步读出这一组此刻应有的规则。 */
  read(): InternalRule[]
}

export interface ConfigSync {
  /** 核对一次；返回这次重新登记了几组。 */
  sync(): number
}

export function createConfigSync(o: {
  scheduler: Pick<Scheduler, 'setInternalRules'>
  groups: readonly ConfigRuleGroup[]
  logger?: { warn(message: string, detail?: unknown): void }
}): ConfigSync {
  const last = new Map<string, string>()
  return {
    sync() {
      let changed = 0
      for (const group of o.groups) {
        let rules: InternalRule[]
        try {
          rules = group.read()
        } catch (err) {
          o.logger?.warn('配置核对读取失败', { prefix: group.prefix, error: String(err) })
          continue
        }
        const fingerprint = JSON.stringify(
          rules
            .map((r) => [r.id, r.cron])
            .sort((a, b) => (a[0] as string).localeCompare(b[0] as string)),
        )
        if (last.get(group.prefix) === fingerprint) continue
        const set = o.scheduler.setInternalRules(group.prefix, rules)
        if (!set.ok) {
          o.logger?.warn('配置核对登记失败', { prefix: group.prefix, code: set.error.code })
          continue
        }
        last.set(group.prefix, fingerprint)
        changed++
      }
      return changed
    },
  }
}
