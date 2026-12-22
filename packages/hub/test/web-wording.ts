/**
 * 网页可见文字的守卫（add-bot-access 第 6 节文案定稿）：页面是给不懂技术的人看的，内部叫法、英文结果码和
 * 没渲染的反引号不能出现在可见文字里。代码块（`<pre>`、`<code>`）里的命令与配置原样保留，不在检查范围内。
 *
 * 用法：`ui-wake.test.ts` 的网页会话对每个取回的页面调用 `webWordingProblems`；
 * 项目列表、项目页、数据源页由 `ui-sources.test.ts` 在真实中枢上逐页检查；
 * 那组测试走遍角色页（各种叫醒方式与试一次叫醒的结果）、试单页、新建任务页、任务页（两种提示）、看板、
 * 需要我的（没人来领，含角色已删除）。另外 `ui-observations.test.ts` 走建议页、带自动化规则的角色页与新建任务页，
 * `delivery-evidence.test.ts` 走带自动检查的任务页，`post-delivery-review.test.ts` 走审查任务页与原任务页。
 */

/** 禁用的写法 → 网页上该怎么写。报错原样给出这句，照着改即可。 */
export const FORBIDDEN_WEB_WORDS: readonly [RegExp, string][] = [
  [/鉴权/, '写成“密钥”（带密钥／不带密钥）；core 的说明文字经 webWording 换掉'],
  [/密钥引用/, '写成“密钥位置”或“密钥存放的位置”'],
  [/监听/, '写成“启动好”或“只能从这台电脑访问”'],
  [/入队/, '写成“进入待领”'],
  [/试发/, '写成“试一次叫醒”'],
  [/中枢/, '写成“Raindown”；core 的说明文字用 webWording／WebText 换掉'],
  [/绝对路径/, '写成“以 / 开头的完整路径”'],
  [/取证/, '写成“自动检查”（看板小标写“自动检查没通过”）'],
  [/越线/, '写成“出现异常”（和“恢复正常”成对）'],
  [/执行人/, '写成“角色”“所选角色”或“指给谁”'],
  [/退出码 ?0/, '写成“正常结束”'],
  [/非 ?ASCII/, '写成“英文字母、数字、常见符号以外的字符（比如中文）”'],
  [/`[^`\n]+`/, '成对反引号要显示成行内代码：用 WebText 渲染说明文字'],
  // 监测与分诊的内部叫法（add-observations-and-triage 9A.3）：页面上写成中文说法。
  [/\borigin\b/i, '写成“来源”（内部／外部）'],
  [/\bsubject\b/i, '写成“对象”'],
  [/\bprovenance\b/i, '写成“含外部内容”'],
  [/\breadonly\b/i, '写成“只读”'],
  [/\bautomation\b/i, '写成“自动化”'],
  [/\bfingerprint\b/i, '不显示；内容变了时写“这条建议涉及的内容变了，请重新看一遍再批”'],
  [
    /\b(?:http_\d|secret_missing|redirect_refused|spawn_failed|unreachable|timeout|exit_\d|signal_|skipped)/,
    '英文结果码只放在 data-result 属性里，可见文字用 wakeResultPhrase 写成短语',
  ],
]

/** 页面的可见文字：去掉脚本、样式、代码块与全部标签和属性，解开常用实体。 */
export function visibleText(html: string): string {
  return (
    html
      .replace(/<(script|style|pre|code|textarea)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      // 角色页"② 预览"逐字列出 bot 会看到的工具说明（规格要求与会话逐字相同），那是写给 bot 的，不按网页说法改。
      .replace(/<ul class="preview-tools">[\s\S]*?<\/ul>/g, (list) =>
        list.replace(/<p class="tool-description">[\s\S]*?<\/p>/g, ' '),
      )
      .replace(/<[^>]*>/g, ' ')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
  )
}

/** 一页里违反规矩的地方：只写规则和该怎么改，不带页面原文。 */
export function webWordingProblems(html: string): { word: string; problem: string }[] {
  const text = visibleText(html)
  const out: { word: string; problem: string }[] = []
  for (const [re, fix] of FORBIDDEN_WEB_WORDS) {
    const m = re.exec(text)
    if (!m) continue
    out.push({ word: re.source, problem: `命中规则 ${re.source}，${fix}` })
  }
  return out
}
