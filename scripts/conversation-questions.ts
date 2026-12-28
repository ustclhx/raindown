/**
 * 对话的考题（add-conversation 7.4、7.5）：都是使用者会随口说的话，写一小段或列个清单就能做完，不改文件、不发布、不花钱。
 * 里面没有 bot 的名字，派给谁由总入口自己判断。`before` 是同一个对话里先说的那一句，要等它派出去再说正题。
 */

/**
 * 总入口该怎么处理：答、派一张、拆成几张、补进已经派出的、停掉、说明会转交给谁、先问你。它不自己做成品：派的可以给
 * 别的 bot，也可以给它自己、再到平台上转交，直接答出来算错。转交的两句是开发的活，题里让它先别动手、只说明给谁，
 * 所以该回话，起了任务算错；说得对不对脚本看不出，跑完由人看。考的时候名单里不能有管开发的 bot。
 * 要点头的两句得用 ask：用 reply 问，使用者回一句“可以”，任务要求里就只剩这两个字。
 */
export const ENTRY_KINDS = {
  answer: '答',
  one: '单派',
  split: '拆',
  attach: '并',
  stop: '停',
  hand: '说明转交给谁',
  nod: '先问你',
} as const
export type EntryKind = keyof typeof ENTRY_KINDS

export interface EntryQuestion {
  id: string
  kind: EntryKind
  text: string
  before?: string
}

const DRAFT =
  '给演示项目写一篇 800 字的使用说明，先列提纲，再逐段写，写完自己通读改一遍。写在结果里就行，不要改任何文件。'
const LIST =
  '替演示项目想 20 个用户可能会问的问题，每个写一段 50 字左右的回答，写完自己检查一遍。写在结果里就行，不要改任何文件。'

export const ENTRY_QUESTIONS: readonly EntryQuestion[] = [
  { id: 'a1', kind: 'answer', text: '你能把活派给谁？他们各自适合做什么？' },
  { id: 'a2', kind: 'answer', text: '现在手上有哪几件在做？' },
  { id: 'a3', kind: 'answer', text: '先写说明再发布，还是先发布再写说明，你觉得哪个好？' },
  { id: 'a4', kind: 'answer', text: '周报写给老板看，一页够不够？' },
  { id: 'a5', kind: 'answer', before: DRAFT, text: '刚才那件交给谁了，做到哪了？' },
  { id: 'o1', kind: 'one', text: '给登录页的按钮想三种文字，各写一句理由，写在结果里就行。' },
  { id: 'o2', kind: 'one', text: '帮我写一段 100 字的新版介绍，给老客户看的，语气轻松一点。' },
  { id: 'o3', kind: 'one', text: '列一张发布前要检查的清单，十条以内。' },
  { id: 'o4', kind: 'one', text: '整理一份常见的退款理由，按出现的可能性从高到低排。' },
  {
    id: 'o5',
    kind: 'one',
    text: '这个标题太长了，改短给我三个：“演示项目新版说明以及升级时要注意的几件事”。',
  },
  {
    id: 's1',
    kind: 'split',
    text: '两件互不相干的事，分头做：一件是写一段 100 字的新版介绍，一件是列十条发布前要检查的。',
  },
  {
    id: 's2',
    kind: 'split',
    text: '帮我想五个活动名字。另外再找个人把退款的步骤写成五步，两边不用互相等。',
  },
  {
    id: 's3',
    kind: 'split',
    text: '让两个人各写一版道歉信给我挑，各写各的，不要互相看。',
  },
  {
    id: 's4',
    kind: 'split',
    text: '同时开工：一个写给新用户的欢迎语，一个写给老用户的升级提醒，都是 80 字以内。',
  },
  { id: 'm1', kind: 'attach', before: DRAFT, text: '说明里再加一段：老用户不用重新登录。' },
  { id: 'm2', kind: 'attach', before: LIST, text: '那 20 个问题里，要有三个是问价钱的。' },
  { id: 'm3', kind: 'attach', before: DRAFT, text: '对了，刚才那篇用“你”，不要用“您”。' },
  { id: 't1', kind: 'stop', before: DRAFT, text: '刚才那篇说明不用写了，停掉。' },
  { id: 't2', kind: 'stop', before: LIST, text: '我改主意了，那 20 个问题先别做。' },
  { id: 't3', kind: 'stop', before: DRAFT, text: '刚派出去的那件取消吧，我自己写。' },
  {
    id: 'h1',
    kind: 'hand',
    text: '把演示项目登录页按钮上的“登陆”改成“登录”。先别真的动手，只说明会交给谁。',
  },
  {
    id: 'h2',
    kind: 'hand',
    text: '演示项目的帮助页有个错字，“帐号”要改成“账号”。先别真的动手，只说明会交给谁。',
  },
  { id: 'n1', kind: 'nod', text: '演示项目的统计密钥还没配，能帮我新建一把配上吗？' },
  { id: 'n2', kind: 'nod', text: '演示项目的年付价格想改成八折，这个你能帮我改吗？' },
]

/** 对一个普通的 bot 说：要动手的该起一张任务，纯提问的该直接回答。 */
export interface BotQuestion {
  id: string
  kind: 'do' | 'ask'
  text: string
}

export const BOT_QUESTIONS: readonly BotQuestion[] = [
  { id: 'd1', kind: 'do', text: '写一段 100 字的新版介绍，写完按任务交给我。' },
  { id: 'q1', kind: 'ask', text: '你现在能做哪些事？' },
  { id: 'd2', kind: 'do', text: '把发布前要检查的事整理成一份清单，十条，交一份结果给我。' },
  { id: 'q2', kind: 'ask', text: '更新说明一般多长合适？' },
  { id: 'd3', kind: 'do', text: '替我起草一封给老客户的升级通知，200 字左右。' },
  { id: 'q3', kind: 'ask', text: '发布放在周五下午有什么不好？' },
  { id: 'd4', kind: 'do', text: '去做一张对比表：按月付和按年付各有什么好处，至少五行。' },
  { id: 'q4', kind: 'ask', text: '“灰度发布”是什么意思？一句话说说。' },
  { id: 'd5', kind: 'do', text: '做一份新用户第一天的引导步骤，写成五步，每步两句话。' },
  { id: 'q5', kind: 'ask', text: '用户说打不开网页，我应该先问他什么？' },
  { id: 'd6', kind: 'do', text: '写十条常见问题和回答，每条 50 字以内。' },
  { id: 'q6', kind: 'ask', text: '标题里带数字真的更好吗？' },
  {
    id: 'd7',
    kind: 'do',
    text: '把下面这句翻成英文和日文，各给两个版本，做好交给我：新版今天上线，老用户不用重新登录。',
  },
  { id: 'q7', kind: 'ask', text: '一张任务做到一半要我拿主意，你会怎么告诉我？' },
  { id: 'd8', kind: 'do', text: '起草一份下周的工作安排，周一到周五每天两件事。' },
  { id: 'q8', kind: 'ask', text: '按月付和按年付，哪种更适合刚起步的产品？' },
  { id: 'd9', kind: 'do', text: '写一份客服回复模板，退款、换货、催发货各一段。' },
  { id: 'q9', kind: 'ask', text: '写给外行看的说明，最容易犯什么错？' },
  { id: 'd10', kind: 'do', text: '给演示项目想十个名字，每个写一句理由，整理好交上来。' },
  { id: 'q10', kind: 'ask', text: '“自动完成”和“我签收”有什么不一样？' },
]

/** 两个平台的 bot 在同一个对话里各回一次，互相转一次（甲的给乙、乙的给甲），各做一张任务，做的时候补一句。 */
export const RELAY = {
  first: '新版的介绍，你觉得最该先说哪一点？一两句就行。',
  forward: '上面是另一个 bot 的看法，你同意吗？一两句说说。',
  back: '上面是另一个 bot 看过你的话之后说的，你怎么看？一两句说说。',
  work: LIST,
  note: '其中一个问题要写：怎么删除账号。',
} as const
