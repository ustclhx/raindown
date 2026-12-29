import { parseFrontmatter } from '../frontmatter.ts'

/**
 * 资料库页（add-playbook-pages P10）：`type: resource`、`resource_kind: dataset`。头部两项在 `schema.ts` 核，这里核正文。
 * 常用查询只是给人和 bot 看的文字，Raindown 不执行、不连接、不校验它。
 */

export const DATASET_SECTIONS = ['里面有什么', '字段', '口径', '谁能写', '常用查询'] as const

/** 能直接保存的样例；表单、文档和测试用同一份。 */
export const DATASET_EXAMPLE = {
  id: 'internal/orders-db',
  text: `---
type: resource
resource_kind: dataset
title: 订单库
summary: 演示商店的订单和退款，一行一张订单
workspace: ws/demo
sources:
  - 用户确认（2026-12-29）
verified_on: 2026-12-29
updates: 每天早上 6 点更新前一天的数据
read_with: 用只读账号连 PostgreSQL，库名 demo_orders；密码向管理员要，不写在这里
---
## 里面有什么

\`orders\` 表，一行一张订单，从 2026-01-01 开始。测试订单也在里面，\`is_test\` 是 true。

## 字段

- \`id\`：订单编号
- \`paid_at\`：付款时间，北京时间；没付款是空的
- \`amount\`：实付金额，单位是分
- \`refunded_at\`：退款时间；没退款是空的

## 口径

- 销售额：付了款、不是测试订单的 \`amount\` 合计，退了款的也算在内。
- 退款口径：按退款那天算，不按付款那天算。

## 谁能写

只有商店后台会写。人和 bot 都只读。

## 常用查询

先跑这一条检验口径：2026-12-01 应该是 42 单、318600 分。对不上就先别用，找负责人问清楚。

\`\`\`sql
select count(*), sum(amount) from orders
where paid_at >= '2026-12-01' and paid_at < '2026-12-02' and not is_test;
\`\`\`
`,
} as const

/** 连接串里的密码：`://用户:密码@`（端口后面带 @ 的网址不算），或 `password=…`。 */
const PASSWORD_RE = /:\/\/[^\s:/@]*:(?!\d+\/)[^\s@]+@|\b(?:password|passwd|pwd)=[^\s&;'"]/i

/** 各二级标题下面的内容；代码块里的 # 不是标题。 */
function sectionsOf(body: string): Map<string, string> {
  const out = new Map<string, string>()
  let fence: string | null = null
  let at: string | null = null
  for (const line of body.split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence === null) fence = mark ?? null
    else if (mark?.startsWith(fence) && /^[ `~]*$/.test(line)) fence = null
    const heading = fence === null ? /^ {0,3}(#{1,2})[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(line) : null
    if (heading) at = heading[1] === '##' ? (heading[2] as string) : null
    else if (at !== null) out.set(at, `${out.get(at) ?? ''}${line}\n`)
  }
  return out
}

/** 资料库页正文和连接串的问题，一次列全；不是资料库页的没有。说明不带原文。 */
export function datasetProblems(text: string): { field: string; message: string }[] {
  const doc = parseFrontmatter(text)
  if (!doc.ok) return []
  const { data, body } = doc.data
  if (data.type !== 'resource' || data.resource_kind !== 'dataset') return []
  const sections = sectionsOf(body)
  const missing = DATASET_SECTIONS.filter(
    (name) => (sections.get(name) ?? '').replace(/<!--[\s\S]*?-->/g, '').trim() === '',
  )
  return [
    ...missing.map((name) => ({
      field: 'body',
      message: `资料库页缺少“${name}”：正文里要有二级标题“## ${name}”，下面写上内容`,
    })),
    ...text.split('\n').flatMap((line, i) =>
      PASSWORD_RE.test(line)
        ? [
            {
              field:
                i < text.slice(0, text.length - body.length).split('\n').length - 1
                  ? 'read_with'
                  : 'body',
              message: `第 ${i + 1} 行的连接串里有密码，请去掉，只写用什么账号、密码找谁要`,
            },
          ]
        : [],
    ),
  ]
}
