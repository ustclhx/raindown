/**
 * 网页可见文字的守卫（add-bot-access 第 6 节文案定稿）：页面是给不懂技术的人看的，内部叫法、英文结果码和
 * 没渲染的反引号不能出现在可见文字里。代码块（`<pre>`、`<code>`）里的命令与配置原样保留，不在检查范围内。
 *
 * 用法：`ui-wake.test.ts` 的网页会话对每个取回的页面调用 `webWordingProblems`；
 * 项目列表、项目页、数据源页由 `ui-sources.test.ts` 在真实中枢上逐页检查；
 * 那组测试走遍角色页（各种叫醒方式与试一次叫醒的结果）、试单页、新建任务页、任务页（两种提示）、看板、
 * 全部提醒（没人来领，含角色已删除）。另外 `ui-observations.test.ts` 走建议页、带自动化规则的角色页与新建任务页，
 * `delivery-evidence.test.ts` 走带自动检查的任务页，`post-delivery-review.test.ts` 走审查任务页与原任务页，
 * `ui-knowledge.test.ts` 走知识页各页、审知识修改的五种状态、带规范与技能的任务页、角色页的经验与日报页。
 */

const PROJECT_REF = /\bws\/[a-z0-9]/

/** 通知和试一试只用这一种叫法；页面与源码两道检查共用这两句。 */
export const NOTICE_WORDS = {
  叫醒: '写成“通知”：通知方式、试一次通知、最近的通知',
  试单: '这件事写成“试一试”（再做一轮写“重跑一次”），发给 bot 的那张任务写成“练习任务”',
} as const

/**
 * 应写“建任务”。不算的：打开任务页、开了“建任务”能力、开一张申请、开一次运行（所以“没开成的”后面是任务才算）。
 * 网页在这里查，文档和各处源码由 `scripts/docs-knowledge.test.ts` 用同一份查。
 */
export const OPENED =
  /(?<!打)开(?:了|过|过的|的|了哪些)?任务|开了 ?.{0,24}张任务|开单|开不了单|开(?:分诊|定时|审查)|自动化开的|自动开的|由别的触发开|最多开几张|只开 ?[1一] ?张|开一?张[^申]{0,12}任务|今天已开|已开满|没开成的任务/

/** 写着怎么做的那一页、开出来的那一次；`flow-names.test.ts` 用同一份查源码。 */
export const FLOW_WORDS = /(?<!旧)工作流/
export const FLOW_FIX = '写着怎么做的那一页叫“做法”，开出来的那一次叫“运行”；以前的文件写“旧工作流”'

/** 禁用的写法 → 网页上该怎么写。报错原样给出这句，照着改即可。 */
export const FORBIDDEN_WEB_WORDS: readonly [RegExp, string][] = [
  [PROJECT_REF, '项目写名称：用 ui/project-names.ts 的 ProjectNames（of、list、inText）'],
  [/鉴权/, '写成“密钥”（带密钥／不带密钥）；core 的说明文字经 webWording 换掉'],
  [/密钥引用/, '写成“密钥位置”或“密钥存放的位置”'],
  [/监听/, '写成“启动好”或“只能从这台电脑访问”'],
  [/入队/, '写成“进入待领”'],
  [/试发/, '写成“试一次通知”'],
  // 同一件事一个叫法（add-bot-connect 6）：源码里的字由 `notice-wording.test.ts` 检查。
  [/叫醒/, NOTICE_WORDS.叫醒],
  [/试单/, NOTICE_WORDS.试单],
  [/中枢/, '写成“Raindown”；core 的说明文字用 webWording／WebText 换掉'],
  [/绝对路径/, '写成“以 / 开头的完整路径”'],
  [/取证/, '写成“自动检查”（看板小标写“自动检查没通过”）'],
  [/越线/, '写成“出现异常”（和“恢复正常”成对）'],
  [/执行人/, '写成“角色”“所选角色”或“指给谁”'],
  [/没收(?!到)/, '容易读成“被没收”：写成“没存”“没有收下”'],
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
  // 同一件事一个叫法、不写内部词（redesign-web-ui 3.2 文案审查）。
  [/收件箱/, '写成“全部提醒”'],
  [/\bPR\b ?评论/, '写成“合并请求评论”'],
  [/连字符/, '写成“短横线（-）”'],
  [/令牌文件/, '写成“凭据”；页面上不提存在哪个文件'],
  [/不合法/, '说清哪里不对；笼统的写“提交的内容格式不对，这次没有……，请刷新页面后再试”'],
  [
    /字段 [a-z][\w.]*：|缺少必填字段 [a-z]|\b[a-z]+(?:_[a-z]+)+：/,
    '不露出接口的字段名；自己填的写页面上的叫法，其余请人刷新页面（error-text.ts 的 argumentsText）',
  ],
  [/执行权限/, '写成“重新允许运行”'],
  [/命令行/, '写成“终端”（在电脑的终端里运行……）'],
  [/数据目录/, '写成“Raindown 数据文件夹”'],
  [/配置仓库|config 仓库/, '写成“Raindown 数据文件夹的历史”'],
  [
    /提交或还原|变更记录/,
    '写成“请让改它的人或工具先存好或撤掉这处改动”，历史写“Raindown 数据文件夹的历史”',
  ],
  [/托管隔离/, '网页上没有这个入口，不提；写清挡不住什么、该怎么办'],
  [/代交凭据/, '写成“代你交结果的凭据”'],
  // 只认按钮和对提醒的说法；“这条 400 可以忽略”这类说明照常。
  [/(?:^|\s)忽略(?=\s|$)|已忽略|忽略(?:这条|提醒)/, '提醒写成“收起提醒”“已收起”'],
  [/四列/, '写成“按状态”'],
  [/按这个重新看/, '写成“更新预览”'],
  [/现在核对|没核对成功|没有核对成功|还没核对过/, 'bot 存档写成“现在存档”“存档没成功”“还没存过”'],
  [
    /退回到(?:这|那|哪)一版|确实清空了|退错了/,
    'bot 的文件写成“恢复”（“退回”只用在任务和结果单上）；清空写“确认是我清空的”',
  ],
  // 知识库（add-reviewed-knowledge 8B.5）：内部叫法、状态码与头部字段名不进可见文字。
  [/需要我的/, '写成“全部提醒”（看板“等你”一组页头的链接）'],
  // 工具名（kb_search、kb_propose……）在接入说明里是给 bot 照着核对的，不在这条规则里。
  [/\bkb_diff\b/, '写成“知识修改”'],
  [
    /\b(?:base_changed|approval_pending|history_mismatch|norm_budget_exceeded|research_full|norms_omitted)\b/,
    '状态与错误码只放在 data- 属性里，可见文字用 KB_REVIEW_TEXT 或页面上的中文说法',
  ],
  [
    /\b(?:effective_on|expires_on|enforced_by|resource_kind|verified_on|judge_on)\b/,
    '头部字段名写成中文（生效日期、到期日、怎么核、资源类别……）；表单没专门显示的字段名放在 <code> 里',
  ],
  // 做法页的叫法（add-playbook-pages 第 4 组）。
  [OPENED, '写成“建任务”“建任务时”；标题和按钮写“新建任务”'],
  [/人工确认/, '写成“要你签收”'],
  [/只供查阅/, '写成“供参考的技能”'],
  // 旧文件的说明除外：“里面的旧工作流没有生效”。
  [FLOW_WORDS, FLOW_FIX],
  [/怎么跑/, '写成“建任务的配置”'],
  // 第 8B 节文案审查发现的英文与内部词（报错原话透传时最容易带出来）。
  [/\bproposed\b/, '决策状态写成“提议中”；改 core 的原话，不在网页里按原文替换'],
  [/KiB/, '写成“KB”，或直接说“太长”'],
  [
    /\.gitleaks\.toml/,
    '不提配置文件；疑似密钥时写“请删掉密钥再保存”或“请驳回，让角色删掉密钥后重提”',
  ],
  [/暂存区/, '写成“知识库文件夹里有改动还没提交”'],
  [/合入/, '写成“批准”或“写进知识库”'],
  // 决策成效的结论、原因码与度量的英文键（add-decision-outcomes 第 7 节）。
  [
    /\b(?:met|missed|insufficient|fail_rate|over_threshold|timezone_changed|source_(?:missing|invalid|changed|other_workspace|external)|not_covered|no_samples|not_tallied|no_interval|field_unsupported|samples_unreachable|window_started|too_many|measure_changed|decision_(?:withdrawn|removed)|judge_on|observe_days|min_samples|baseline)\b/,
    '成效的结论与原因只写 core/src/outcomes/words.ts 的中文说法（VERDICT_LABEL、DAY_REASON_WORDS、CUT_REASON_WORDS、unfixableWords），英文值只放在 data- 属性里',
  ],
  // 成效的旧说法（do-7 文字定稿）：说法以 core/src/outcomes/words.ts 为准。
  [/定下口径/, '写成“生效”'],
  [/在测(?!试)/, '写成“观察中”'],
  [/度量/, '写成“成效目标”（在“成效”一节里能省就省）'],
  [/坏的比例/, '写成“实测”（合计里写“实测比例”）'],
  [/算数/, '写成“有效 N 次，其中异常 M 次”（countWords）'],
  [/到此为止/, '中途停止写“这份记录已停止，不会再判”'],
  [/没有有效数据/, '写成“没有可用数据”'],
  [/向上取/, '取整方式不写进句子，只在说明文档里讲'],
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
      // 角色页"能做什么"逐字列出 bot 会看到的工具说明（规格要求与会话逐字相同），那是写给 bot 的，不按网页说法改。
      .replace(/<p\b[^>]* data-tool-description=[^>]*>[\s\S]*?<\/p>/g, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&quot;/g, '"')
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
  )
}

/** 一页里违反规矩的地方：只写规则和该怎么改，不带页面原文。 */
export function webWordingProblems(html: string): { word: string; problem: string }[] {
  const text = visibleText(html)
  const labels = [...html.matchAll(/<[^>]+>/g)]
    .flatMap(([tag]) =>
      [...tag.matchAll(/\s(?:title|label|aria-label|alt|placeholder)="([^"]*)"/gi)].map(
        (m) => m[1],
      ),
    )
    .join(' ')
  const out: { word: string; problem: string }[] = []
  for (const [re, fix] of FORBIDDEN_WEB_WORDS) {
    const m = re.exec(re === PROJECT_REF ? `${text} ${labels}`.replaceAll('&#47;', '/') : text)
    if (!m) continue
    out.push({ word: re.source, problem: `命中规则 ${re.source}，${fix}` })
  }
  return out
}
