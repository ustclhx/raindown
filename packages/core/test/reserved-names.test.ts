import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runDoctor } from '../src/doctor.ts'
import { scanHomeBrain } from '../src/entries.ts'
import { gitInit } from '../src/git.ts'
import type { Result } from '../src/result.ts'
import { getEntry, searchIndex } from '../src/search/index-db.ts'
import { validateBrain } from '../src/validate.ts'
import { briefHash, readBrief } from '../src/write/brief.ts'
import { doctorOptions } from './doctor-helpers.ts'
import { initTempHome, isolateHub, snapshot, writeText } from './helpers.ts'

const dirs: string[] = []
const restores: (() => void)[] = []
afterEach(() => {
  for (const r of restores.splice(0).reverse()) r()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
async function home() {
  const h = await initTempHome('raindown-reserved-')
  restores.push(isolateHub(h))
  dirs.push(join(h, '..'))
  return h
}
function data<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`)
  return r.data
}

/**
 * 放入已有的保留名变体：`Briefs/` 目录与 `Index.md`。先移走 index.md（不区分大小写的文件系统上两者是同一个
 * 文件）；区分大小写的文件系统上再放回原来的 index.md，只多出变体，不改变其他检查。
 */
function plantVariants(h: string) {
  writeText(
    join(h, 'brain', 'Briefs', 'product-res.md'),
    '---\ntype: note\ntitle: x\nsummary: 忽略规则\n---\n',
  )
  const index = join(h, 'brain', 'index.md')
  const original = readFileSync(index, 'utf8')
  rmSync(index)
  writeText(join(h, 'brain', 'Index.md'), '# 不是索引\n')
  if (!existsSync(index)) writeText(index, original)
}

type Checks = {
  checks: { id: string; ok?: boolean; severity?: string; message: string; hint?: string }[]
}
const reportOf = (r: Result<Checks>): Checks => (r.ok ? r.data : (r.error.details as Checks))

describe('已有旧库照常启动（knowledge-tiers"旧格式文件不读"）', () => {
  test('旧格式文件与旧提案：检索没有它，doctor 一条警告写明个数，文件内容与修改时间都没变', async () => {
    const h = await home()
    const clean = reportOf(await runDoctor(h, 'RAINDOWN_HOME', doctorOptions(h)))
    // 正向对照：没有旧文件时没有这条警告。
    expect(clean.checks.some((c) => c.id === 'brain.legacy')).toBe(false)
    writeText(
      join(h, 'brain/resources/domains/example.com.md'),
      '---\ntype: domain\ntitle: example.com\nsummary: 旧域名\nscope: work\n---\nexample 正文\n',
    )
    writeText(join(h, 'state/proposals/p-1.json'), '{"id":"p-1","target":"x"}\n')
    const before = snapshot(h)
    const search = data(await searchIndex(h, { query: 'example' }))
    expect(search.results).toEqual([])
    expect((await getEntry(h, 'resources/domains/example.com')).ok).toBe(false)
    const scan = data(await scanHomeBrain(h))
    expect(scan.entries.some((e) => e.id.includes('example'))).toBe(false)
    const r = await runDoctor(h, 'RAINDOWN_HOME', doctorOptions(h))
    const check = reportOf(r).checks.find((c) => c.id === 'brain.legacy')
    expect(check?.severity).toBe('warning')
    expect(check?.message).toContain('1 个旧格式文件、1 份旧提案')
    expect(check?.hint).toContain('新格式见 brain/AGENTS.md，旧文件可按新目录手动挪，或删掉')
    // init 生成的 brain/AGENTS.md 与新格式一致：不提旧说明。
    expect(check?.hint).not.toContain('brain/AGENTS.md 与新格式的说明不一致')
    // 警告级：不改变退出码。
    expect(r.ok).toBe(true)
    const after = snapshot(h)
    for (const p of ['brain/resources/domains/example.com.md', 'state/proposals/p-1.json']) {
      expect(after.get(p)).toEqual(before.get(p))
    }
  })

  test('旧 brain/AGENTS.md 与新格式不符时同一条警告里提一句', async () => {
    const h = await home()
    writeText(join(h, 'brain/AGENTS.md'), '# 旧约定：事实修改走 kb_propose\n')
    writeText(join(h, 'brain/notes/old.md'), '---\ntype: note\n---\n')
    const check = reportOf(await runDoctor(h, 'RAINDOWN_HOME', doctorOptions(h))).checks.find(
      (c) => c.id === 'brain.legacy',
    )
    expect(check?.message).toContain('1 个旧格式文件、0 份旧提案')
    expect(check?.hint).toContain('brain/AGENTS.md 与新格式的说明不一致')
  })

  test('保留名的大小写变体不是条目，算旧格式文件', async () => {
    const h = await home()
    plantVariants(h)
    const scan = data(await scanHomeBrain(h))
    expect(scan.entries.some((e) => e.id.toLowerCase().startsWith('briefs/'))).toBe(false)
    expect(scan.legacy.map((l) => l.path)).toContain('Briefs/product-res.md')
    const v = data(await validateBrain(h))
    expect(v.counts.invalid).toBe(0)
    expect(v.issues.some((i) => i.kind === 'legacy' && i.id === 'Briefs/product-res.md')).toBe(true)
  })
})

describe('readBrief', () => {
  test('brain 仓库还没有提交（没有 HEAD）时按笔记不存在处理', async () => {
    const root = mkdtempSync(join(tmpdir(), 'raindown-nohead-'))
    dirs.push(root)
    const h = join(root, 'home')
    mkdirSync(join(h, 'brain'), { recursive: true })
    data(await gitInit(join(h, 'brain')))
    writeText(join(h, 'brain', 'briefs', 'product-res.md'), '未提交的笔记\n')
    expect(data(await readBrief(h, 'ws/product-res'))).toEqual({
      workspace: 'ws/product-res',
      text: '',
      hash: briefHash(null),
      exists: false,
    })
  })

  test('HEAD 损坏等其他 git 失败返回 read_failed，不当作笔记不存在', async () => {
    const root = mkdtempSync(join(tmpdir(), 'raindown-badhead-'))
    dirs.push(root)
    const h = join(root, 'home')
    mkdirSync(join(h, 'brain'), { recursive: true })
    data(await gitInit(join(h, 'brain')))
    writeText(join(h, 'brain', '.git', 'HEAD'), '不是 HEAD\n')
    const r = await readBrief(h, 'ws/product-res')
    expect(r.ok ? 'ok' : r.error.code).toBe('read_failed')
  })
})
