/**
 * 监测与分诊不开模型的端到端测试（add-observations-and-triage 第 11 节）用的中枢启动器：照
 * `bot-access-e2e-hub.ts`，与 `raindown hub start` 一样按 `RAINDOWN_HOME` 启动中枢（同一个 `runHub`、同样的日志去向），
 * 只多传一个由测试控制的假时钟，并借 `runHub` 现成的测试注入点拿到探测、取证与审查触发器，好"等到清空"再回话。
 * 不是测试文件，也不是产品入口：生产启动不经过它。
 *
 * - 时钟起点取 `RAINDOWN_E2E_CLOCK_START`（毫秒）；之后只在测试发来指令时前进。
 * - `RAINDOWN_E2E_HOLD_EVIDENCE=1` 时，结果单入账后延后执行的第 1 次取证先排着，收到 `release-evidence` 才执行
 *   （摆出"结果单入账后立即停机"）；缺省与生产相同。
 * - 标准输入每行一条指令，串行执行，每条做完在标准输出回一行：
 *   - `advance <毫秒> <标签>`：推进时钟（期间到点的定时器依次执行完），再等清空 → `advanced <标签>`
 *   - `steps <步长毫秒> <步数> <每步采样数> <标签>`：逐步推进；每步等采样库多出这么多行（探测写完）、
 *     在途探测为 0、延后的取证与审查都执行完，才走下一步 → `stepped <标签>`
 *   - `settle <标签>`：只等清空 → `settled <标签>`
 *   - `release-evidence <标签>`：执行排着的第 1 次取证并等清空 → `released <标签>`
 * - 等不到时回 `stuck <标签>`（只有固定说明）。
 * - 就绪后在标准输出写一行 `ready <地址>`；收到 SIGTERM / SIGINT 照常停机后退出。
 * - 中枢日志照生产写法打到标准错误；测试只收在内存里，不打印。
 */
import { createInterface } from 'node:readline'
import { openDatabase, resolveRaindownHome } from '../packages/core/src/index.ts'
import { observationsPath } from '../packages/hub/src/data/observations.ts'
import type { EvidenceService } from '../packages/hub/src/delivery/evidence.ts'
import { runHub } from '../packages/hub/src/index.ts'
import type { ProbeService } from '../packages/hub/src/probe/service.ts'
import { FakeClock } from '../packages/hub/test/server-fixtures.ts'

const start = Number(process.env.RAINDOWN_E2E_CLOCK_START ?? '')
if (!Number.isSafeInteger(start) || start <= 0) throw new Error('缺少 RAINDOWN_E2E_CLOCK_START')
const holdEvidence = process.env.RAINDOWN_E2E_HOLD_EVIDENCE === '1'
const home = resolveRaindownHome(process.env)
const clock = new FakeClock(start)
let probes: ProbeService | undefined
let evidence: EvidenceService | undefined
let reviewIdle: () => Promise<void> = async () => {}
const heldEvidence: (() => void)[] = []

const started = await runHub({
  home,
  logger: { info: console.error, warn: console.error },
  clock,
  probe: {
    ...(holdEvidence ? { defer: (fn: () => void) => void heldEvidence.push(fn) } : {}),
    onReady: (s) => {
      probes = s.probes
      evidence = s.evidence
    },
  },
  review: {
    onReady: (s) => {
      reviewIdle = () => s.trigger.idle()
    },
  },
})
if (!started.ok) {
  console.error(started.error.code)
  process.exit(1)
}
const hub = started.data

/** 采样表写过的最大行号（自增序列，清除后也不回退）。每次现开现关，不占着读事务。 */
async function sampleSeq(): Promise<number> {
  const db = await openDatabase(observationsPath(home))
  try {
    const row = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'samples'").get() as
      | { seq: number }
      | undefined
    return row?.seq ?? 0
  } finally {
    db.close()
  }
}

const breathe = () => new Promise<void>((r) => setTimeout(r, 1))

/** 在途探测为 0、延后的取证与审查都执行完。 */
async function settle() {
  for (;;) {
    await breathe()
    if ((probes?.inflight() ?? 0) > 0) continue
    await evidence?.idle()
    await reviewIdle()
    if ((probes?.inflight() ?? 0) === 0) return
  }
}

/** 等采样库写到至少 `want` 行；超时返回 false。 */
async function rowsReach(want: number, withinMs = 20_000): Promise<boolean> {
  const deadline = performance.now() + withinMs
  while ((await sampleSeq()) < want) {
    if (performance.now() > deadline) return false
    await breathe()
  }
  return true
}

process.stdout.write(`ready ${hub.url}\n`)

const lines = createInterface({ input: process.stdin })
let queue = Promise.resolve()
const reply = (text: string) => process.stdout.write(`${text}\n`)

async function run(line: string) {
  const parts = line.trim().split(/\s+/)
  const [cmd] = parts
  const tag = parts.at(-1) ?? ''
  if (cmd === 'advance' && parts.length === 3) {
    await clock.advance(Number(parts[1]))
    await settle()
    reply(`advanced ${tag}`)
  } else if (cmd === 'steps' && parts.length === 5) {
    const [stepMs, n, perStep] = [Number(parts[1]), Number(parts[2]), Number(parts[3])]
    for (let i = 0; i < n; i++) {
      const before = await sampleSeq()
      await clock.advance(stepMs)
      if (!(await rowsReach(before + perStep))) {
        reply(`stuck ${tag}`)
        return
      }
      await settle()
    }
    reply(`stepped ${tag}`)
  } else if (cmd === 'settle' && parts.length === 2) {
    await settle()
    reply(`settled ${tag}`)
  } else if (cmd === 'release-evidence' && parts.length === 2) {
    for (const fn of heldEvidence.splice(0)) fn()
    await settle()
    reply(`released ${tag}`)
  }
}

lines.on('line', (line) => {
  queue = queue
    .then(() => run(line))
    .catch(() => {
      reply('stuck error')
    })
})

await new Promise<void>((resolve) => {
  const stop = () => {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    lines.close()
    void queue.then(() => hub.stop()).then(resolve)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
})
process.exit(0)
