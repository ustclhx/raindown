import { homedir } from 'node:os'
import { LOCAL_COMMAND_KILL_GRACE_MS } from './limits.ts'
import { runLocalCommand } from './run.ts'

/**
 * 运行登记的只读命令并把输出当 JSON 解析：读平台进度与读平台上的清单共用。
 * 命令的输出只在这里解析，错误输出直接丢弃；没读成只给原因，不带输出。
 */

export interface JsonCommandLimits {
  /** 单条命令多久没结束就清掉整个进程组。 */
  commandMs: number
  /** 整轮。 */
  totalMs: number
  /** 整轮输出合计的字节数。 */
  bytes: number
}

export const JSON_COMMAND_LIMITS: JsonCommandLimits = {
  commandMs: 30_000,
  totalMs: 60_000,
  bytes: 4 * 1024 * 1024,
}

/** 一条命令没读成的原因。 */
export type JsonCommandFailure =
  /** 程序起不来：不存在或没有执行权限。 */
  | 'command_not_started'
  /** 程序自己报错退出。 */
  | 'command_failed'
  /** 单条命令或整轮超时。 */
  | 'timeout'
  /** 输出合计超过上限。 */
  | 'output_too_large'
  /** 输出不是 JSON。 */
  | 'output_invalid'
  /** 调用方要求停下（中枢正在停止、登记改了）。 */
  | 'stopped'

export interface JsonCommandOptions {
  /** 中止时结束在途命令的整个进程组，回收后返回 `stopped`。 */
  signal?: AbortSignal
  /** 命令的工作目录，缺省是使用者主目录。 */
  home?: string
  /** 只从中取允许传给命令的那几个变量，缺省是本进程的环境。 */
  env?: Readonly<Record<string, string | undefined>>
  /** 缺省是 `JSON_COMMAND_LIMITS`；测试用小的。 */
  limits?: Partial<JsonCommandLimits>
}

export type JsonCommandResult =
  | { ok: true; output: unknown }
  | { ok: false; reason: JsonCommandFailure }

export type RunJsonCommand = (argv: readonly string[]) => Promise<JsonCommandResult>

/**
 * 开始一轮：返回的函数一次运行一条命令，这一轮的命令共用整轮的时限与输出上限。
 * 用完了之后的命令也读不成；要重新计数就再开一轮。`onBytes` 收到每一块输出的字节数，给另有总账的调用方扣。
 */
export function jsonCommandRound(
  o: JsonCommandOptions = {},
  onBytes?: (bytes: number) => void,
): RunJsonCommand {
  const limits = { ...JSON_COMMAND_LIMITS, ...o.limits }
  const deadline = performance.now() + limits.totalMs
  let bytes = 0
  return async (argv) => {
    const stop = (reason: JsonCommandFailure) => ({ ok: false, reason }) as const
    if (o.signal?.aborted) return stop('stopped')
    const left = Math.min(limits.commandMs, deadline - performance.now())
    if (left <= 0) return stop('timeout')
    const chunks: Buffer[] = []
    const child = runLocalCommand({
      command: argv,
      home: o.home ?? homedir(),
      env: o.env ?? process.env,
      timeoutMs: left,
      killGraceMs: LOCAL_COMMAND_KILL_GRACE_MS,
      onStdout(chunk) {
        bytes += chunk.length
        onBytes?.(chunk.length)
        if (bytes <= limits.bytes) chunks.push(chunk)
        else void child.stop()
      },
    })
    const abort = () => void child.stop()
    o.signal?.addEventListener('abort', abort, { once: true })
    const result = await child.done
    o.signal?.removeEventListener('abort', abort)
    if (o.signal?.aborted) return stop('stopped')
    if (bytes > limits.bytes) return stop('output_too_large')
    if (result === 'timeout') return stop('timeout')
    if (result === 'spawn_failed') return stop('command_not_started')
    if (result !== 'ok') return stop('command_failed')
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
      return { ok: true, output: JSON.parse(text) }
    } catch {
      return stop('output_invalid')
    }
  }
}
