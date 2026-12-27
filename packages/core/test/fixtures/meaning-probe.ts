/**
 * 在单独的进程里检索，由 `kb-meaning.test.ts` 运行：`bun meaning-probe.ts <模式> <数据目录> <问法>…`。
 *
 * - `offline`：拦住这个进程的一切对外连接再检索。macOS 上外面另用系统沙箱拦一层，本机代码也连不出去。
 * - `broken`：推理库加载不了。
 * - `corrupt`：模型文件坏了。
 * - `poison:<字>`：加载和自检都正常，文字里有这个字时推理出错（把它的编号改到词表以外）。
 * - `together:<字>`：同 `poison`，几个问法同时搜；`later` 是停用之后又开始算的次数。
 */
import { mock } from 'bun:test'
import dgram from 'node:dgram'
import dns from 'node:dns'
import * as fs from 'node:fs/promises'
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
const together = mode.startsWith('together:')
if (mode === 'corrupt' || mode.startsWith('poison:') || together) {
  const readFile = fs.readFile
  const poison = mode.split(':')[1] as string
  mock.module('node:fs/promises', () => ({
    ...fs,
    readFile: async (path: unknown, ...rest: unknown[]) => {
      const data = await (readFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest)
      if (mode === 'corrupt') return String(path).endsWith('.onnx') ? Buffer.from('坏的') : data
      if (!String(path).endsWith('/tokenizer.json')) return data
      const doc = JSON.parse(data as string)
      doc.model.vocab[poison] = 32000
      return JSON.stringify(doc)
    },
  }))
}

const told: string[] = []
let later = 0
if (together) {
  const { Tokenizer } = await import('@huggingface/tokenizers')
  const encode = Tokenizer.prototype.encode as (...args: unknown[]) => unknown
  Tokenizer.prototype.encode = function (this: unknown, ...args: unknown[]) {
    if (told.length > 0) later++
    return encode.apply(this, args)
  } as typeof Tokenizer.prototype.encode
}

const { meaningProblem, onMeaningProblem, searchIndex } = await import('../../src/index.ts')
const { runDoctor } = await import('../../src/doctor.ts')
const { doctorOptions } = await import('../doctor-helpers.ts')
onMeaningProblem((p) => told.push(p.reason))

const reader = {
  kind: 'role',
  principal: { id: 'reader', workspaces: ['ws/demo'], reads_external: false, can: [] },
} as const
const search = (query: string) => searchIndex(home, { query }, reader)
const results = []
if (together) results.push(...(await Promise.all(queries.map(search))))
else for (const query of queries) results.push(await search(query))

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
    later,
    check: report.ok ? report.data.checks.find((c) => c.id === 'search.meaning') : report,
  }),
)
