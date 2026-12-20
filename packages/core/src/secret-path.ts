import { z } from 'zod'

/**
 * `secret://<路径>` 里路径的写法。单独成一个不依赖其他模块的文件：角色文件模式（`principals/types.ts`）
 * 也要用它，直接引用 `secrets.ts` 会经它的依赖绕回来，形成循环引用。
 */
export const secretPathSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/)
  .refine((p) => !p.split('/').some((k) => ['__proto__', 'prototype', 'constructor'].includes(k)))
