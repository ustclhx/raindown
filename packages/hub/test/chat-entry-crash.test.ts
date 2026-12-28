import { expect, test } from 'bun:test'
import { existsSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { openLedger } from '../src/index.ts'
import { must } from './ledger-helpers.ts'

/** 总入口裁决途中进程没了，再打开没有半批（add-conversation 4.3）。 */

const TIMES = 100
const AT_ONCE = 8

async function run(point: string) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'chat-entry-crash.ts')], {
    env: { ...process.env, POINT: point },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  await child.exited
  const [at, after] = out
    .trim()
    .split('\n')
    .map((line) => (line === '' ? undefined : JSON.parse(line)))
  if (at === undefined) throw new Error(`没有走到裁决：${err}`)
  return { signal: child.signalCode, err, at, after }
}

test(`停在 ${TIMES} 个不同的地方：没提交的一张都没有，提交了的五张都在`, async () => {
  const { wrote } = (await run('count')).after as { wrote: number }
  expect(wrote).toBeGreaterThan(5)
  const points = Array.from({ length: TIMES }, (_, i) => {
    const at = i % (wrote + 2)
    return at === wrote ? 'commit' : at === wrote + 1 ? 'done' : String(at + 1)
  })
  const kinds = { none: 0, all: 0 }
  const one = async (point: string) => {
    const { signal, err, at } = await run(point)
    try {
      expect([point, signal, err]).toEqual([point, 'SIGKILL', ''])
      const store = await openLedger(at.path)
      try {
        const whole = point === 'done'
        expect([point, store.seq() > at.seq]).toEqual([point, whole])
        expect([point, store.countTasks({})]).toEqual([point, whole ? 5 : 0])
        must(store.rebuild())
        expect([point, store.countTasks({})]).toEqual([point, whole ? 5 : 0])
        kinds[whole ? 'all' : 'none']++
      } finally {
        store.close()
      }
    } finally {
      for (const dir of [at.dir, dirname(at.home)])
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    }
  }
  const lanes = Array.from({ length: AT_ONCE }, async () => {
    for (let p = points.shift(); p !== undefined; p = points.shift()) await one(p)
  })
  await Promise.all(lanes)
  expect(kinds.none + kinds.all).toBe(TIMES)
  expect(kinds.all).toBeGreaterThan(0)
}, 240_000)
