import { createHash } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson } from '../deliverables/version.ts'
import {
  isNumericLoopbackHost,
  parseWakeUrl,
  principalId,
  wakeSecretPath,
} from '../principals/types.ts'
import { workspaceRef } from '../schema/common.ts'

/**
 * 数据源（add-observations-and-triage D2）：`config/sources/<标识>.yaml`，一个文件一个数据源。
 *
 * 本文件只有模式与纯函数（第 1A 节）：数据源文件的格式、身份快照与比较、探测判据摘要。
 * 读文件在 `load.ts`；写入（官方入口、跨文件检查）在第 2 节的 `write.ts`。
 */

/** 数据源标识：2–32 个小写字母、数字或短横线（-），字母开头（D2）。 */
export const SOURCE_ID_RE = /^[a-z][a-z0-9-]{1,31}$/
/** 标识的最大长度；规则目标里 `{source}` 按它算最长展开（D9）。 */
export const SOURCE_ID_MAX = 32

/** 不能用作数据源标识的名字：`raindown source` 的子命令名（D2）。 */
export const SOURCE_RESERVED_IDS = [
  'list',
  'show',
  'add',
  'edit',
  'remove',
  'key',
  'probe',
] as const

export const SOURCE_ORIGINS = ['internal', 'external'] as const
export type SourceOrigin = (typeof SOURCE_ORIGINS)[number]

export const SOURCE_NAME_MAX = 40
export const RETENTION_DAYS_MIN = 2
export const RETENTION_DAYS_MAX = 90
export const RETENTION_DAYS_DEFAULT = 7
export const MAX_SAMPLES_MIN = 100
export const MAX_SAMPLES_MAX = 100_000
export const MAX_SAMPLES_DEFAULT = 10_000
export const SOURCE_WRITERS_MAX = 16
export const EXPECT_EVERY_MINUTES_MIN = 1
export const EXPECT_EVERY_MINUTES_MAX = 1440
/** 探测间隔只能取这几个值（分钟），都能整除一天（D2）。 */
export const PROBE_INTERVALS = [
  1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 720, 1440,
] as const
export type ProbeInterval = (typeof PROBE_INTERVALS)[number]
export const PROBE_EXPECT_TEXT_MAX = 200
/** 数据源文件按渲染后的完整字节数核对的上限（D2）。 */
export const SOURCE_FILE_MAX_BYTES = 16 * 1024
/** 探测类的 `max_samples` 不能小于两天的探测次数（D2）。 */
export const PROBE_MIN_SAMPLE_DAYS = 2

const codePoints = (text: string) => [...text].length
const probeInterval = (n: number) => (PROBE_INTERVALS as readonly number[]).includes(n)

const unique = (items: readonly unknown[]) => new Set(items).size === items.length

export const sourceId = z
  .string()
  .regex(SOURCE_ID_RE, '数据源标识只能用 2–32 个小写字母、数字或短横线（-），并以字母开头')
  .refine((id) => !(SOURCE_RESERVED_IDS as readonly string[]).includes(id), {
    message: `数据源标识不能是 ${SOURCE_RESERVED_IDS.join('、')}`,
  })
  .meta({ description: '数据源标识，也是文件名 config/sources/<标识>.yaml' })

export const sourceOrigin = z.enum(SOURCE_ORIGINS).meta({
  description: 'internal 内部、external 外部；登记后官方入口不能改，要换请新登记一个数据源',
})

/** 两天的探测次数：探测类 `max_samples` 的下限。 */
export const probeMinSamples = (everyMinutes: number): number =>
  Math.ceil((PROBE_MIN_SAMPLE_DAYS * 1440) / everyMinutes)

/** 探测设置（D2、D6）：只能用于内部数据源，与写入名单、`expect_every_minutes` 互斥。 */
export const sourceProbe = z
  .strictObject({
    url: z.string().meta({
      description: '要读的地址：http: 或 https:，不超过 2048 字符，不带用户名密码与片段',
    }),
    every_minutes: z
      .number()
      .int('探测间隔要是整数分钟')
      .refine(probeInterval, {
        message: `探测间隔只能是 ${PROBE_INTERVALS.join('、')} 分钟之一`,
      })
      .meta({ description: `探测间隔（分钟），只能是 ${PROBE_INTERVALS.join('、')} 之一` }),
    authorization: z.string().optional().meta({
      description:
        '可选：secret://<路径> 引用，探测时放进 Authorization: Bearer <值>；写了它时地址须是 https 或数字回环地址',
    }),
    expect_status: z
      .array(z.number().int().min(100).max(599))
      .min(1)
      .max(20)
      .refine(unique, { message: '期望的状态码不能重复' })
      .optional()
      .meta({ description: '期望的状态码，缺省 200–299 都算正常', uniqueItems: true }),
    expect_text: z
      .string()
      .refine((t) => codePoints(t) >= 1 && codePoints(t) <= PROBE_EXPECT_TEXT_MAX, {
        message: `期望的文字要 1–${PROBE_EXPECT_TEXT_MAX} 个字`,
      })
      .optional()
      .meta({
        description: `可选：响应前 64 KiB 里要包含的文字，1–${PROBE_EXPECT_TEXT_MAX} 个字`,
        minLength: 1,
        maxLength: PROBE_EXPECT_TEXT_MAX,
      }),
  })
  .superRefine((p, ctx) => {
    const parsed = parseWakeUrl(p.url)
    if (!parsed.ok) {
      ctx.addIssue({ code: 'custom', path: ['url'], message: parsed.message })
      return
    }
    if (p.authorization !== undefined) {
      if (wakeSecretPath(p.authorization) === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['authorization'],
          message:
            'authorization 只接受 secret://<路径> 引用，不能直接写密钥；请先用 raindown secrets set 存好，再写引用',
        })
      } else if (parsed.url.protocol !== 'https:' && !isNumericLoopbackHost(parsed.url)) {
        ctx.addIssue({
          code: 'custom',
          path: ['authorization'],
          message:
            '带密钥时，地址必须是 https:// 开头；如果用 http://，必须是 127.0.0.1 这样的本机数字地址（localhost 不行）',
        })
      }
    }
  })
  .meta({ description: '固定地址探测：中枢按间隔读这个地址，只能用于内部数据源' })
export type SourceProbe = z.infer<typeof sourceProbe>

/** 数据源文件的内容（D2，strict）。标识取自文件名，不写在文件里。 */
export const sourceFile = z
  .strictObject({
    name: z
      .string()
      .refine((n) => codePoints(n) >= 1 && codePoints(n) <= SOURCE_NAME_MAX, {
        message: `显示名要 1–${SOURCE_NAME_MAX} 个字`,
      })
      .meta({
        description: `显示名，1–${SOURCE_NAME_MAX} 个字`,
        minLength: 1,
        maxLength: SOURCE_NAME_MAX,
      }),
    workspace: workspaceRef.meta({ description: '归哪个项目；登记后官方入口不能改' }),
    origin: sourceOrigin,
    retention_days: z
      .number()
      .int('保留天数要是整数')
      .min(RETENTION_DAYS_MIN, `保留天数至少 ${RETENTION_DAYS_MIN} 天`)
      .max(RETENTION_DAYS_MAX, `保留天数最多 ${RETENTION_DAYS_MAX} 天`)
      .default(RETENTION_DAYS_DEFAULT)
      .meta({
        description: `数据保留天数，${RETENTION_DAYS_MIN}–${RETENTION_DAYS_MAX}，缺省 ${RETENTION_DAYS_DEFAULT}`,
      }),
    max_samples: z
      .number()
      .int('最多条数要是整数')
      .min(MAX_SAMPLES_MIN, `最多条数至少 ${MAX_SAMPLES_MIN}`)
      .max(MAX_SAMPLES_MAX, `最多条数不能超过 ${MAX_SAMPLES_MAX}`)
      .default(MAX_SAMPLES_DEFAULT)
      .meta({
        description: `最多存多少条，${MAX_SAMPLES_MIN}–${MAX_SAMPLES_MAX}，缺省 ${MAX_SAMPLES_DEFAULT}；探测类不能小于两天的探测次数`,
      }),
    writers: z
      .array(principalId)
      .max(SOURCE_WRITERS_MAX, `写入名单最多 ${SOURCE_WRITERS_MAX} 个角色`)
      .refine(unique, { message: '写入名单不能重复' })
      .optional()
      .meta({
        description: `推送类：能用 data_put 写进来的角色，0–${SOURCE_WRITERS_MAX} 个；与 probe 互斥`,
        uniqueItems: true,
      }),
    expect_every_minutes: z
      .number()
      .int('间隔要是整数分钟')
      .min(EXPECT_EVERY_MINUTES_MIN)
      .max(EXPECT_EVERY_MINUTES_MAX)
      .optional()
      .meta({
        description: `推送类可选：多久没收到算"监测中断"的基准间隔（分钟），${EXPECT_EVERY_MINUTES_MIN}–${EXPECT_EVERY_MINUTES_MAX}；与 probe 互斥`,
      }),
    probe: sourceProbe.optional(),
  })
  .superRefine((s, ctx) => {
    if (s.probe === undefined) return
    if (s.origin !== 'internal') {
      ctx.addIssue({
        code: 'custom',
        path: ['probe'],
        message: '探测只能用于内部数据源：外部数据源只能由外部系统推送',
      })
    }
    if (s.writers !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['writers'],
        message: '探测数据源不接受写入：写入名单和探测只能写一个',
      })
    }
    if (s.expect_every_minutes !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['expect_every_minutes'],
        message: '探测数据源按探测间隔判断中断，不能再写 expect_every_minutes',
      })
    }
    // 间隔本身不合法时已经报了，算出来的条数没有意义（0 分钟会算出 Infinity）。
    if (!probeInterval(s.probe.every_minutes)) return
    const min = probeMinSamples(s.probe.every_minutes)
    if (s.max_samples < min) {
      ctx.addIssue({
        code: 'custom',
        path: ['max_samples'],
        message: `每 ${s.probe.every_minutes} 分钟探测一次，两天就是 ${min} 条；最多条数不能小于 ${min}`,
      })
    }
  })
  .meta({
    title: '数据源文件',
    description: '数据从哪来、归哪个项目、存多久、谁能写或探测哪个地址：config/sources/<标识>.yaml',
  })
export type SourceFile = z.infer<typeof sourceFile>

/** 加载后的数据源：文件内容加上取自文件名的标识。推送类的写入名单补成数组。 */
export interface DataSource {
  id: string
  name: string
  workspace: string
  origin: SourceOrigin
  retention_days: number
  max_samples: number
  writers: string[]
  expect_every_minutes?: number
  probe?: SourceProbe
}

export const dataSourceOf = (id: string, file: SourceFile): DataSource => ({
  id,
  name: file.name,
  workspace: file.workspace,
  origin: file.origin,
  retention_days: file.retention_days,
  max_samples: file.max_samples,
  writers: [...(file.writers ?? [])],
  ...(file.expect_every_minutes === undefined
    ? {}
    : { expect_every_minutes: file.expect_every_minutes }),
  ...(file.probe === undefined ? {} : { probe: structuredClone(file.probe) }),
})

// ---------- 身份快照（D2） ----------

/**
 * 数据源的身份快照：标识、项目、来源。采样写入时、接入密钥签发时各存一份，之后与当前文件比，
 * 不一致的采样当作不存在、不一致的密钥拒绝。不加编号：同名、同项目、同来源重建算同一个数据源的延续。
 */
export const sourceSnapshot = z
  .strictObject({ id: sourceId, workspace: workspaceRef, origin: sourceOrigin })
  .meta({ description: '数据源身份快照：标识、项目、来源' })
export type SourceSnapshot = z.infer<typeof sourceSnapshot>

export const snapshotOf = (s: Pick<DataSource, 'id' | 'workspace' | 'origin'>): SourceSnapshot => ({
  id: s.id,
  workspace: s.workspace,
  origin: s.origin,
})

/**
 * 两个时刻的身份快照是否相同（D2、D3）：只比这两个时刻，标识、项目、来源三项都相同才算同一个。
 * 在途请求比的是出发与返回：A→B→A 最终相同按没变处理，不承诺检出中途的手改。
 * 任一方不存在（数据源已删、读不出）都不相同。收数据、查数据、判定、日报、读取器共用（第 2、3、4 节）。
 */
export function sameSourceIdentity(
  a: SourceSnapshot | null | undefined,
  b: SourceSnapshot | null | undefined,
): boolean {
  if (!a || !b) return false
  return a.id === b.id && a.workspace === b.workspace && a.origin === b.origin
}

/**
 * 接入密钥此刻能不能写（D2、D4）：没撤销，且签发时的快照与当前数据源相同，且当前不是探测类。
 * 同名同项目同来源重建后快照相同，但已撤销的密钥仍然拒绝（撤销记录不随数据源重建消失）。
 */
export function keyAcceptsSource(
  key: { revoked: boolean; source: SourceSnapshot },
  current: DataSource | null | undefined,
): boolean {
  if (key.revoked || !current || current.probe !== undefined) return false
  return sameSourceIdentity(key.source, snapshotOf(current))
}

// ---------- 探测判据摘要（D6、D14、D22） ----------

/** 探测判据：地址、期望状态与期望文字。鉴权引用不算判据（换密钥不改变"查的是什么"）。 */
export interface ProbeCriteria {
  url: string
  expect_status: number[] | null
  expect_text: string | null
}

export const probeCriteriaOf = (p: SourceProbe): ProbeCriteria => ({
  url: p.url,
  expect_status: p.expect_status ? [...p.expect_status] : null,
  expect_text: p.expect_text ?? null,
})

export const PROBE_CRITERIA_DIGEST_RE = /^[0-9a-f]{64}$/
export const probeCriteriaDigestSchema = z
  .string()
  .regex(PROBE_CRITERIA_DIGEST_RE, '判据摘要应为 64 位小写十六进制')
  .meta({ description: '探测判据（地址、期望状态与文字）规范 JSON 的 SHA-256' })

/** 判据摘要：出发时固定、返回时再比；建任务时固定进取证快照。账本里只存摘要，不存地址。 */
export const probeCriteriaDigest = (p: SourceProbe): string =>
  createHash('sha256')
    .update(canonicalJson(probeCriteriaOf(p)))
    .digest('hex')
