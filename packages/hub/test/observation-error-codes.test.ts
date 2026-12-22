import { expect, test } from 'bun:test'
import { OBSERVATION_ERROR_CODES, PROTOCOL_ERRORS } from '@raindown/core'
import { statusOf } from '../src/ledger/routes.ts'
import { friendlyMessage, ROLE_ONLY_CODES } from '../src/ui/error-text.ts'

/**
 * 监测与分诊的 13 个错误码（add-observations-and-triage 1A.9、D17）：HTTP 状态、网页文字逐个覆盖，
 * 没有一个落进回退分支（按类别回退的状态、沿用服务原文的网页说明）。命令行退出码见 core 的同名测试。
 */

test('HTTP 状态：每个码都按 PROTOCOL_ERRORS 给出，不落进按类别回退', () => {
  for (const code of OBSERVATION_ERROR_CODES) {
    const fallback = statusOf(`${code}_unregistered`, PROTOCOL_ERRORS[code].kind)
    const got = statusOf(code, PROTOCOL_ERRORS[code].kind)
    expect(`${code} ${got}`).toBe(`${code} ${PROTOCOL_ERRORS[code].status}`)
    expect(`${code} ${got === fallback}`).toBe(`${code} false`)
  }
})

test('网页文字：网页上可能出现的每个码都有专门的说明；只回给角色的码单独列出，两处不重叠', () => {
  expect([...ROLE_ONLY_CODES]).toEqual(['too_many_suggestions'])
  const missing = OBSERVATION_ERROR_CODES.filter(
    (code) =>
      !(ROLE_ONLY_CODES as readonly string[]).includes(code) &&
      friendlyMessage({ code, message: 'raw', details: { problems: [1] } }) === null,
  )
  expect(missing).toEqual([])
  const both = ROLE_ONLY_CODES.filter((code) => friendlyMessage({ code, message: 'raw' }) !== null)
  expect(both).toEqual([])
  for (const code of ROLE_ONLY_CODES)
    expect(OBSERVATION_ERROR_CODES as readonly string[]).toContain(code)
  // 说明写给不懂技术的人：不出现错误码、英文字段名和命令。
  for (const code of OBSERVATION_ERROR_CODES) {
    const text = friendlyMessage({ code, message: 'raw', details: { problems: [1] } }) ?? ''
    expect(/[a-z]{3,}_[a-z]/.test(text) || text.includes('raindown ')).toBe(false)
  }
})
