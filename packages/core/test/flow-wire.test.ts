import { describe, expect, test } from 'bun:test'
import {
  deliverableVersion,
  deliveryReportRequest,
  FLOW_DOC_PAGE_MAX_BYTES,
  flowDocPage,
  pinnedSpec,
  roleEventViews,
  roleReportInput,
  roleShowTaskQuery,
  roleTaskShowData,
  showTaskQuery,
  taskBriefSchema,
  withDeliverableDefaults,
} from '../src/index.ts'

/** 工作流用到的收发格式（add-flows 1.4、D14）：上报的 `model`、按页读结果单、说明和约定里的长文。 */

const claim_id = `c-${'0'.repeat(16)}`
const doc = `s-${'0'.repeat(16)}`
const ready = {
  claim_id,
  idempotency_key: 'k-1',
  status: 'ready',
  summary: '写好了',
  fields: { plan: 'x' },
}
const failed = {
  claim_id,
  idempotency_key: 'k-1',
  status: 'failed',
  summary: '没做成',
  reason: '做不成',
}
const errors = (schema: { safeParse(x: unknown): unknown }, value: unknown) => {
  const r = schema.safeParse(value) as {
    success: boolean
    error?: { issues: { path: PropertyKey[]; message: string }[] }
  }
  return r.success ? [] : (r.error?.issues ?? []).map((i) => i.path.join('.') || i.message)
}

describe('上报', () => {
  test('只有交结果能带模型', () => {
    expect(errors(deliveryReportRequest, ready)).toEqual([])
    expect(deliveryReportRequest.parse({ ...ready, model: 'model-a' })).toMatchObject({
      status: 'ready',
      model: 'model-a',
    })
    expect(errors(deliveryReportRequest, failed)).toEqual([])
    expect(errors(deliveryReportRequest, { ...failed, model: 'model-a' })).toEqual(['model'])
    for (const model of ['', ' ', '字'.repeat(61), 1])
      expect(errors(deliveryReportRequest, { ...ready, model })).toEqual(['model'])
  })

  test('不带模型的，读出来没有多出这一项；工具里能写', () => {
    for (const body of [ready, failed])
      expect(deliveryReportRequest.parse(body)).not.toHaveProperty('model')
    expect(Object.keys(roleReportInput.shape)).toContain('model')
  })
})

describe('读长文', () => {
  test('要一起带领取编号，不能和别的读法混着用', () => {
    expect(errors(roleShowTaskQuery, { claim_id, doc })).toEqual([])
    expect(errors(roleShowTaskQuery, { claim_id, doc, part: '2' })).toEqual([])
    expect(errors(roleShowTaskQuery, { doc })).toEqual(['claim_id'])
    expect(errors(roleShowTaskQuery, { claim_id })).toEqual(['claim_id'])
    expect(errors(roleShowTaskQuery, { claim_id, doc, section: 'history' })).toContain('section')
    expect(errors(roleShowTaskQuery, { claim_id, doc, until_seq: '9' })).toContain('until_seq')
    expect(errors(roleShowTaskQuery, { claim_id, doc: 'x' })).toContain('doc')
    expect(errors(roleShowTaskQuery, {})).toEqual([])
    // 使用者读详情的一份不认识这两项：全文在任务页和运行页看。
    expect(errors(showTaskQuery, { claim_id, doc })).not.toEqual([])
  })

  test('一页的样子；最后一页没有下一页', () => {
    expect(errors(flowDocPage, { doc, part: 1, text: '正文', next: 2 })).toEqual([])
    expect(errors(flowDocPage, { doc, part: 2, text: '正文', next: null })).toEqual([])
    expect(errors(roleTaskShowData, { doc, part: 2, text: '正文', next: null })).toEqual([])
    expect(errors(flowDocPage, { doc, part: 2, text: '正文' })).toEqual(['next'])
  })

  test('一页按字节核：正好 6000 收，多一个字节不收', () => {
    const page = (text: string) => ({ doc, part: 1, text, next: null })
    expect(FLOW_DOC_PAGE_MAX_BYTES).toBe(6000)
    expect(errors(flowDocPage, page('字'.repeat(2000)))).toEqual([])
    expect(errors(flowDocPage, page(`${'字'.repeat(2000)}a`))).toEqual(['text'])
  })
})

test('领取和说明里的约定可以有长文字段，不认识的类型不收', () => {
  const at = (schema: { safeParse(x: unknown): unknown }, type: string) =>
    errors(schema, {
      id: 't-1',
      deliverable: { fields: [{ name: 'plan', label: '方案', type, required: true }] },
    }).filter((p) => p.startsWith('deliverable.fields.'))
  // 只看字段类型这一处；整份说明的样例由账本那一块带着真数据测。
  for (const schema of [taskBriefSchema, roleTaskShowData.options[0]]) {
    expect(at(schema, 'doc')).toEqual([])
    expect(at(schema, 'script')).toEqual(['deliverable.fields.0.type'])
  }
})

test('角色读历史：长文只有多少字，全文不进去；建单那条的约定里有长文也转得出', () => {
  const spec = withDeliverableDefaults(
    pinnedSpec.parse({
      title: '方案',
      fields: [{ name: 'plan', label: '方案', type: 'doc' }],
      checks: [{ checker: 'human_confirm', params: {} }],
      observation: null,
    }) as never,
  )
  const plan = `${'很长的正文'.repeat(2000)}结尾`
  const events = [
    {
      seq: 1,
      ts: '2026-12-28T00:00:00.000Z',
      type: 'task.created',
      actor: 'user',
      payload: {
        contract: {
          kind: 'delivery',
          goal: '写方案',
          workspace: 'ws/demo-app',
          owner: 'user',
          deliverable: 'demo',
        },
        deliverable: { name: 'demo', version: deliverableVersion(spec), spec },
      },
    },
    {
      seq: 2,
      ts: '2026-12-28T00:00:00.000Z',
      type: 'task.submitted',
      actor: 'role:aa',
      payload: {
        submission_id: doc,
        claim_id,
        submit_key: 'k-1',
        credential: { kind: 'role', id: 'tok_000000000001', role_id: 'aa', delegate: false },
        on_behalf_of: null,
        digest: 'a'.repeat(64),
        model: { registered: 'model-a' },
        summary: '写好了',
        fields: [{ name: 'plan', type: 'doc', doc: plan }],
        checks: [],
        acceptance: 'user',
        first_time: true,
      },
    },
  ]
  const views = JSON.stringify(roleEventViews(events as never))
  expect(views).toContain('长文 10002 字')
  expect(views).not.toContain('很长的正文')
  // 登记和自报的模型只给使用者看。
  expect(views).not.toContain('model-a')
})
