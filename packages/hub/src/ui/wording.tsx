import type { FC } from 'react'

/**
 * 网页上的说法（add-bot-access 第 6 节）：core 里命令行与网页共用的说明文字，在网页上换成给不懂技术的人看的叫法。
 * 只换说明文字，代码块与命令本身不动；命令行输出不经过这里。可见文字的规矩由 `test/web-wording.ts`（在 `ui-wake.test.ts` 取回的每个页面上检查）守着。
 */
const REPLACEMENTS: readonly [string | RegExp, string][] = [
  [
    /先在网页的角色页点“试一试”，或运行 `raindown role trial start [^`]+`，/g,
    '先在角色页的“试一试”一节（手动填写时是第 5 步）点“试一试”，',
  ],
  ['看 `--tool generic` 的通用说明', '请把上面“接哪个工具”切换到“其他”'],
  [/`raindown role credential issue [^`]+` 写出的凭据文件/g, '上面签发后保存的凭据文件'],
  ['网络入口只监听本机', '网络入口只能从这台电脑访问'],
  ['这个入口只在本机监听', '这个入口只能从这台电脑访问'],
  ['再用 raindown hub status 确认没有缺失', '存好后刷新本页，确认上面的提醒消失了'],
  // 叫醒的"鉴权引用"在网页上叫"密钥"（表单里选"带密钥"、填存放位置）。
  [
    'authorization 只接受 secret://<路径> 引用，不能直接写密钥；请先用 raindown secrets set 存好，再写引用',
    '只能填 secret:// 开头的存放位置，不能直接填密钥本身；请先在终端用 raindown secrets set 存好',
  ],
  ['需要鉴权请用 authorization 引用', '需要密钥请选“带密钥”'],
  ['或改用 authorization 引用，或让你信任的脚本', '或改用“带密钥”，或让你信任的程序'],
  ['鉴权引用的密钥', '密钥'],
  ['鉴权引用', '密钥'],
  ['中枢在查的时候停了', 'Raindown 检查中途停了'],
  ['中枢取证', '自动检查'],
  ['取证', '自动检查'],
  ['执行人', '所选角色'],
  ['交付约定里有人工确认', '这类活都要你签收'],
  ['“怎么跑”', '“建任务的配置”'],
  ['Raindown 中枢', 'Raindown '],
  ['中枢', ' Raindown '],
]

/** 日报和自动化提醒的文字命令行也在用，网页上统一叫"建任务"（"打开任务"不动）。 */
export const buildTaskWords = (text: string): string =>
  text.replaceAll('不能用来开单', '不能用来建任务').replace(/(?<!打)开任务/g, '建任务')

/** 容量单位只换跟在数字后面的；反引号里的原文整段认出来，原样留下。 */
const UNITS = /`[^`]*`|(\d\s*)([KM])iB\b/g

/** 网页上的说法：中英文之间留空格，中文标点旁不留。 */
export function webWording(text: string): string {
  let s = buildTaskWords(text)
  for (const [from, to] of REPLACEMENTS) {
    s = typeof from === 'string' ? s.replaceAll(from, to) : s.replace(from, to)
  }
  return s
    .replace(UNITS, (whole, n?: string, unit?: string) => (unit ? `${n}${unit}B` : whole))
    .replace(/ {2,}/g, ' ')
    .replace(/ +([，。：；、）”])/g, '$1')
    .replace(/([，。：；、（“]) +/g, '$1')
    .replace(/^ +| +$/g, '')
}

/** 说明文字：先换成网页说法，成对反引号里的内容显示成行内代码（不露出反引号）。 */
export const WebText: FC<{ text: string }> = ({ text }) => {
  const parts = webWording(text).split('`')
  // 反引号不成对时最后一段按普通文字显示。
  const paired = parts.length % 2 === 1
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 && (paired || i < parts.length - 1) ? <code key={i}>{p}</code> : p,
      )}
    </>
  )
}
