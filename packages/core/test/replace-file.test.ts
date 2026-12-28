import { afterEach, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { replaceFile } from '../src/replace-file.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const modeOf = (p: string) => statSync(p).mode & 0o777

test('权限和原来一样；换之前的临时文件就不比原来宽；没换成的不留临时文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'raindown-replace-'))
  dirs.push(dir)
  const file = join(dir, 'a.yaml')
  writeFileSync(file, '旧')
  for (const mode of [0o600, 0o640, 0o644, 0o664]) {
    chmodSync(file, mode)
    const seen: number[] = []
    const look = () => {
      const tmp = readdirSync(dir).filter((f) => f.endsWith('.tmp'))
      seen.push(...tmp.map((f) => modeOf(join(dir, f))))
      return true
    }
    expect(replaceFile(file, `新 ${mode}`, look)).toBe(true)
    expect([seen, modeOf(file), readFileSync(file, 'utf8')]).toEqual([[mode], mode, `新 ${mode}`])
    expect(replaceFile(file, '不要', () => false)).toBe(false)
    expect([readdirSync(dir), readFileSync(file, 'utf8')]).toEqual([['a.yaml'], `新 ${mode}`])
  }
})

/** 自己写临时文件再改名的地方，为什么不用 `replaceFile`。 */
const OWN: Record<string, string> = {
  'bot-archive/export.ts': '导出的包，写在使用者选的地方',
  'bot-archive/files.ts': '挪开原文件，不是换内容',
  'bot-archive/replace.ts': '挪整个文件夹',
  'daemon/logs.ts': '日志换名',
  'replace-file.ts': '就是它',
  'state-file.ts': '运行状态，固定 0600',
  'write/commit.ts': '知识库文件，自己照原来的权限写',
  'write/knowledge.ts': '知识库文件，权限按历史里记的',
}
test('改 config 里已有的文件都用 replaceFile，不自己改名', async () => {
  const src = join(import.meta.dir, '../src')
  const found: string[] = []
  for await (const f of new Bun.Glob('**/*.ts').scan(src))
    if (/\brename(Sync)?\(/.test(readFileSync(join(src, f), 'utf8'))) found.push(f)
  const extra = found.filter((f) => !(f in OWN))
  if (extra.length > 0)
    throw new Error(
      `${extra.join('、')} 自己改名换文件。改 config 里已有的文件用 replaceFile（src/replace-file.ts），它保留原来的权限；别的在 test/replace-file.test.ts 的 OWN 里登记原因`,
    )
  expect(Object.keys(OWN).filter((f) => !found.includes(f))).toEqual([])
})
