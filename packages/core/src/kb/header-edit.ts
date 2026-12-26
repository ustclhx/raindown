import { isDeepStrictEqual } from 'node:util'
import { type Document, isMap, isSeq, parse, parseDocument, type YAMLMap } from 'yaml'

/**
 * 改头部里的几项，其余逐字节保留（注释、引号、空行、次序）。知识页的表单与 `kb_propose` 的 `append` 共用。
 */

/** 一个条目拆成四段：开头的 `---`、头部、结尾的 `---`（连同两头的换行）、正文。没有头部时为 null。 */
export function splitKbText(
  text: string,
): { open: string; yaml: string; close: string; body: string } | null {
  const m = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))([\s\S]*)$/.exec(text)
  if (!m) return null
  const [, open = '', yaml = '', close = '', body = ''] = m
  return { open, yaml, close, body }
}

type Header = Record<string, unknown>
const isRecord = (v: unknown): v is Header =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/** 只碰变化的节点：映射逐键往里改，列表里没变的项留用原来的节点。 */
function setAt(doc: Document, path: string[], old: unknown, value: unknown): void {
  if (isDeepStrictEqual(old, value)) return
  const node = doc.getIn(path, true)
  if (value === undefined) doc.deleteIn(path)
  else if (isMap(node) && isRecord(old) && isRecord(value)) {
    for (const k of new Set([...Object.keys(old), ...Object.keys(value)]))
      setAt(doc, [...path, k], old[k], value[k])
  } else if (isSeq(node) && Array.isArray(old) && Array.isArray(value)) {
    const kept = [...node.items]
    node.items = value.map((v) => {
      const at = old.findIndex((o) => isDeepStrictEqual(o, v))
      return at < 0 ? doc.createNode(v) : kept[at]
    })
  } else doc.setIn(path, value)
}

/** 每个顶层键的原文（到下一个键之前），与第一个键之前的部分。写成一行的映射拆不开，返回 null。 */
function pieces(source: string): { lead: string; of: Map<string, string> } | null {
  const map = parseDocument(source).contents as YAMLMap | null
  if (!isMap(map) || map.flow) return null
  const starts = map.items.map((i) => {
    const { range, value } = i.key as unknown as { range: [number, number, number]; value: unknown }
    return { at: source.lastIndexOf('\n', range[0] - 1) + 1, name: String(value) }
  })
  return {
    lead: source.slice(0, starts[0]?.at ?? 0),
    of: new Map(starts.map(({ at, name }, i) => [name, source.slice(at, starts[i + 1]?.at)])),
  }
}

/**
 * `yaml` 解析出来是 `current`，改成 `next`；不带结尾换行。没改的键换不回原文时（写成一行的映射等），
 * `kept` 为假，`text` 是整个重排过的：表单照用，`append` 不用。
 */
function rewrite(yaml: string, current: Header, next: Header): { text: string; kept: boolean } {
  if (isDeepStrictEqual({ ...next }, { ...current })) return { text: yaml, kept: true }
  const doc = parseDocument(yaml)
  for (const key of new Set([...Object.keys(current), ...Object.keys(next)]))
    setAt(doc, [key], current[key], next[key])
  const whole = doc.toString({ lineWidth: 0 }).replace(/\n$/, '')
  const reflowed = { text: whole, kept: false }

  // 库会把整个头部重排一遍：没改的键换回原文。有键去掉时，它前后的注释归谁说不准，用重排的。
  if (Object.keys(current).some((k) => next[k] === undefined)) return reflowed
  const eol = yaml.includes('\r\n') ? '\r\n' : '\n'
  const [was, now] = [pieces(`${yaml}${eol}`), pieces(`${whole}\n`)]
  if (was === null || now === null) return reflowed
  let out = was.lead
  for (const [key, text] of now.of) {
    const old = was.of.get(key)
    out +=
      old !== undefined && isDeepStrictEqual(current[key], next[key])
        ? old
        : text.replaceAll('\n', eol)
  }
  out = out.slice(0, -eol.length)
  // 换回以后要和想改成的一样，注释一条不多一条不少；对不上就用重排的。
  const comments = (s: string) => s.split('#').length
  try {
    return isDeepStrictEqual(parse(out), { ...next }) && comments(out) === comments(whole)
      ? { text: out, kept: true }
      : reflowed
  } catch {
    return reflowed
  }
}

/** 换不回原文时整个重排。 */
export const rewriteHeader = (yaml: string, current: Header, next: Header): string =>
  rewrite(yaml, current, next).text

/** 没改的键必须逐字节不变；做不到为 null。 */
export function patchHeader(yaml: string, current: Header, next: Header): string | null {
  const { text, kept } = rewrite(yaml, current, next)
  return kept ? text : null
}
