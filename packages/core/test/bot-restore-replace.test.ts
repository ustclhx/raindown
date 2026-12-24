import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { replaceFiles } from '../src/bot-archive/replace.ts'

let dir: string, root: string
const at = (p: string) => join(root, p)
const read = (p: string) => readFileSync(at(p), 'utf8')
const fresh = (path: string) => ({ path, bytes: Buffer.from('新'), original: null })
function existing(path: string) {
  writeFileSync(at(path), '原')
  chmodSync(at(path), 0o751)
  return { ...fresh(path), original: { bytes: Buffer.from('原'), mode: 0o751 } }
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'restore-'))
  root = join(dir, 'demo-bot')
  mkdirSync(root)
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})
const failed = { ok: false as const, reason: 'write_failed' as const, left: [], originals: null }
const full = () => Object.assign(new Error('磁盘满'), { code: 'ENOSPC' })

test('换完留着硬链接原件，沿用权限，嵌套新文件用普通权限，空文件和原字节读回一致', async () => {
  mkdirSync(at('a'))
  const one = existing('a/run')
  const inode = statSync(at(one.path)).ino
  const bytes = Buffer.from([0xff, 0, 0xfe])
  const result = await replaceFiles(root, [
    { ...one, bytes },
    { ...fresh('b/c/empty'), bytes: Buffer.alloc(0) },
  ])
  if (!result.ok) throw Error(result.reason)
  expect(result.originals.startsWith(at('.raindown-restore-'))).toBe(true)
  expect(statSync(result.originals).mode & 0o777).toBe(0o700)
  expect(statSync(join(result.originals, 'originals/a/run')).ino).toBe(inode)
  expect(readFileSync(at(one.path))).toEqual(bytes)
  expect(statSync(at(one.path)).mode & 0o777).toBe(0o751)
  expect(statSync(at('b/c/empty')).mode & 0o777).toBe(0o666 & ~process.umask())
  expect(read('b/c/empty')).toBe('')
  await result.clean()
  expect(existsSync(result.originals)).toBe(false)
})

test('清理不动陌生文件或其他轮次', async () => {
  const result = await replaceFiles(root, [existing('a')])
  if (!result.ok) throw Error(result.reason)
  mkdirSync(at('.raindown-restore-other'))
  const extra = join(result.originals, 'extra')
  writeFileSync(extra, '保留')
  await result.clean()
  expect(readFileSync(extra, 'utf8')).toBe('保留')
  expect(existsSync(at('.raindown-restore-other'))).toBe(true)
})

test('拒绝越界、空段、链接、同名目录和只差大小写的文件或上级', async () => {
  mkdirSync(at('sub'))
  symlinkSync(dir, at('sub/link'))
  writeFileSync(at('notes.md'), '留')
  for (const p of [
    '../outside',
    join(dir, 'outside'),
    'sub//x',
    'sub/link/outside',
    'sub',
    'Notes.md',
    'Sub/test',
  ]) {
    expect(await replaceFiles(root, [fresh(p)])).toEqual({ ...failed, reason: 'unsafe_path' })
  }
  expect(read('notes.md')).toBe('留')
  expect(existsSync(join(dir, 'outside'))).toBe(false)
})

for (const op of ['mkdir', 'writeFile', 'link'] as const) {
  test(`准备期间 ${op} 失败，没动任何文件`, async () => {
    const changes = [fresh('new/f'), existing('a'), existing('b')]
    const spy = spyOn(fs, op).mockRejectedValueOnce(full())
    try {
      expect(await replaceFiles(root, changes)).toEqual(failed)
    } finally {
      spy.mockRestore()
    }
    expect(readdirSync(root).sort()).toEqual(['a', 'b'])
    expect(read('a')).toBe('原')
  })
}

test('第三次改名失败，倒序恢复原件、权限，撤掉新增文件与空目录', async () => {
  const changes = [existing('a'), fresh('x/y/f'), existing('b'), existing('c')]
  const rename = fs.rename
  const order: string[] = []
  const spy = spyOn(fs, 'rename').mockImplementation(async (src, dst) => {
    order.push(String(dst))
    if (dst === at('c')) throw full()
    await rename(src, dst)
  })
  try {
    expect(await replaceFiles(root, changes)).toEqual(failed)
  } finally {
    spy.mockRestore()
  }
  expect(order).toEqual(['a', 'b', 'c', 'b', 'a'].map(at))
  expect(readdirSync(root).sort()).toEqual(['a', 'b', 'c'])
  expect(read('a')).toBe('原')
  expect(statSync(at('b')).mode & 0o777).toBe(0o751)
})

test('同名新文件恰在放上去时出现，不能覆盖，也不删除非空目录', async () => {
  const link = fs.link
  const spy = spyOn(fs, 'link').mockImplementation(async (src, dst) => {
    if (dst === at('nested/a')) writeFileSync(dst, '别人')
    await link(src, dst)
  })
  try {
    expect(await replaceFiles(root, [fresh('nested/a')])).toEqual({ ...failed, reason: 'changed' })
  } finally {
    spy.mockRestore()
  }
  expect(read('nested/a')).toBe('别人')
})

test('换之前内容已经不同', async () => {
  const one = existing('a')
  writeFileSync(at('a'), '别人')
  expect(await replaceFiles(root, [one])).toEqual({ ...failed, reason: 'changed' })
  expect(read('a')).toBe('别人')
})

for (const how of [
  '整份替换下一份',
  '原地写原件',
  '换后改新文件',
  '回滚也失败',
  '改掉上级',
] as const) {
  test(how, async () => {
    mkdirSync(at('sub'))
    const changes = [existing('sub/a'), existing('b')]
    const rename = fs.rename
    const spy = spyOn(fs, 'rename').mockImplementation(async (src, dst) => {
      if (dst === at('sub/a')) {
        if (how === '回滚也失败' && read('sub/a') === '新') throw full()
        if (how === '原地写原件') writeFileSync(dst, '新原件')
        await rename(src, dst)
        if (how === '整份替换下一份') {
          writeFileSync(at('tmp'), '别人')
          renameSync(at('tmp'), at('b'))
        }
        if (how === '换后改新文件') writeFileSync(dst, '别人')
        if (how === '改掉上级') {
          renameSync(at('sub'), at('moved'))
          symlinkSync(dir, at('sub'))
          writeFileSync(join(dir, 'a'), '新')
        }
        return
      }
      if (how === '回滚也失败') throw full()
      await rename(src, dst)
    })
    let result: Awaited<ReturnType<typeof replaceFiles>>
    try {
      result = await replaceFiles(root, changes)
    } finally {
      spy.mockRestore()
    }
    if (result.ok) throw Error('应当失败')
    expect(read('b')).toBe(how === '整份替换下一份' ? '别人' : '原')
    if (how === '整份替换下一份' || how === '原地写原件') {
      expect(result).toEqual({ ...failed, reason: 'changed' })
      expect(read('sub/a')).toBe(how === '原地写原件' ? '新原件' : '原')
    } else {
      expect(result.left).toEqual(['sub/a'])
      expect(read('sub/a')).toBe(how === '换后改新文件' ? '别人' : '新')
      expect(readFileSync(join(result.originals ?? dir, 'originals/sub/a'), 'utf8')).toBe('原')
    }
  })
}

test('临时目录被换成同名目录，即使里面有相同硬链接也不清理', async () => {
  const result = await replaceFiles(root, [existing('a')])
  if (!result.ok) throw Error(result.reason)
  renameSync(result.originals, at('moved'))
  mkdirSync(result.originals)
  renameSync(at('moved/originals'), join(result.originals, 'originals'))
  await result.clean()
  expect(existsSync(join(result.originals, 'originals/a'))).toBe(true)
})

test('准备途中临时目录变成链接，不沿链接写下一份', async () => {
  const write = fs.writeFile
  const spy = spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
    await write(...args)
    const temp = at(readdirSync(root).find((s) => s.startsWith('.raindown-restore-')) as string)
    renameSync(temp, at('moved'))
    symlinkSync(dir, temp)
  })
  try {
    const result = await replaceFiles(root, [fresh('a'), fresh('b')])
    expect(result.ok).toBe(false)
    expect(existsSync(join(dir, 'new-1'))).toBe(false)
    expect(existsSync(at('a'))).toBe(false)
  } finally {
    spy.mockRestore()
  }
})
