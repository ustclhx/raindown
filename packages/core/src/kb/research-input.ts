import { z } from 'zod'
import { WS_REF_RE } from '../schema/common.ts'
import { KB_SOURCES_MAX } from './schema.ts'

/**
 * 写外部调研的输入（add-reviewed-knowledge design D6）：本人命令、角色工具与 `POST /v1/kb/research` 共用这一份。
 * 严格的键集合：标识、路径、`written_by`、`written_at`、`expires_on` 都由 Raindown 填写，请求带了按格式错误拒绝。
 * 这里只核请求的形状；字段内容的上限、完整格式与疑似密钥在写入路径里（`write/research.ts`）检查。
 * 单独成文件，是为了让协议模式引用它时不经过写入路径（那边会间接引用协议，形成循环）。
 */

/** 保质期天数：缺省、最短、最长（D6）。 */
export const RESEARCH_EXPIRES_DEFAULT_DAYS = 90
export const RESEARCH_EXPIRES_MIN_DAYS = 1
export const RESEARCH_EXPIRES_MAX_DAYS = 365

export const researchWriteInput = z
  .strictObject({
    workspace: z
      .string()
      .regex(WS_REF_RE, 'workspace 应形如 ws/<id>')
      .meta({ description: '写进哪个项目（ws/<id>）；要在你能进的项目里' }),
    title: z.string().meta({ description: '标题' }),
    summary: z.string().meta({ description: '一句话摘要' }),
    body: z.string().meta({ description: '正文：查到的内容（外部原文，未核实）' }),
    sources: z
      .array(z.string())
      .min(1)
      .max(KB_SOURCES_MAX)
      .meta({ description: `出处，1–${KB_SOURCES_MAX} 条（网址或说明）；网址不能带登录信息` }),
    expires_in_days: z
      .number()
      .int()
      .min(RESEARCH_EXPIRES_MIN_DAYS)
      .max(RESEARCH_EXPIRES_MAX_DAYS)
      .optional()
      .meta({
        description: `保质期天数，${RESEARCH_EXPIRES_MIN_DAYS}–${RESEARCH_EXPIRES_MAX_DAYS}，缺省 ${RESEARCH_EXPIRES_DEFAULT_DAYS}；过期后检索不再返回它`,
      }),
  })
  .meta({ title: '写一条外部调研' })
export type ResearchWriteInput = z.infer<typeof researchWriteInput>
