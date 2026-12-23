/**
 * 替使用者起一次登记的命令：叫醒的命令方式（add-bot-access D11）与读平台进度（add-platform-progress D1）共用。
 *
 * - 不经外壳，参数原样交给进程，不追加任何东西；
 * - 环境只给白名单里的变量（本进程的环境里有就照抄）；工作目录是使用者主目录；标准输入为空；
 * - 标准错误读出后丢弃；标准输出只有调用方给了 `onStdout` 才交给它，否则也丢弃；
 * - 子进程在自己的进程组里。`timeoutMs` 没结束就对整组 SIGTERM，再过 `killGraceMs` 整组 SIGKILL，记 `timeout`；
 * - "组长退出"与"输出管道关闭"分开看：组长一退出就核对组里还有没有进程，有就整组 SIGKILL，
 *   不等管道关闭（组外还握着管道的进程不归这里管，管道直接关掉）；
 *   要读输出的，关掉之前先把组里写进管道的读完，最多等 `killGraceMs`。
 */
import { spawn } from 'node:child_process'
import { LOCAL_COMMAND_ENV } from './limits.ts'

/** 结果码：`ok`、`exit_<码>`、`signal_<名>`、`timeout`、`spawn_failed`。 */
export type LocalCommandResult =
  | 'ok'
  | 'timeout'
  | 'spawn_failed'
  | `exit_${number}`
  | `signal_${string}`

export interface LocalCommandRequest {
  command: readonly string[]
  /** 使用者主目录（工作目录）。 */
  home: string
  /** 本进程的环境，只从中取白名单变量。 */
  env: Readonly<Record<string, string | undefined>>
  timeoutMs: number
  killGraceMs: number
  /** 逐块收标准输出；要限量时由调用方数着，超了就 `stop()`。 */
  onStdout?: (chunk: Buffer) => void
  /**
   * 启动超时计时，返回取消函数。默认 `setTimeout`；测试注入它来决定超时何时触发
   * （例如等进程都就绪之后），不靠真实时长。
   */
  startTimeout?: (fire: () => void, ms: number) => () => void
}

const defaultStartTimeout = (fire: () => void, ms: number) => {
  const t = setTimeout(fire, ms)
  return () => clearTimeout(t)
}

/** 一次在途的命令：`done` 给出结果；`stop()` 整组 SIGTERM，`killGraceMs` 后整组 SIGKILL，回收后完成。 */
export interface LocalCommandRun {
  /** 已因超时结束或已拿到组长退出结果时，停机只等回收。 */
  readonly canCancel?: boolean
  done: Promise<LocalCommandResult>
  stop(): Promise<void>
}

/** 白名单环境。 */
export function localCommandEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of LOCAL_COMMAND_ENV) {
    const value = env[name]
    if (value !== undefined) out[name] = value
  }
  return out
}

/** 向整组发信号；组已不存在时返回 false。 */
function signalGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, signal)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    // EPERM：组里还有进程但无权发信号（不应出现，组里都是使用者自己的进程），按仍在算。
    return true
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** 等组里的进程都结束，最多 `withinMs`；返回组是否已经空了。 */
async function waitGroupGone(pgid: number, withinMs: number): Promise<boolean> {
  // 单调时钟：系统校时回拨不会拉长宽限期。
  const deadline = performance.now() + withinMs
  while (signalGroup(pgid, 0)) {
    if (performance.now() >= deadline) return false
    await sleep(10)
  }
  return true
}

/** 整组 SIGKILL，并在 `withinMs` 内核实组里已经没有进程。 */
async function killGroupAndVerify(pgid: number, withinMs: number): Promise<void> {
  if (!signalGroup(pgid, 'SIGKILL')) return
  await waitGroupGone(pgid, withinMs)
}

/** 整组 SIGTERM，`graceMs` 内没结束就整组 SIGKILL 并核实。 */
async function termThenKill(pgid: number, graceMs: number): Promise<void> {
  if (!signalGroup(pgid, 'SIGTERM')) return
  if (await waitGroupGone(pgid, graceMs)) return
  await killGroupAndVerify(pgid, graceMs)
}

export function runLocalCommand(req: LocalCommandRequest): LocalCommandRun {
  const [program, ...args] = req.command
  let child: ReturnType<typeof spawn>
  try {
    if (program === undefined) throw new Error('empty')
    child = spawn(program, args, {
      shell: false,
      cwd: req.home,
      env: localCommandEnv(req.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
  } catch {
    return { canCancel: false, done: Promise.resolve('spawn_failed'), stop: async () => {} }
  }
  const pgid = child.pid
  // 没人要的读出后丢弃。
  child.stdout?.on('data', req.onStdout ?? (() => {}))
  child.stderr?.on('data', () => {})
  child.stdout?.on('error', () => {})
  child.stderr?.on('error', () => {})

  const drained = new Promise<void>((resolve) => {
    child.stdout?.on('end', resolve)
    child.stdout?.on('close', resolve)
  })

  let timedOut = false
  let exited = false
  let cancelTimeout: () => void = () => {}
  /** 整组 TERM 之后的回收（超时或中枢停止时开始）；没开始时为 null。 */
  let terminating: Promise<void> | null = null
  const terminate = (): Promise<void> => {
    if (pgid === undefined) return Promise.resolve()
    terminating ??= termThenKill(pgid, req.killGraceMs)
    return terminating
  }

  const done = new Promise<LocalCommandResult>((resolve) => {
    if (pgid === undefined) {
      child.on('error', () => resolve('spawn_failed'))
      return
    }
    child.on('error', () => {})
    cancelTimeout = (req.startTimeout ?? defaultStartTimeout)(() => {
      if (exited) return
      timedOut = true
      void terminate()
    }, req.timeoutMs)
    child.on('exit', (code, signal) => {
      exited = true
      cancelTimeout()
      // 组长退出：不等输出管道关闭。已经整组 TERM 的，等它的宽限与 KILL 走完；
      // 否则立即核对组里剩下的进程，有就整组 KILL。之后关掉管道。
      const reap = terminating ?? killGroupAndVerify(pgid, req.killGraceMs)
      void reap.then(async () => {
        if (req.onStdout) await Promise.race([drained, sleep(req.killGraceMs)])
        child.stdout?.destroy()
        child.stderr?.destroy()
        if (timedOut) resolve('timeout')
        else if (signal !== null) resolve(`signal_${signal}`)
        else if (code === 0) resolve('ok')
        else resolve(`exit_${code ?? 0}`)
      })
    })
  })

  return {
    get canCancel() {
      return pgid !== undefined && !exited && !timedOut
    },
    done,
    async stop() {
      cancelTimeout()
      if (!exited) void terminate()
      await done
    },
  }
}
