/** 对任意 JSON 形态的值中所有字符串做替换（对象的键不变）。 */
export function redactDeep<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === 'string') return redact(value) as T
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact)) as T
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    const out: Record<string, unknown> = {}
    // 用 defineProperty 保留 `__proto__` 这类自有键：普通赋值会改原型、把键丢掉，
    // 下游的严格校验就看不到它了。
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, k, {
        value: redactDeep(v, redact),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return out as T
  }
  return value
}
