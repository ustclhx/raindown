/**
 * 由 zod 定义生成仓库根 `schemas/` 下的 JSON Schema（design D12），以及 `docs/hub-auth.md` 里
 * "身份 × 接口"那张表（来自守卫表的共享数据 `packages/hub/test/guard-table.ts`，add-bot-access D17）。
 * 另生成 `schemas/kb/fields.md`：`brain/AGENTS.md` 模板里的字段说明，与 `schemas/kb/` 同源（add-reviewed-knowledge D2）。
 * - `bun run schemas:gen`：重新生成并写入；
 * - `bun run schemas:check`：重新生成并与已提交的文件比较，有差异（含多余或缺失文件）则非零退出。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { kbFieldDocs } from '../packages/core/src/kb/schema.ts'
import { ENDPOINTS } from '../packages/core/src/ledger/protocol.ts'
import { jsonSchemas } from '../packages/core/src/schema/index.ts'
import { CALLERS, renderGuardTable } from '../packages/hub/test/guard-table.ts'

const root = fileURLToPath(new URL('../schemas', import.meta.url))
const check = process.argv.includes('--check')

const expected = new Map(
  Object.entries(jsonSchemas()).map(([file, schema]) => [
    file,
    `${JSON.stringify(schema, null, 2)}\n`,
  ]),
)

function listJson(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name)
    if (d.isDirectory()) return listJson(p)
    return d.name.endsWith('.json') ? [relative(root, p).split('\\').join('/')] : []
  })
}

const existing = new Set(listJson(root))

const fieldsDoc = join(root, 'kb/fields.md')
const fieldsWant = `${kbFieldDocs()}\n`
const fieldsNow = existsSync(fieldsDoc) ? readFileSync(fieldsDoc, 'utf8') : null

const hubAuthDoc = fileURLToPath(new URL('../docs/hub-auth.md', import.meta.url))
const TABLE_START =
  '<!-- 下面这张表由 bun run schemas:gen 从 packages/hub/test/guard-table.ts 生成，不要手改 -->'
const TABLE_END = '<!-- 生成的表到此为止 -->'

/** 把文档里两个标记之间的内容换成按守卫数据生成的表。 */
function withGuardTable(text: string): string {
  const start = text.indexOf(TABLE_START)
  const end = text.indexOf(TABLE_END)
  if (start < 0 || end < start) throw new Error(`docs/hub-auth.md 缺少生成表的标记：${TABLE_START}`)
  const defs = Object.values(ENDPOINTS)
  const scoped = defs.filter((d) => d.role === 'scoped').length
  const summary = `共 ${defs.length} 个接口，其中 ${scoped} 个按范围放行，守卫逐一核对 ${defs.length * CALLERS.length} 格。`
  return `${text.slice(0, start + TABLE_START.length)}\n${summary}\n\n${renderGuardTable(ENDPOINTS)}\n${text.slice(end)}`
}
const docNow = readFileSync(hubAuthDoc, 'utf8')
const docWant = withGuardTable(docNow)

if (check) {
  const problems: string[] = []
  for (const [file, content] of expected) {
    const p = join(root, file)
    if (!existsSync(p)) problems.push(`缺少 schemas/${file}`)
    else if (readFileSync(p, 'utf8') !== content) problems.push(`schemas/${file} 与定义不一致`)
  }
  for (const file of existing) {
    if (!expected.has(file)) problems.push(`schemas/${file} 是多余的文件`)
  }
  if (docNow !== docWant) problems.push('docs/hub-auth.md 的"身份 × 接口"表与守卫表不一致')
  if (fieldsNow !== fieldsWant)
    problems.push('schemas/kb/fields.md 与知识库模式生成的字段说明不一致')
  if (problems.length > 0) {
    console.error(`${problems.join('\n')}\n请运行 bun run schemas:gen 并提交结果。`)
    process.exit(1)
  }
  console.log(`schemas/ 与定义一致（${expected.size} 个文件）`)
} else {
  for (const file of existing) {
    if (!expected.has(file)) rmSync(join(root, file))
  }
  for (const [file, content] of expected) {
    const p = join(root, file)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, content)
  }
  if (docNow !== docWant) writeFileSync(hubAuthDoc, docWant)
  writeFileSync(fieldsDoc, fieldsWant)
  console.log(`已生成 ${expected.size} 个 JSON Schema 到 schemas/，并更新 docs/hub-auth.md 的表`)
}
