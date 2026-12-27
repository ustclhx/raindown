/**
 * 在单独的进程里检索，由 `kb-meaning.test.ts` 运行：`bun meaning-probe.ts <offline|broken> <数据目录> <问法>…`。
 *
 * - `offline`：拦住这个进程的一切对外连接再检索。macOS 上外面另用系统沙箱拦一层，本机代码也连不出去。
 * - `broken`：推理库加载不了。
 */
import { mock } from 'bun:test'
import dgram from 'node:dgram'
import dns from 'node:dns'
import net from 'node:net'

const [mode, home, ...queries] = process.argv.slice(2) as [string, string, ...string[]]

const attempts: string[] = []
const refuse = (what: string) => () => {
  attempts.push(what)
  throw new Error(`拦住了：${what}`)
}
if (mode === 'offline') {
  globalThis.fetch = refuse('fetch') as unknown as typeof fetch
  globalThis.WebSocket = refuse('WebSocket') as unknown as typeof WebSocket
  net.Socket.prototype.connect = refuse('net') as never
  dgram.createSocket = refuse('dgram') as never
  dns.lookup = refuse('dns') as never
  dns.promises.lookup = refuse('dns') as never
  Bun.connect = refuse('Bun.connect') as never
}
if (mode === 'broken')
  mock.module('onnxruntime-node', () => {
    throw new Error('打不开推理库')
  })

const { meaningProblem, onMeaningProblem, searchIndex } = await import('../../src/index.ts')
const { runDoctor } = await import('../../src/doctor.ts')
const { doctorOptions } = await import('../doctor-helpers.ts')
const told: string[] = []
onMeaningProblem((p) => told.push(p.reason))

const reader = {
  kind: 'role',
  principal: { id: 'reader', workspaces: ['ws/demo'], reads_external: false, can: [] },
} as const
const results = []
for (const query of queries) results.push(await searchIndex(home, { query }, reader))

let controls = 0
if (mode === 'offline') {
  // 对照：拦截真的起作用。
  const before = attempts.length
  for (const go of [() => fetch('http://127.0.0.1:9'), () => net.connect(9, '127.0.0.1')])
    try {
      await go()
    } catch {
      controls++
    }
  attempts.length = before
}
const report = await runDoctor(home, 'RAINDOWN_HOME', doctorOptions(home, { meaningProblem }))
console.log(
  JSON.stringify({
    results,
    attempts,
    controls,
    told,
    check: report.ok ? report.data.checks.find((c) => c.id === 'search.meaning') : report,
  }),
)
