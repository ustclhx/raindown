import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { raindownPaths } from '@raindown/core'
import { startClaimExpiry } from '../src/delivery/expiry.ts'
import { openLedger, runHub } from '../src/index.ts'
import { flowHome, HOUR, openFlowHub, threeDrafts } from './flow-hub-fixtures.ts'
import { FakeClock } from './server-fixtures.ts'

/**
 * 30 秒清扫里工作流那一步要等知识库：同一时刻只跑一次，启动那次和定时的共用一份；停机先不再开新的一轮，等在途的
 * 写完才关账本。
 */

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})
/** 让一轮事件循环，已经能往下走的都走完。 */
const settle = () => Bun.sleep(30)

test('上一轮没做完不开新的一轮；停下来等在途的，之后不再开', async () => {
  const at = await flowHome(['ws/demo-app'])
  const h = await openFlowHub(at)
  try {
    const open: ReturnType<typeof Promise.withResolvers<void>>[] = []
    const stop = startClaimExpiry({
      ledger: h.store,
      clock: h.clock,
      chat: null,
      flows: () => {
        const one = Promise.withResolvers<void>()
        open.push(one)
        return one.promise
      },
    })
    await h.clock.advance(65_000)
    expect(open).toHaveLength(1)
    // 出了错也算做完，下一轮照常。
    open[0]?.reject(new Error('这一轮没成'))
    await settle()
    await h.clock.advance(31_000)
    expect(open).toHaveLength(2)

    let stopped = false
    const stopping = stop().then(() => {
      stopped = true
    })
    await h.clock.advance(120_000)
    await settle()
    expect([stopped, open.length]).toEqual([false, 2])
    open[1]?.resolve()
    await stopping
    await h.clock.advance(120_000)
    expect(open).toHaveLength(2)
  } finally {
    await h.drop()
  }
})

test('真的中枢：启动补扫慢、跨了两轮、这时停机，等它写完再关账本，只停一次，没有报错', async () => {
  const at = await flowHome(['ws/demo-app'])
  cleanups.push(() => rmSync(dirname(at.home), { recursive: true, force: true }))
  const first = await openFlowHub(at)
  const run = await first.start('ws/demo-app', threeDrafts())
  await first.close()

  // 固定的那几页还在不在，每一轮都问一次 git：换成一个等到放行才答的，记下问了几次。
  const real = Bun.which('git') as string
  const bin = join(dirname(at.home), 'bin')
  const [asked, go] = [join(bin, 'asked'), join(bin, 'go')]
  mkdirSync(bin)
  writeFileSync(asked, '')
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
case "$*" in
  *--batch-check*)
    echo x >> '${asked}'
    until [ -e '${go}' ]; do sleep 0.02; done ;;
esac
exec '${real}' "$@"
`,
    { mode: 0o755 },
  )
  const path = process.env.PATH
  cleanups.unshift(() => {
    writeFileSync(go, '')
    process.env.PATH = path
  })
  process.env.PATH = `${bin}:${path}`
  const taken = () => readFileSync(asked, 'utf8').length / 2
  const clock = new FakeClock(first.clock.now() + 30 * HOUR)
  const warned: string[] = []
  const started = await runHub({
    home: at.home,
    port: 0,
    clock,
    logger: { info() {}, warn: (...said: unknown[]) => void warned.push(JSON.stringify(said)) },
    secrets: { watch: false },
    inbox: { watch: false, channels: [] },
  })
  if (!started.ok) throw new Error(started.error.message)
  while (taken() === 0) await settle()
  await clock.advance(65_000)
  await settle()
  expect(taken()).toBe(1)

  let stopped = false
  const stopping = started.data.stop().then(() => {
    stopped = true
  })
  await settle()
  expect(stopped).toBe(false)
  writeFileSync(go, '')
  await stopping
  expect(warned.filter((w) => w.includes('工作流'))).toEqual([])

  const store = await openLedger(raindownPaths(at.home).ledgerDb)
  try {
    const paused = store.eventsAfter(0, {}, -1).filter((e) => e.type === 'flow.paused')
    expect(paused.map((e) => e.payload)).toMatchObject([{ run_id: run, reason: 'deadline' }])
  } finally {
    store.close()
  }
}, 30_000)
