import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { relative } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'
import { raindownPaths } from '../home.ts'
import { DEFAULT_HUB_PORT, HUB_HOSTNAME } from '../ledger/protocol.ts'
import { fail, ok, type Result } from '../result.ts'
import { formatZodIssues, issueText } from '../validation-issue.ts'

/**
 * `config/hub.yaml`（design D6、D10）。
 *
 * 放在 core 而不是 hub 包里：中枢和命令行（`raindown daemon status`、`HubClient` 解析中枢地址）都要读它；
 * 放在 core 只有一份定义，也能和其他契约一起导出到 `schemas/config/`。
 *
 * 所有字段可选、有默认值；未知字段视为错误（拼错的键不会被静默忽略）。
 */

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/

export const hubConfigSchema = z
  .strictObject({
    port: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .default(DEFAULT_HUB_PORT)
      .meta({ description: `中枢监听端口（只监听 ${HUB_HOSTNAME}），默认 ${DEFAULT_HUB_PORT}` }),
    heartbeat_url: z
      .url({ protocol: /^https?$/ })
      .optional()
      .meta({ description: '外部心跳地址（例如 healthchecks.io）；不配置则不发心跳' }),
    heartbeat_interval_s: z
      .number()
      .int()
      .min(10)
      .default(300)
      .meta({ description: '外部心跳间隔秒数，默认 300' }),
    // 以前给执行节点用的两项：已经写在使用者的文件里的不算错，读到了也不用。
    lease_ttl_s: z.unknown().optional().meta({ description: '不再使用，写了没有作用' }),
    lease_wait_max_s: z.unknown().optional().meta({ description: '不再使用，写了没有作用' }),
    backup_keep: z
      .number()
      .int()
      .min(1)
      .default(14)
      .meta({ description: '保留的账本备份份数，默认 14' }),
    backup_at: z
      .string()
      .regex(HHMM_RE, '应为 24 小时制 HH:MM')
      .default('03:30')
      .meta({ description: '每日备份的本地时间 HH:MM，默认 03:30' }),
  })
  .meta({ title: 'Raindown hub config', description: 'config/hub.yaml' })
export type HubConfig = z.infer<typeof hubConfigSchema>

/** 读取并校验一份可选的 YAML 配置：文件不存在或为空时取全部默认值。 */
async function loadYamlConfig<S extends z.ZodType>(
  home: string,
  path: string,
  schema: S,
): Promise<Result<z.infer<S>>> {
  const file = relative(home, path)
  let data: unknown = {}
  if (existsSync(path)) {
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (err) {
      return fail('failure', 'read_failed', `无法读取 ${file}：${(err as Error).message}`)
    }
    try {
      data = parse(text) ?? {}
    } catch (err) {
      return fail(
        'failure',
        'invalid_config',
        `${file} 不是合法的 YAML：${(err as Error).message}`,
        [{ file, code: 'invalid_yaml', message: (err as Error).message }],
      )
    }
  }
  const parsed = schema.safeParse(data)
  if (parsed.success) return ok(parsed.data as z.infer<S>)
  const issues = formatZodIssues(parsed.error.issues, data, { file, schema })
  const detail = issues.map(issueText).join('；')
  return fail('failure', 'invalid_config', `${file} 配置不合法：${detail}`, issues)
}

export const loadHubConfig = (home: string): Promise<Result<HubConfig>> =>
  loadYamlConfig(home, raindownPaths(home).hubConfig, hubConfigSchema)

/** 本机中枢的地址：回环地址加 `hub.yaml` 的端口。 */
export const resolveHubUrl = (hub: Pick<HubConfig, 'port'>) => `http://${HUB_HOSTNAME}:${hub.port}`
