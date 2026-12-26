import { isDeepStrictEqual } from 'node:util'
import { Lexer } from 'yaml'
import { type TrustedEntry, trustedEntryOf } from '../entries.ts'
import type { GitOptions } from '../git.ts'
import { raindownPaths } from '../home.ts'
import { type KbReader, publicView } from '../kb/access.ts'
import { kbFilePath } from '../kb/diff.ts'
import { listTreeAtCommit, readFileAt, readHeadCommit } from '../kb/git-read.ts'
import { patchHeader, splitKbText } from '../kb/header-edit.ts'
import { classifyEntryId } from '../kb/paths.ts'
import { FILE_MAX_BYTES, validateKbFile } from '../kb/schema.ts'
import { entryVisible, supersededById, supersededFields } from '../kb/superseded.ts'
import { utf8Bytes } from '../kb/text.ts'
import { fail, ok, type Result } from '../result.ts'
import { skillFolderFits } from './knowledge.ts'

/**
 * 只写改哪一段（add-knowledge-evolution design D3）：取目标、看有没有对这位读者隐藏的内容，再依次替换（`edits`）
 * 或在文末补一段（`append`），算出全文。
 * 之后的检查与交整份全文相同，由调用方接着做；返回的 `commit` 要一路带下去，基线与校验才和这份原文出自同一个提交。
 */

export interface KbEdit {
  find: string
  replace: string
}

/** 在文末补一段；头部只增加出处和常见问法、改核实日期。 */
export interface KbAppend {
  text: string
  sources?: string[] | undefined
  aliases?: string[] | undefined
  verified_on?: string | undefined
}

export type KbPartial = { edits: readonly KbEdit[] } | { append: KbAppend }

/** 看不到与不存在同一句，不带标识。 */
export const EDIT_TARGET_MISSING_TEXT =
  '没有这个条目，或者你看不到它；新建条目请用 after 写完整文件'
export const EDIT_HIDDEN_TEXT =
  '这个条目里有你看不到的内容，不能只改一段；请在任务里说明要改什么，由使用者来改'

export const EDIT_CRLF_TEXT =
  '这个文件的行尾是回车加换行，只改一段会把整篇的行尾都改掉；请在任务里说明要改什么，由使用者来改'
export const APPEND_HEADER_TEXT =
  '这个条目的头部写法特殊（例如全写在一行花括号里），加出处、问法或改核实日期会动到别的内容；请在任务里说明要改什么，由使用者来改'

const invalid = (message: string): Result<never> => fail('failure', 'validation_failed', message)

/** 头部原文（两行 `---` 之间）；`body` 是解析出来的正文。 */
export function headerSource(text: string, body: string): string {
  const head = text.slice(0, text.length - body.length)
  return head.replace(/^[^\n]*\n/, '').replace(/(^|\n)---[ \t]*(?:\r?\n)?$/, '$1')
}

/** 头部里的 YAML 注释。块文字的内容前有标量记号，不会认错。 */
export function headerComments(source: string): string[] {
  const out: string[] = []
  let previous = ''
  for (const token of new Lexer().lex(source)) {
    if (token.startsWith('#') && previous !== '\u001f') out.push(token.trimEnd())
    previous = token
  }
  return out
}

/** 原文里有没有 `kb_get` 不给这位读者看的：去掉的外部调研出处、看不到的取代目标、换掉的字段、头部注释。 */
function hidesContent(entry: TrustedEntry, target: TrustedEntry | null, reader: KbReader): boolean {
  if (reader.kind === 'user') return false
  const view = publicView(entry as Parameters<typeof publicView>[0])
  const shown: Record<string, unknown> = {
    title: view.title,
    summary: view.summary,
    ...view.fields,
    ...supersededFields(entry, target, reader),
  }
  return (
    Object.entries(entry.header).some(
      // 空的出处列表在视图里不写出来，不算隐藏。
      ([key, value]) =>
        !isDeepStrictEqual(shown[key], value) &&
        !(key === 'sources' && Array.isArray(value) && value.length === 0),
    ) || headerComments(headerSource(entry.text, entry.body)).length > 0
  )
}

/** 依次按字面替换。每个 `find` 要恰好出现一次，每替换一处核一次大小。说明不回显 `find`。 */
export function applyKbEdits(
  text: string,
  edits: readonly KbEdit[],
  maxBytes: number,
): Result<string> {
  let out = text
  for (const [i, { find, replace }] of edits.entries()) {
    if (find === '') return invalid(`第 ${i + 1} 处的 find 不能为空`)
    let count = 0
    const first = out.indexOf(find)
    for (let at = first; at >= 0; at = out.indexOf(find, at + 1)) count++
    if (count !== 1) {
      return invalid(
        `第 ${i + 1} 处的 find 在原文里出现了 ${count} 次，要恰好出现一次${count > 1 ? '；请多带一点前后文' : ''}`,
      )
    }
    out = out.slice(0, first) + replace + out.slice(first + find.length)
    const bytes = utf8Bytes(out)
    if (bytes > maxBytes)
      return invalid(`改完第 ${i + 1} 处以后有 ${bytes} 字节，这一级的文件不超过 ${maxBytes} 字节`)
  }
  return ok(out)
}

/** 在文末另起一段；`header` 是解析出来的头部，技能里的附件没有头部，为 null。 */
export function appendToKb(
  text: string,
  header: Record<string, unknown> | null,
  append: KbAppend,
  maxBytes: number,
): Result<string> {
  // 空白只认空格、制表符和换行：全角空格、不换行空格在正文里是字。
  const added = append.text
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/[ \t\n]+$/, '')
  if (added === '') return invalid('append 的 text 不能是空白')
  const parts = header === null ? null : splitKbText(text)
  let head = ''
  let body = text
  if (header !== null) {
    if (parts === null) return invalid('这个条目的头部读不出来，不能用 append')
    const next = { ...header }
    for (const key of ['sources', 'aliases'] as const) {
      const old = (header[key] ?? []) as string[]
      const more = [...new Set(append[key] ?? [])].filter((x) => !old.includes(x))
      if (more.length > 0) next[key] = [...old, ...more]
    }
    if (append.verified_on !== undefined) next.verified_on = append.verified_on
    const close = parts.close.endsWith('\n') ? parts.close : `${parts.close}\n`
    const yaml = patchHeader(parts.yaml, header, next)
    if (yaml === null) return invalid(APPEND_HEADER_TEXT)
    head = parts.open + yaml + close
    body = parts.body
  }
  const spaced = body === '' || body.endsWith('\n\n')
  const gap = spaced ? '' : body.endsWith('\n') ? '\n' : '\n\n'
  const out = `${head}${body}${gap}${added}\n`
  const bytes = utf8Bytes(out)
  return bytes > maxBytes
    ? invalid(`补完以后有 ${bytes} 字节，这一级的文件不超过 ${maxBytes} 字节`)
    : ok(out)
}

/** 这种知识不能用 `append` 写的项；都能写为 null。 */
function appendProblem(kind: 'norm' | 'internal' | 'skill' | 'skill_file', append: KbAppend) {
  if (kind === 'norm') return '规范每次修改都要换版本和生效日期，不能用 append；请用 edits 一起改'
  if (kind === 'internal') return null
  const extra = (['sources', 'aliases', 'verified_on'] as const).filter(
    (k) => append[k] !== undefined,
  )
  if (extra.length === 0) return null
  return `${kind === 'skill' ? '技能' : '技能里的附件'}不能用 append 写 ${extra.join('、')}，只能写 text`
}

/** 取目标并算出全文。`id` 已核过是可信三级的条目标识。`commit` 缺省取当前提交。 */
export async function editKbEntry(
  home: string,
  id: string,
  change: KbPartial,
  reader: KbReader,
  opts: { git?: GitOptions; commit?: string } = {},
): Promise<Result<{ after: string; commit: string }>> {
  const brain = raindownPaths(home).brain
  const git = {
    ...(opts.git?.bin ? { bin: opts.git.bin } : {}),
    ...(opts.git?.env ? { env: opts.git.env } : {}),
  }
  const missing = () => fail('failure', 'not_found', EDIT_TARGET_MISSING_TEXT)
  const p = classifyEntryId(id)
  if (p === null || p.kind === 'research') return missing()
  let commit = opts.commit
  if (commit === undefined) {
    const head = await readHeadCommit(brain, git)
    if (!head.ok) return head
    if (head.data === null) return missing()
    commit = head.data
  }
  const at = { commit }
  const read = async (entryId: string): Promise<Result<string | null>> => {
    const r = await readFileAt(brain, at, kbFilePath(entryId), git)
    if (r.ok) return ok(r.data.text)
    return r.error.code === 'git_failed' ? r : ok(null)
  }
  const entryAt = async (entryId: string): Promise<Result<TrustedEntry | null>> => {
    const r = await read(entryId)
    if (!r.ok || r.data === null) return r as Result<null>
    const parsed = trustedEntryOf(kbFilePath(entryId), Buffer.from(r.data, 'utf8'))
    return ok(parsed.ok ? parsed.entry : null)
  }

  // 技能里的文件按所属技能判看不看得到。
  const owner = await entryAt(p.kind === 'skill_file' ? p.root : id)
  if (!owner.ok) return owner
  if (owner.data === null || !entryVisible(owner.data, reader)) return missing()
  // 文件太多的技能谁也读不到，和不存在一样回。
  if (owner.data.tier === 'skill') {
    const tree = await listTreeAtCommit(brain, commit, owner.data.id, git)
    if (!tree.ok) return tree
    if (!skillFolderFits(tree.data, owner.data.id)) return missing()
  }
  let text = owner.data.text
  if (p.kind === 'skill_file') {
    const file = await read(id)
    if (!file.ok) return file
    if (file.data === null || !validateKbFile(kbFilePath(id), file.data).ok) return missing()
    text = file.data
  } else {
    const by = supersededById(owner.data)
    const target = by === null ? ok(null) : await entryAt(by)
    if (!target.ok) return target
    if (hidesContent(owner.data, target.data, reader))
      return fail('failure', 'validation_failed', EDIT_HIDDEN_TEXT)
  }
  // 入账前统一清洗会去掉回车。
  if (text.includes('\r')) return invalid(EDIT_CRLF_TEXT)
  const max = FILE_MAX_BYTES[p.kind === 'skill_file' ? 'skill' : p.kind]
  let after: Result<string>
  if ('edits' in change) after = applyKbEdits(text, change.edits, max)
  else {
    const problem = appendProblem(p.kind, change.append)
    if (problem !== null) return invalid(problem)
    const header = p.kind === 'skill_file' ? null : (owner.data.header as Record<string, unknown>)
    after = appendToKb(text, header, change.append, max)
  }
  return after.ok ? ok({ after: after.data, commit }) : after
}
