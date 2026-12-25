import { expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test.each(['SIGINT', 'SIGTERM'] as const)(
  '--serve：没有终端输入也一直开着，收到 %s 才停，并清掉临时目录',
  async (signal) => {
    const tmp = mkdtempSync(join(tmpdir(), 'raindown-ui-walk-'))
    const run = Bun.spawn(
      [process.execPath, join(import.meta.dir, 'ui-walk.ts'), 'board', '--serve'],
      { env: { ...process.env, TMPDIR: tmp }, stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' },
    )
    try {
      let printed = ''
      const reader = run.stdout.getReader()
      while (!printed.includes('\n')) {
        const { done, value } = await reader.read()
        if (done) break
        printed += new TextDecoder().decode(value)
      }
      const url = /^board\s+(http:\S+)/.exec(printed)?.[1] as string
      expect(url).toBeDefined()
      // 打印完地址再等一会儿：以前到这里就退出了。
      expect(await Promise.race([run.exited, Bun.sleep(1000).then(() => '还开着')])).toBe('还开着')
      expect((await fetch(url)).status).toBe(200)
      expect(readdirSync(tmp)).not.toEqual([])

      run.kill(signal)
      expect(await run.exited).toBe(0)
      expect(readdirSync(tmp)).toEqual([])
    } finally {
      run.kill('SIGKILL')
      await run.exited
      rmSync(tmp, { recursive: true, force: true })
    }
  },
  60_000,
)
