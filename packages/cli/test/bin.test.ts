import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { devCopyRefusal } from '../src/run.ts'

/** 使用真实 bin 符号链接，确保 Bun 解析入口路径后仍保留别名提示。 */
test('flow bin 只增加 stderr 改名提示，JSON stdout 与退出码保持一致', () => {
  const root = mkdtempSync(join(tmpdir(), 'raindown-bin-'))
  try {
    const bin = join(root, 'flow')
    symlinkSync(new URL('../src/flow.ts', import.meta.url).pathname, bin)
    const env = { ...process.env, RAINDOWN_HOME: join(root, 'home') }
    for (const args of [
      ['--version', '--json'],
      ['unknown-command', '--json'],
    ]) {
      const current = Bun.spawnSync(
        [process.execPath, new URL('../src/main.ts', import.meta.url).pathname, ...args],
        { env },
      )
      const legacy = Bun.spawnSync([process.execPath, bin, ...args], { env })
      expect(legacy.stdout.toString()).toBe(current.stdout.toString())
      expect(current.exitCode).toBe(args[0] === '--version' ? 0 : 2)
      expect(legacy.exitCode).toBe(current.exitCode)
      expect(legacy.stderr.toString()).toBe(`flow 命令已更名为 raindown\n${current.stderr}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('开发用的副本没说用哪个数据目录就停下；正式安装、指定了目录或换了主目录的照常', () => {
  const root = mkdtempSync(join(tmpdir(), 'raindown-dev-copy-'))
  const home = homedir()
  try {
    const copy = join(root, 'copy')
    const clone = join(root, 'clone')
    mkdirSync(join(clone, '.git'), { recursive: true })
    mkdirSync(copy)
    writeFileSync(join(copy, '.git'), 'gitdir: /somewhere\n')
    expect(devCopyRefusal({}, copy, home)).toContain('export RAINDOWN_HOME=')
    expect(devCopyRefusal({}, clone, home)).toBeNull()
    expect(devCopyRefusal({}, root, home)).toBeNull()
    expect(devCopyRefusal({ RAINDOWN_HOME: join(root, 'data') }, copy, home)).toBeNull()
    expect(devCopyRefusal({}, copy, '/another/home')).toBeNull()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
