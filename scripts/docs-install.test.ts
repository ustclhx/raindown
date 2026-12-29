import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('安装说明的命令能原样粘贴：没有 # 说明，没有要自己替换的占位', () => {
  const text = readFileSync(new URL('../docs/install.md', import.meta.url), 'utf8')
  // 列表里的代码块有缩进，也要查到。
  const blocks = [...text.matchAll(/^ *```sh\n([\s\S]*?)^ *```/gm)].map((m) => m[1] ?? '')
  expect(blocks.length).toBeGreaterThan(10)
  for (const block of blocks) {
    expect(block, '默认交互式 zsh 不识别 # 注释，请把说明移到代码块外').not.toMatch(
      /(^|[ \t])#([ \t]|$)/m,
    )
    expect(
      block,
      '尖括号会被终端当成重定向，路径占位照抄会报错：请改成能直接运行的写法',
    ).not.toMatch(/<[^<>\n]+>|\/绝对路径|\/新位置/)
  }
})

// ---------- 升级、退回那两段命令断在半路 ----------

setDefaultTimeout(20_000)
const homes: string[] = []
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Fault = 'none' | 'fail' | 'kill'
/**
 * 在临时主目录里原样粘贴一段。git、bun、raindown 换成只记一笔的替身；cp、mv 是真的，
 * `nth` 那一次换成失败（cp 先复制出半份）或整段被强行关掉。
 */
function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'raindown-docs-install-'))
  homes.push(home)
  const data = join(home, 'raindown-home')
  const bin = join(home, 'bin')
  for (const d of [join(data, 'state'), join(data, 'brain'), join(home, 'raindown-app'), bin])
    mkdirSync(d, { recursive: true })
  const put = (words: string) => {
    writeFileSync(join(data, 'state', 'ledger'), words)
    writeFileSync(join(data, 'brain', 'page.md'), words)
  }
  const inside = (dir: string) =>
    ['state/ledger', 'brain/page.md'].map((f) =>
      existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : null,
    )
  const script = (name: string, body: string) =>
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  script('git', '[ "$1" = rev-parse ] && echo 0123abc; exit 0')
  script('bun', 'exit 0')
  script('raindown', '[ "$2" = "$REFUSE" ] && exit 1; exit 0')
  for (const name of ['cp', 'mv']) {
    const half = name === 'cp' ? 'for to; do :; done; mkdir -p "$to/state"' : ':'
    script(
      name,
      `echo x >> "$COUNT.${name}"
if [ "$FAULT_AT" = "${name} $(wc -l < "$COUNT.${name}" | tr -d ' ')" ]; then
  ${half}
  [ "$FAULT" = kill ] && kill -9 $PPID
  exit 1
fi
exec /bin/${name} "$@"`,
    )
  }
  const text = readFileSync(new URL('../docs/install.md', import.meta.url), 'utf8')
  const blocks = [...text.matchAll(/^```sh\n([\s\S]*?)^```/gm)].map((m) => m[1] ?? '')
  let runs = 0
  const paste = (
    marker: string,
    o: { input?: string; fault?: Fault; at?: string; refuse?: string } = {},
  ) => {
    const block = blocks.find((b) => b.includes(marker))
    if (block === undefined) throw new Error(`docs/install.md 里找不到这一段：${marker}`)
    const r = spawnSync('/bin/zsh', ['-f', '-c', `${block}\nexit $?`], {
      cwd: home,
      env: {
        HOME: home,
        PATH: `${bin}:/usr/bin:/bin`,
        COUNT: join(home, `count-${++runs}`),
        FAULT: o.fault ?? 'none',
        FAULT_AT: o.at ?? '',
        REFUSE: o.refuse ?? '-',
      },
      input: o.input ?? '',
      encoding: 'utf8',
    })
    return { ok: r.status === 0, out: `${r.stdout}${r.stderr}` }
  }
  const listed = () =>
    readdirSync(home)
      .filter((n) => n.startsWith('raindown-backup-'))
      .sort()
      .map((n) => join(home, n))
  return {
    home,
    data,
    put,
    inside,
    listed,
    upgrade: (o = {}) => paste('git pull --ff-only', o),
    back: (backup: string, o = {}) => paste('read -r backup', { input: `${backup}\n`, ...o }),
  }
}
const OLD = ['旧数据', '旧数据']
const NEW = ['新数据', '新数据']
/** 升级过、又写了新数据的一份。 */
function upgraded() {
  const s = sandbox()
  s.put('旧数据')
  expect(s.upgrade().ok).toBe(true)
  s.put('新数据')
  const [backup] = s.listed() as [string]
  return { ...s, backup }
}
/** 命令打印出来的另存位置。 */
const savedAt = (out: string) => /会另存在 (.+)$/m.exec(out)?.[1] ?? '没有打印另存位置'

test.each(['fail', 'kill'] as const)(
  '升级：备份复制到一半断了（%s），不会被列成一份备份；重来以后列出来的是完整的',
  (fault) => {
    const s = sandbox()
    s.put('旧数据')
    expect(s.upgrade({ fault, at: 'cp 1' }).ok).toBe(false)
    expect(s.listed()).toEqual([])
    expect(s.upgrade().ok).toBe(true)
    expect(s.listed().map((b) => s.inside(join(b, 'data')))).toEqual([OLD])
    expect(readFileSync(join(s.listed()[0] as string, 'version'), 'utf8')).toBe('0123abc\n')
  },
)

test('退回：换成备份那份，备份不动，升级后的数据留在打印出来的位置', () => {
  const s = upgraded()
  const r = s.back(s.backup)
  expect(r.ok).toBe(true)
  expect(s.inside(s.data)).toEqual(OLD)
  expect(s.inside(join(s.backup, 'data'))).toEqual(OLD)
  expect(s.inside(savedAt(r.out))).toEqual(NEW)
})

test('退回：复制或第一次移动没成，原来的数据还在原处，再粘贴一次就行', () => {
  for (const at of ['cp 1', 'mv 1']) {
    const s = upgraded()
    const r = s.back(s.backup, { fault: 'fail', at })
    expect([at, r.ok, s.inside(s.data)]).toEqual([at, false, NEW])
    expect(r.out).not.toContain('数据已经换成升级前的')
    expect([at, s.back(s.backup).ok, s.inside(s.data)]).toEqual([at, true, OLD])
  }
})

test('退回：第二次移动没成，把原来的数据放回去；再粘贴一次就行', () => {
  const s = upgraded()
  const r = s.back(s.backup, { fault: 'fail', at: 'mv 2' })
  expect(r.ok).toBe(false)
  expect(r.out).toContain('原来的数据已经放回原处')
  expect(s.inside(s.data)).toEqual(NEW)
  expect(s.back(s.backup).ok).toBe(true)
  expect(s.inside(s.data)).toEqual(OLD)
})

test('退回：两次移动之间被强行关掉，另存位置已经打印；再粘贴会给出放回去的那一行，照做后能重来', () => {
  const s = upgraded()
  const cut = s.back(s.backup, { fault: 'kill', at: 'mv 2' })
  expect(cut.ok).toBe(false)
  expect(existsSync(s.data)).toBe(false)
  expect(s.inside(savedAt(cut.out))).toEqual(NEW)
  const again = s.back(s.backup)
  expect(again.ok).toBe(false)
  const line = /^mv .+$/m.exec(again.out)?.[0] ?? '没有给出放回去的命令'
  spawnSync('/bin/zsh', ['-f', '-c', line], { env: { HOME: s.home, PATH: '/usr/bin:/bin' } })
  expect(s.inside(s.data)).toEqual(NEW)
  expect(s.back(s.backup).ok).toBe(true)
  expect(s.inside(s.data)).toEqual(OLD)
})

test('退回：数据换好以后才断的，看得出来已经换好', () => {
  const s = upgraded()
  const r = s.back(s.backup, { refuse: 'install' })
  expect(r.ok).toBe(false)
  expect(r.out).toContain('数据已经换成升级前的')
  expect(s.inside(s.data)).toEqual(OLD)
})

test('退回：不完整的备份不收，什么都没动', () => {
  const s = upgraded()
  const part = join(s.home, 'raindown-backup-part')
  mkdirSync(part)
  cpSync(join(s.backup, 'data'), join(part, 'data'), { recursive: true })
  expect(s.back(part).ok).toBe(false)
  expect(s.inside(s.data)).toEqual(NEW)
})
