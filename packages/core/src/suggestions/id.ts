import { z } from 'zod'

/** 建议编号：`sg-` 加 12 位小写十六进制（add-observations-and-triage D13）。单独成文件，来源标记也要引用它。 */
export const SUGGESTION_ID_RE = /^sg-[0-9a-f]{12}$/

export const suggestionId = z
  .string()
  .regex(SUGGESTION_ID_RE, '建议编号应为 sg- 加 12 位小写十六进制')
  .meta({ description: '建议编号，由中枢在提建议时生成' })
