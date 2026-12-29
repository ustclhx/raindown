import { webWording } from './wording.tsx'

/** 头部字段名 → 表单上的叫法（说明文字里出现字段名时换掉）。 */
export const FIELD_LABEL: Record<string, string> = {
  title: '标题',
  summary: '摘要',
  version: '版本',
  effective_on: '生效日期',
  workspace: '项目',
  deliverables: '适用哪几类活',
  check: '怎么核',
  owner: '负责人',
  type: '种类',
  sources: '出处',
  verified_on: '最近核实的日期',
  aliases: '常见问法',
  superseded_by: '被哪一条取代',
  resource_kind: '资源的种类',
  updates: '多久更新',
  read_with: '怎么读',
  status: '决策的状态',
  expected_outcome: '预期结果',
  decided_on: '决定的日期',
  measure: '成效目标',
  judge_on: '判定日',
  name: '名字',
  description: '描述',
  license: '许可证',
  compatibility: '适用环境',
  'metadata.workspace': '项目',
  metadata: '附加信息',
}

/** 说明里的字段名换成表单上的叫法（长的先换）。 */
export function fieldWords(text: string): string {
  let s = text
  for (const k of Object.keys(FIELD_LABEL).sort((a, b) => b.length - a.length)) {
    s = s.replace(
      new RegExp(`(?<![A-Za-z_.])${k.replace('.', '\\.')}(?![A-Za-z_])`, 'g'),
      FIELD_LABEL[k] as string,
    )
  }
  // 原话里字段名两边的空格是给英文留的，换成中文叫法后去掉（"生效日期 要写成" → "生效日期要写成"）。
  return s.replace(/(?<=[\p{Script=Han}”）])\s+(?=[\p{Script=Han}“（])/gu, '')
}

/** 规范核不了、带不上的说明，命令行也在用，写的是文件里的叫法；网页上换成表单上看到的。 */
const NORM_SAYS: readonly [RegExp, string][] = [
  [
    /^规范 (\S+) 要程序核 (.+)，请在“怎么跑”的 gives 里写上，并加 required: true$/,
    '规范 $1 要由程序核“$2”：请在正文的配置里，把这几项写进 gives，每一项都加上 required: true',
  ],
  [
    /^它由程序核 (.+)，可 (\S+) 没把这几个字段列为必填；.*$/,
    '它由程序核“$1”，可“$2”这类活没要求必填这几项；请改它的“怎么核”，或在“$2”的交付要求里设成必填',
  ],
  [
    /^适用的规范合计超过 \d+ 字节，这一条放不下；.*$/,
    '要带的规范合起来太长，放不下这一条；请缩短它的正文，或只让它适用于一个项目、某几类活',
  ],
  [/^交付约定 (\S+) 写坏了，核不了；.*$/, '“$1”这类活的交付要求写坏了，核不了；请先改好它'],
  [/^没有哪份交付约定或做法叫 (\S+)，核不了$/, '没有“$1”这类活，核不了；请换一类'],
  [
    /^请先在交付约定 (\S+)里加上必填的 (.+)$/,
    '“$1”这类活没要求必填“$2”，核不了；请不勾它，或先把它设成必填',
  ],
  [
    /^请先在做法 (\S+)里加上必填的 (.+)$/,
    '做法 $1 没要求必填“$2”，核不了；请不勾它，或先在那一页把它设成必填',
  ],
  [/^资料库页缺少“(.+?)”：.*$/, '“$1”还没写：正文里要有“## $1”这一行，下面写上内容'],
  [/^.*check 只有三种写法.*$/, '认不出是哪种核法，请重新选“怎么核”'],
]
export function normWords(text: string): string {
  const [from, to] = NORM_SAYS.find(([re]) => re.test(text)) ?? []
  return webWording(from && to ? text.replace(from, to) : fieldWords(text))
}
