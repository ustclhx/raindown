import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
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
/** 照固定的时序，在真实的文件操作前后插入另一方的动作。 */
async function during(
  changes: Parameters<typeof replaceFiles>[1],
  on: Partial<
    Record<'rename' | 'renamed' | 'link' | 'linked', (src: string, dst: string) => void> & {
      unlink: (path: string) => void
    }
  >,
) {
  const { rename, link, unlink } = fs
  const spies = [
    spyOn(fs, 'rename').mockImplementation(async (src, dst) => {
      on.rename?.(String(src), String(dst))
      await rename(src, dst)
      on.renamed?.(String(src), String(dst))
    }),
    spyOn(fs, 'link').mockImplementation(async (src, dst) => {
      on.link?.(String(src), String(dst))
      await link(src, dst)
      on.linked?.(String(src), String(dst))
    }),
    spyOn(fs, 'unlink').mockImplementation(async (path) => {
      on.unlink?.(String(path))
      await unlink(path)
    }),
  ]
  try {
    return await replaceFiles(root, changes)
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
}
/** 像 bot 那样先写临时文件再改名换上。 */
function overwrite(path: string, content: string) {
  writeFileSync(join(dir, 'tmp'), content)
  renameSync(join(dir, 'tmp'), at(path))
}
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

test('新内容写到一半磁盘满：不留残余', async () => {
  const spy = spyOn(fs, 'writeFile').mockImplementationOnce(async (file) => {
    await (file as Awaited<ReturnType<typeof fs.open>>).write('半')
    throw full()
  })
  try {
    expect(await replaceFiles(root, [existing('a')])).toEqual(failed)
  } finally {
    spy.mockRestore()
  }
  expect(readdirSync(root)).toEqual(['a'])
})

test('第三个换不了，倒序恢复原件、权限，撤掉新增文件与空目录', async () => {
  const changes = [existing('a'), fresh('x/y/f'), existing('b'), existing('c')]
  const back: string[] = []
  const result = await during(changes, {
    rename: (src) => {
      if (src === at('c')) throw full()
    },
    linked: (_, dst) => {
      if (['a', 'b'].map(at).includes(dst) && read(dst.slice(root.length + 1)) === '原')
        back.push(dst)
    },
  })
  expect(result).toEqual(failed)
  expect(back).toEqual(['b', 'a'].map(at))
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
    let placed = false
    const result = await during(changes, {
      rename: (src) => {
        if (how === '回滚也失败' && src === at('b')) throw full()
      },
      renamed: (src, dst) => {
        if (how === '原地写原件' && src === at('sub/a')) writeFileSync(dst, '新原件')
      },
      link: (_, dst) => {
        if (how === '回滚也失败' && placed && dst === at('sub/a')) throw full()
      },
      linked: (_, dst) => {
        if (dst !== at('sub/a') || placed) return
        placed = true
        if (how === '整份替换下一份') overwrite('b', '别人')
        if (how === '换后改新文件') writeFileSync(dst, '别人')
        if (how === '改掉上级') {
          renameSync(at('sub'), at('moved'))
          symlinkSync(dir, at('sub'))
          writeFileSync(join(dir, 'a'), '新')
        }
      },
    })
    if (result.ok) throw Error('应当失败')
    expect(read('b')).toBe(how === '整份替换下一份' ? '别人' : '原')
    if (how === '整份替换下一份' || how === '原地写原件') {
      expect(result).toEqual({ ...failed, reason: 'changed' })
      expect(read('sub/a')).toBe(how === '原地写原件' ? '新原件' : '原')
      expect(readdirSync(root).sort()).toEqual(['b', 'sub'])
    } else {
      expect(result.left).toEqual(['sub/a'])
      if (how === '回滚也失败') expect(existsSync(at('sub/a'))).toBe(false)
      else expect(read('sub/a')).toBe(how === '换后改新文件' ? '别人' : '新')
      expect(readFileSync(join(result.originals ?? dir, 'originals/sub/a'), 'utf8')).toBe('原')
    }
  })
}

for (const [what, make, check] of [
  ['一份新文件', () => overwrite('a', '别人'), () => expect(read('a')).toBe('别人')],
  [
    '一个链接',
    () => {
      rmSync(at('a'))
      symlinkSync('b', at('a'))
    },
    () => expect(readlinkSync(at('a'))).toBe('b'),
  ],
  [
    '一个目录',
    () => {
      rmSync(at('a'))
      mkdirSync(at('a'))
      writeFileSync(at('a/x'), '别人')
    },
    () => expect(read('a/x')).toBe('别人'),
  ],
] as const) {
  test(`核对之后、挪走之前换成了${what}：放回原位，不盖掉`, async () => {
    const result = await during([existing('a')], {
      rename: (src) => {
        if (src === at('a')) make()
      },
    })
    expect(result).toEqual({ ...failed, reason: 'changed' })
    check()
    expect(readdirSync(root)).toEqual(['a'])
  })
}

test('挪走的不是那一份，原位又有了新文件：两份都留着', async () => {
  const result = await during([existing('a')], {
    rename: (src) => {
      if (src === at('a')) overwrite('a', '别人一')
    },
    renamed: (src) => {
      if (src === at('a')) writeFileSync(at('a'), '别人二')
    },
  })
  if (result.ok) throw Error('应当失败')
  expect([result.left, read('a')]).toEqual([['a'], '别人二'])
  expect(readFileSync(join(result.originals ?? dir, 'originals/a'), 'utf8')).toBe('别人一')
})

test('挪走之后、放上之前有了同名新文件：不盖掉，原件留着', async () => {
  const result = await during([existing('a')], {
    renamed: (src) => {
      if (src === at('a')) writeFileSync(at('a'), '别人')
    },
  })
  if (result.ok) throw Error('应当失败')
  expect([result.reason, result.left, read('a')]).toEqual(['changed', ['a'], '别人'])
  expect(readFileSync(join(result.originals ?? dir, 'originals/a'), 'utf8')).toBe('原')
})

for (const path of ['a', 'new']) {
  test(`回滚 ${path} 时，核对之后又被写了：bot 的内容留在原位`, async () => {
    const changes = [path === 'a' ? existing('a') : fresh('new'), existing('b')]
    let failing = false
    const late = (p: string) => {
      if (failing && p === at(path)) overwrite(path, '别人')
    }
    const result = await during(changes, {
      rename: (src, dst) => {
        late(dst === at(path) ? dst : src)
        if (src === at('b') || dst === at('b')) {
          failing = true
          throw full()
        }
      },
      unlink: late,
    })
    if (result.ok) throw Error('应当失败')
    expect([result.left, read(path), read('b')]).toEqual([[path], '别人', '原'])
    expect(result.originals).not.toBeNull()
    if (path === 'a')
      expect(readFileSync(join(result.originals ?? dir, 'originals/a'), 'utf8')).toBe('原')
  })
}

test('撤下来的新文件还被人开着写：留着，不当成都恢复了', async () => {
  let fd = -1
  let placed = false
  const result = await during([existing('a'), existing('b')], {
    rename: (src) => {
      if (src === at('b')) throw full()
    },
    linked: (_, dst) => {
      if (dst !== at('a')) return
      if (placed) writeSync(fd, '后来写的')
      else fd = openSync(at('a'), 'a')
      placed = true
    },
  })
  closeSync(fd)
  if (result.ok) throw Error('应当失败')
  expect([result.left, read('a')]).toEqual([['a'], '原'])
  expect(readFileSync(join(result.originals ?? dir, 'undo/a'), 'utf8')).toBe('新后来写的')
})

test('一个文件没恢复成时，另一个撤下来又被接着写的也列出来，按原来的位置放着', async () => {
  mkdirSync(at('sub'))
  let fd = -1
  let placed = false
  const result = await during([existing('sub/a'), existing('b'), existing('c')], {
    rename: (src) => {
      if (src !== at('c')) return
      overwrite('b', '别人')
      throw full()
    },
    linked: (_, dst) => {
      if (dst !== at('sub/a')) return
      if (placed) writeSync(fd, '后来写的')
      else fd = openSync(at('sub/a'), 'a')
      placed = true
    },
  })
  closeSync(fd)
  if (result.ok) throw Error('应当失败')
  expect([result.left.sort(), read('sub/a'), read('b')]).toEqual([['b', 'sub/a'], '原', '别人'])
  expect(readFileSync(join(result.originals ?? dir, 'undo/sub/a'), 'utf8')).toBe('新后来写的')
})

test('换完后 bot 用早先打开的旧文件接着写：整批原件都不清理，写明在哪', async () => {
  const changes = [existing('b'), existing('a'), existing('c')]
  const fd = openSync(at('a'), 'a')
  const result = await replaceFiles(root, changes)
  if (!result.ok) throw Error(result.reason)
  writeSync(fd, '后来写的')
  closeSync(fd)
  expect(await result.clean()).toBe(result.originals)
  expect(readFileSync(join(result.originals, 'originals/a'), 'utf8')).toBe('原后来写的')
  for (const p of ['b', 'c'])
    expect(readFileSync(join(result.originals, 'originals', p), 'utf8')).toBe('原')
  expect([read('a'), read('b')]).toEqual(['新', '新'])
})

test('途中 bot 的文件夹被挪走、原处另有一个：只给原件文件夹的名字', async () => {
  const swap = () => {
    renameSync(root, join(dir, 'moved'))
    mkdirSync(root)
  }
  const result = await during([existing('a'), existing('b')], {
    linked: (_, dst) => {
      if (dst === at('a')) swap()
    },
  })
  if (result.ok) throw Error('应当失败')
  expect(result.left).toEqual(['a'])
  const name = result.originals as string
  expect(name.startsWith('.raindown-restore-')).toBe(true)
  expect(readFileSync(join(dir, 'moved', name, 'originals/a'), 'utf8')).toBe('原')
})

test('放好之后文件夹才被挪走：清不掉原件，也只给名字', async () => {
  const result = await replaceFiles(root, [existing('a')])
  if (!result.ok) throw Error(result.reason)
  expect(await result.locate()).toBe(result.originals)
  renameSync(root, join(dir, 'moved'))
  mkdirSync(root)
  const name = result.originals.slice(root.length + 1)
  expect([await result.locate(), await result.clean()]).toEqual([name, name])
  expect(readFileSync(join(dir, 'moved', name, 'originals/a'), 'utf8')).toBe('原')
})

test('临时目录被换成同名目录，即使里面有相同的原件也不清理', async () => {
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
