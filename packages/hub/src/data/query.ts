import {
  DATA_FIELD_HINT,
  DATA_QUERY_BUDGET_BYTES,
  type DataQueryData,
  type DataSource,
  defaultFenceRandom,
  encodeDataCursor,
  type FenceRandom,
  fenceWrap,
  newFenceTag,
  QUERY_SLICE_MAX_BYTES,
  sanitizeAndSlice,
  viaOf,
} from '@raindown/core'
import { probeFacts } from './facts.ts'
import type { StoredSample } from './observations.ts'

/**
 * 查数据的一页（add-observations-and-triage D5、D12；data-sources"查数据"）：
 *
 * - 标识、时间、状态、数值、数字与布尔值放在普通字段；对象名、`fields` 的键、原文与文字字段经清洗、按完整字符
 *   切成每片不超过 4096 字节的片，放进单独的 `data`，用这次响应随机生成的标记包住，样本里只放下标；
 * - 一页最多 `limit` 条、整个响应序列化后不超过 64 KiB（含包裹、外层键名和引号）：**整条采样装页**，
 *   放不下就换下一页，游标停在最后一条装进去的采样上；
 * - 外部数据源的每段带 `external: true`，响应带来源标记。
 */

interface Draft {
  view: DataQueryData['samples'][number]
  texts: string[]
}

/** 一条采样拆成普通字段与要进 `data` 的片（片的下标此时从 0 起，装页时再挪）。 */
function draftOf(s: StoredSample, lib: string): Draft {
  const texts: string[] = []
  const span = (text: string) =>
    sanitizeAndSlice(text, QUERY_SLICE_MAX_BYTES).map((slice) => texts.push(slice) - 1)
  const probe = probeFacts(s.probe)
  const view: Draft['view'] = {
    ref: { lib, row: s.row },
    received_at: new Date(s.received_at).toISOString(),
    observed_at: new Date(s.observed_at).toISOString(),
    writer: s.writer,
    ...(probe?.manual ? { manual: true } : {}),
    ...(probe ? { status: probe.outcome, code: probe.code } : s.status ? { status: s.status } : {}),
    ...(s.value === null ? {} : { value: s.value }),
    ...(s.subject === null ? {} : { subject: span(s.subject) }),
    ...(s.fields === null
      ? {}
      : {
          fields: Object.entries(s.fields).map(([k, v]) => ({
            // 键名是推送方写的文字：同样进 data。键只能是 [a-z0-9_]，清洗后恰好一片。
            key: span(k)[0] ?? texts.push('') - 1,
            value: typeof v === 'string' ? span(v) : v,
          })),
        }),
    ...(s.text === null ? {} : { text: span(s.text) }),
  }
  return { view, texts }
}

/** 把一条采样里的下标整体挪到 `data` 里的位置。 */
function shift(view: Draft['view'], offset: number): Draft['view'] {
  const move = (xs: number[]) => xs.map((i) => i + offset)
  return {
    ...view,
    ...(view.subject ? { subject: move(view.subject) } : {}),
    ...(view.fields
      ? {
          fields: view.fields.map((f) => ({
            key: f.key + offset,
            value: Array.isArray(f.value) ? move(f.value) : f.value,
          })),
        }
      : {}),
    ...(view.text ? { text: move(view.text) } : {}),
  }
}

/** 整个响应（含成功信封）序列化后的字节数：预算按客户端实际收到的算。 */
const bytesOf = (data: DataQueryData) =>
  Buffer.byteLength(JSON.stringify({ ok: true, data }), 'utf8')

/**
 * 装一页。`rows` 是按行号从新到旧读出的采样（可以比 `limit` 多一条，用来判断后面还有没有）。
 * `random` 只在测试里换掉（构造"标记猜中"）。
 */
export function queryPage(
  source: Pick<DataSource, 'id' | 'origin'>,
  lib: string,
  rows: readonly StoredSample[],
  limit: number,
  o: { budget?: number; random?: FenceRandom } = {},
): DataQueryData {
  const budget = o.budget ?? DATA_QUERY_BUDGET_BYTES
  const external = source.origin === 'external'
  const drafts = rows.slice(0, limit).map((r) => draftOf(r, lib))
  const tag = newFenceTag(
    drafts.flatMap((d) => d.texts),
    o.random ?? defaultFenceRandom,
  )
  const page: DataQueryData = {
    source: source.id,
    samples: [],
    data: [],
    hint: DATA_FIELD_HINT,
    ...(external ? { provenance: { external: true, via: [viaOf('source', source.id)] } } : {}),
    next_cursor: null,
  }
  let packed = 0
  for (const d of drafts) {
    const candidate: DataQueryData = {
      ...page,
      samples: [...page.samples, shift(d.view, page.data.length)],
      data: [...page.data, ...d.texts.map((t) => ({ text: fenceWrap(t, tag), external }))],
      // 预算按带游标的最长形状算：之后补上游标也不会超。
      next_cursor: encodeDataCursor({ lib, row: d.view.ref.row }),
    }
    if (bytesOf(candidate) > budget) {
      if (packed === 0) throw new Error('一条采样加包裹超过了一页的预算')
      break
    }
    page.samples = candidate.samples
    page.data = candidate.data
    packed++
  }
  const last = page.samples.at(-1)
  if (last && packed < rows.length) page.next_cursor = encodeDataCursor(last.ref)
  return page
}
