import { fail, ok, type Result } from '@raindown/core'
import type { Context } from 'hono'

/** 有界读取失败的原因（add-bot-access D4）：超过上限，或不是合法的 UTF-8 JSON。 */
export type LimitedReadFailure = 'too_large' | 'invalid_json'

/** 有界读取的结果：成功带解析后的值与读到的字节数；失败带原因与已经读到的字节数。 */
export type LimitedRead =
  | { ok: true; value: unknown; bytes: number }
  | { ok: false; reason: LimitedReadFailure; bytes: number }

/**
 * 读取有大小上限的 JSON 请求体，保留失败原因：先看 Content-Length（格式不合法算坏请求，超限直接按
 * `too_large` 拒绝、一个字节也不读），再边读边按实际字节计数，超限即取消读取；不依赖 Content-Length 的真实性，
 * 在 JSON 解析前限制内存。UTF-8 解码失败与坏 JSON 都是 `invalid_json`。`bytes` 是实际从请求体读到的字节数。
 */
export async function readLimitedBody(c: Context, max: number): Promise<LimitedRead> {
  const length = c.req.header('content-length')
  if (length !== undefined && !/^\d+$/.test(length)) {
    return { ok: false, reason: 'invalid_json', bytes: 0 }
  }
  if (length !== undefined && Number(length) > max) {
    return { ok: false, reason: 'too_large', bytes: 0 }
  }
  const reader = c.req.raw.body?.getReader()
  if (!reader) return { ok: false, reason: 'invalid_json', bytes: 0 }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) {
        await reader.cancel()
        return { ok: false, reason: 'too_large', bytes: size }
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    return { ok: true, value, bytes: size }
  } catch {
    return { ok: false, reason: 'invalid_json', bytes: size }
  } finally {
    reader.releaseLock()
  }
}

/**
 * 旧调用方用的有界读取：失败原因一律映射成 `invalid_arguments`（文案由调用方给出），行为与原来相同。
 */
export async function readLimitedJson(
  c: Context,
  max: number,
  message: string,
): Promise<Result<unknown>> {
  const read = await readLimitedBody(c, max)
  return read.ok ? ok(read.value) : fail('usage', 'invalid_arguments', message)
}
