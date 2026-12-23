import { createServer } from 'node:net'

/**
 * 测试给还没启动的进程留端口：先挑好、隔几秒才真正监听。不能用 `listen(0)`：系统给的是临时号段，
 * 这几秒里会再分给别的连接或同时在跑的测试，进程一启动就因端口被占退出。所以只从 20000–29999 里挑，
 * macOS（49152 起）与 Linux（32768 起）都不会把它自动分出去。
 */
const MIN = 20_000
const SPAN = 10_000

const canListen = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = createServer()
    s.once('error', () => resolve(false))
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
  })

/** 从这个端口起连续 `count` 个都空闲。 */
export async function freePort(count = 1): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const base = MIN + Math.floor(Math.random() * (SPAN - count))
    const free = await Promise.all(Array.from({ length: count }, (_, k) => canListen(base + k)))
    if (free.every(Boolean)) return base
  }
  throw new Error('找不到空闲端口')
}
