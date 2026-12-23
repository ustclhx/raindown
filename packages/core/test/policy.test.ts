import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { stringify } from 'yaml'
import {
  COMMAND_ACTION_MAPPINGS,
  classifyAction,
  decide,
  GUARDED_ACTIONS,
  type IndexedPolicyRule,
  loadPoliciesConfig,
  type PolicyLevel,
  type PolicyRequest,
  type PolicyRule,
  policiesConfigSchema,
  policyLevelSchema,
  policyVersion,
  RAINDOWN_TOOL_ACTIONS,
} from '../src/policy/index.ts'
import type { Result } from '../src/result.ts'
import { jsonSchemas } from '../src/schema/index.ts'
import { tempHome, writeText } from './helpers.ts'

const data = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(result.error.message)
  return result.data
}
const indexed = (...rules: PolicyRule[]): IndexedPolicyRule[] =>
  rules.map((rule, rule_index) => ({ rule_index, rule }))
const rule = (scope = '*', action = 'git.push', level: PolicyLevel = 'auto'): PolicyRule => ({
  scope,
  action,
  level,
})
const request: PolicyRequest = {
  scope: { workspace: 'ws/xuanxue-saas', role: 'dev' },
  actions: ['git.push'],
}

describe('策略配置', () => {
  const homes: string[] = []
  const home = () => {
    const value = tempHome('raindown-policy-')
    homes.push(value)
    return value
  }
  afterEach(() => {
    for (const value of homes.splice(0)) rmSync(dirname(value), { recursive: true, force: true })
  })

  test('一条规则写错：level 不认识的按要本人批，其他写错的跳过，保留原始索引并报告序号、字段', async () => {
    const root = home()
    const valid = rule('ws/xuanxue-saas', 'git.push', 'draft-approve')
    writeText(
      join(root, 'config/policies.yaml'),
      stringify([
        rule(),
        { ...rule(), level: 'always' },
        { ...rule(), when: { paths: 'src/**' } },
        valid,
      ]),
    )
    const loaded = data(await loadPoliciesConfig(root))
    expect(loaded.rules).toEqual([
      { rule_index: 0, rule: rule() },
      { rule_index: 1, rule: rule('*', 'git.push', 'draft-approve') },
      { rule_index: 3, rule: valid },
    ])
    expect(loaded.errors).toEqual([
      {
        file: 'config/policies.yaml',
        rule_index: 1,
        field: 'level',
        code: 'invalid_field',
        message: `第 2 条规则（范围 *，动作 git.push）处理方式（level）写的是 "always"，系统不认识。可用的值：${policyLevelSchema.options.join('、')}。改正之前，这条规则按要你本人批准（draft-approve）处理，不会自动放行`,
      },
      expect.objectContaining({ rule_index: 2, field: 'when.paths', code: 'invalid_field' }),
    ])
    expect(decide(loaded.rules, request)).toMatchObject({
      level: 'draft-approve',
      matched_rules: [{ rule_index: 3, rule: valid }],
    })
  })

  test('前有注释和跳过的规则时保留原序号，循环引用的档位也要本人批', async () => {
    const root = home()
    writeText(
      join(root, 'config/policies.yaml'),
      '# 注释\n- scope: "*"\n  action: git.push\n  level: auto\n- scope: ws/*\n  action: git.push\n  level: auto\n# 注释\n- scope: ws/xuanxue-saas\n  action: git.push\n  level: &a [*a]\n',
    )
    const loaded = data(await loadPoliciesConfig(root))
    expect(loaded.errors.map((e) => e.rule_index)).toEqual([1, 2])
    expect(loaded.errors[1]?.message).toContain('第 3 条规则')
    expect(loaded.errors[1]?.message).toContain('列表')
    expect(decide(loaded.rules, request).level).toBe('draft-approve')
  })

  test('档位报错不回显疑似密钥或长内容，换行按单行显示', async () => {
    const root = home()
    const secret = 'gh' + 'p_' + 'a'.repeat(36)
    writeText(
      join(root, 'config/policies.yaml'),
      stringify(
        [secret, 'x'.repeat(10000), 'a\nb', { value: secret }].map((level) => ({
          ...rule(),
          level,
        })),
      ),
    )
    const { errors } = data(await loadPoliciesConfig(root))
    expect(errors).toHaveLength(4)
    expect(errors.every((e) => !e.message.includes(secret) && e.message.length < 300)).toBe(true)
    expect(errors[2]?.message).toContain('"a\\nb"')
  })

  test.each([
    ['不认识', { level: 'always' }, 'invalid_field'],
    ['大小写不对', { level: 'AUTO' }, 'invalid_field'],
    ['留空', { level: null }, 'invalid_field'],
    ['数字', { level: 3 }, 'invalid_field'],
    ['列表', { level: ['auto'] }, 'invalid_field'],
    ['没写', {}, 'missing_field'],
  ])('level %s：不落到更宽的自动放行上，版本哈希随之变化', async (_name, level, code) => {
    const root = home()
    const path = join(root, 'config/policies.yaml')
    writeText(path, stringify([rule()]))
    const before = data(await loadPoliciesConfig(root))
    expect(decide(before.rules, request).level).toBe('auto')
    writeText(path, stringify([rule(), { scope: 'ws/xuanxue-saas', action: 'git.push', ...level }]))
    const after = data(await loadPoliciesConfig(root))
    expect(after.errors).toMatchObject([{ rule_index: 1, field: 'level', code }])
    expect(decide(after.rules, request)).toMatchObject({
      level: 'draft-approve',
      matched_rules: [{ rule_index: 1 }],
    })
    expect(after.version).not.toBe(before.version)
  })

  test.each([
    ['scope', { scope: 'ws/*' }],
    ['action', { action: 'git push' }],
    ['when.path', { when: { path: ['src/**'] } }],
    ['when.push_to', { action: 'pr.create', when: { push_to: 'task_branch' } }],
  ])('%s 写错的规则跳过并说明不起作用，level 是否合法都一样', async (field, wrong) => {
    const root = home()
    for (const level of ['auto', 'always']) {
      writeText(
        join(root, 'config/policies.yaml'),
        stringify([{ ...rule('ws/xuanxue-saas'), ...wrong, level }]),
      )
      const loaded = data(await loadPoliciesConfig(root))
      expect(loaded.rules).toEqual([])
      expect(loaded.version).toBe(policyVersion([]))
      expect(loaded.errors.map((e) => e.field)).toContain(field)
      for (const e of loaded.errors)
        expect(e.message).toEndWith(
          '改正之前，这条规则不起作用，原本要你批准的操作可能按别的规则自动放行',
        )
    }
  })

  test('不存在或空文件返回空配置；读取、YAML、顶层类型错误返回稳定错误码', async () => {
    const root = home()
    const path = join(root, 'config/policies.yaml')
    expect(data(await loadPoliciesConfig(root))).toEqual({
      version: policyVersion([]),
      rules: [],
      errors: [],
      warnings: [],
    })
    writeText(path, '')
    expect(data(await loadPoliciesConfig(root))).toEqual({
      version: policyVersion([]),
      rules: [],
      errors: [],
      warnings: [],
    })
    for (const text of ['[\n', 'rules: []\n']) {
      writeText(path, text)
      expect(await loadPoliciesConfig(root)).toMatchObject({
        ok: false,
        error: { code: 'invalid_config' },
      })
    }
    rmSync(path)
    mkdirSync(path)
    expect(await loadPoliciesConfig(root)).toMatchObject({
      ok: false,
      error: { code: 'read_failed' },
    })
  })

  test('旧 MCP 与管理动作规范化后保留限制，并仅报告迁移警告', async () => {
    const root = home()
    writeText(
      join(root, 'config/policies.yaml'),
      stringify([
        rule('dev', 'tool:mcp__flow__task_create', 'notify'),
        rule('dev', 'flow.*', 'notify'),
        rule('dev', 'task.create', 'auto'),
      ]),
    )
    const loaded = data(await loadPoliciesConfig(root))
    expect(loaded.errors).toEqual([])
    expect(loaded.warnings).toMatchObject([
      { rule_index: 0, field: 'action', code: 'legacy_policy_action' },
      { rule_index: 1, field: 'action', code: 'legacy_policy_action' },
    ])
    expect(loaded.rules.map(({ rule }) => rule.action)).toEqual([
      'tool:mcp__raindown__task_create',
      'raindown.*',
      'task.create',
    ])
    // 配置保留改名前的原文；托管建任务工具改名为 task_create_managed 后，旧名限制照常生效（D0）。
    for (const tool of ['mcp__flow__task_create_managed', 'mcp__raindown__task_create_managed']) {
      expect(decide(loaded.rules, { ...request, actions: classifyAction({ tool }) }).level).toBe(
        'notify',
      )
    }
    for (const command of ['flow hub token issue node:x', 'raindown hub token issue node:x']) {
      expect(
        decide(loaded.rules, {
          ...request,
          command,
          actions: classifyAction({ tool: 'Bash', command }),
        }).level,
      ).toBe('notify')
    }
  })

  test.each([
    ['tool:mcp__flow__*', 'notify', true],
    ['tool:mcp__raindown__*', 'auto', undefined],
  ] as const)('具体动作仅保留旧工具名规则的兼容限制：%s', async (action, level, legacy) => {
    const root = home()
    writeText(
      join(root, 'config/policies.yaml'),
      stringify([rule('*', action, 'notify'), rule('supervisor', 'task.create', 'auto')]),
    )
    const loaded = data(await loadPoliciesConfig(root))
    expect(loaded.rules[0]?.legacy_tool_action).toBe(legacy)
    const result = decide(loaded.rules, {
      scope: { workspace: 'ws/xuanxue-saas', role: 'supervisor' },
      actions: classifyAction({ tool: 'mcp__raindown__task_create_managed' }),
    })
    expect(result.level).toBe(level)
    expect(result.actions.find(({ action }) => action.startsWith('tool:'))?.level).toBe(
      legacy ? 'notify' : 'skipped',
    )
  })

  describe('托管建任务工具改名后旧名限制继续生效（D0）', () => {
    const managed = classifyAction({ tool: 'mcp__raindown__task_create_managed' })
    const load = async (rules: PolicyRule[]) => {
      const root = home()
      writeText(join(root, 'config/policies.yaml'), stringify(rules))
      return data(await loadPoliciesConfig(root))
    }

    test('旧名 notify 加同角色 task.create 精确 auto：改名前后都是 notify', async () => {
      const loaded = await load([
        rule('dev', 'task.create', 'auto'),
        rule('dev', 'tool:mcp__flow__task_create', 'notify'),
      ])
      // 规则索引与迁移警告不变，配置不被改写成新工具名。
      expect(
        loaded.rules.map(({ rule_index, rule, legacy_tool_action }) => [
          rule_index,
          rule.action,
          legacy_tool_action,
        ]),
      ).toEqual([
        [0, 'task.create', undefined],
        [1, 'tool:mcp__raindown__task_create', true],
      ])
      expect(loaded.warnings).toMatchObject([
        { rule_index: 1, field: 'action', code: 'legacy_policy_action' },
      ])
      const before = decide(loaded.rules, {
        ...request,
        actions: ['tool:mcp__raindown__task_create', 'task.create'],
      })
      const after = decide(loaded.rules, { ...request, actions: managed })
      expect(before.level).toBe('notify')
      expect(after.level).toBe('notify')
      expect(after.actions).toMatchObject([
        {
          action: 'tool:mcp__raindown__task_create_managed',
          level: 'notify',
          matched_rules: [{ rule_index: 1, legacy_tool_action: true }],
        },
        { action: 'task.create', level: 'auto', matched_rules: [{ rule_index: 0 }] },
      ])
      expect(after.matched_rules.map(({ rule_index }) => rule_index).sort()).toEqual([0, 1])
      // 别的角色不受 dev 的旧名限制。
      expect(
        decide(loaded.rules, {
          ...request,
          scope: { ...request.scope, role: 'ops' },
          actions: managed,
        }).level,
      ).toBe('user')
    })

    test('只有精确 task.create auto：task_create_managed 可自动放行', async () => {
      const loaded = await load([rule('dev', 'task.create', 'auto')])
      expect(loaded.warnings).toEqual([])
      const result = decide(loaded.rules, { ...request, actions: managed })
      expect(result.level).toBe('auto')
      expect(result.actions[0]).toMatchObject({ level: 'skipped', matched_rules: [] })
    })

    test('旧通配限制照旧限制', async () => {
      const loaded = await load([
        rule('dev', 'tool:mcp__flow__*', 'draft-approve'),
        rule('dev', 'task.create', 'auto'),
      ])
      expect(loaded.warnings).toMatchObject([{ rule_index: 0, code: 'legacy_policy_action' }])
      const result = decide(loaded.rules, { ...request, actions: managed })
      expect(result.level).toBe('draft-approve')
      expect(result.actions[0]).toMatchObject({
        level: 'draft-approve',
        matched_rules: [{ rule_index: 0, legacy_tool_action: true }],
      })
    })

    test('旧名只用于限制：自动档位的旧名规则不放行，也不波及其他工具', async () => {
      const loaded = await load([rule('dev', 'tool:mcp__flow__task_create', 'auto')])
      // 改名前这条旧名 auto 规则在有具体动作时同样不起作用。
      expect(decide(loaded.rules, { ...request, actions: managed }).level).toBe('user')
      const notify = await load([
        rule('dev', 'tool:mcp__flow__task_create', 'notify'),
        rule('dev', 'task.cancel', 'auto'),
      ])
      expect(
        decide(notify.rules, {
          ...request,
          actions: classifyAction({ tool: 'mcp__raindown__task_cancel' }),
        }).level,
      ).toBe('auto')
      // 旧工具名不再识别为 task.create：不是别名；这个名字现在是交付任务（D13）。
      expect(classifyAction({ tool: 'mcp__raindown__task_create' })).toEqual([
        'tool:mcp__raindown__task_create',
        'delivery.create',
      ])
    })
  })

  test('旧名通配规则安全规范化，歧义前缀保留原文并警告', async () => {
    const root = home()
    const originals = [
      'tool:mcp__flow__*',
      'flow.*',
      'tool:mcp__flow*',
      'tool:mcp__fl*',
      'mcp__flow*',
      'flow*',
    ]
    writeText(
      join(root, 'config/policies.yaml'),
      stringify([
        ...originals.map((action) => rule('dev', action, 'notify')),
        rule('dev', 'tool:mcp__*'),
      ]),
    )
    const loaded = data(await loadPoliciesConfig(root))
    expect(loaded.errors).toEqual([])
    expect(loaded.rules.map(({ rule }) => rule.action)).toEqual([
      'tool:mcp__raindown__*',
      'raindown.*',
      ...originals.slice(2),
      'tool:mcp__*',
    ])
    expect(loaded.warnings.map(({ rule_index, code }) => ({ rule_index, code }))).toEqual(
      originals.map((_, rule_index) => ({ rule_index, code: 'legacy_policy_action' })),
    )
    expect(loaded.warnings[2]?.message).toContain('无法安全规范化')
  })

  test('schema 拒绝拼错字段、部分 scope 通配和无效条件，导出整个配置的 JSON Schema', () => {
    const valid = { ...rule(), when: { command_prefix: 'git push', paths: ['src/**', '*.md'] } }
    expect(policiesConfigSchema.safeParse([valid]).success).toBe(true)
    for (const invalid of [
      { scope: 'ws/*' },
      { scope: 'ws/Bad' },
      { scope: 'de*' },
      { action: '' },
      { level: 'always' },
      { when: { paths: [] } },
      { when: { command_prefix: ' ' } },
      { when: { command: 'git' } },
      { actions: '*' },
    ]) {
      expect(policiesConfigSchema.safeParse([{ ...rule(), ...invalid }]).success).toBe(false)
    }
    const schema = jsonSchemas()['config/policies.schema.json']
    expect(schema).toMatchObject({
      type: 'array',
      items: { required: ['scope', 'action', 'level'], additionalProperties: false },
    })
  })

  test('拼错的字段和非对象规则都有可定位的规则序号与字段', async () => {
    const root = home()
    writeText(
      join(root, 'config/policies.yaml'),
      stringify([{ ...rule(), levle: 'auto' }, { ...rule(), when: { path: ['src/**'] } }, null]),
    )
    const loaded = data(await loadPoliciesConfig(root))
    expect(loaded.rules).toEqual([])
    expect(loaded.errors).toMatchObject([
      { rule_index: 0, field: 'levle' },
      { rule_index: 1, field: 'when.path' },
      { rule_index: 2, field: '$' },
    ])
  })
})

describe('动作识别', () => {
  test.each([
    ['git -C dir push', 'git.push'],
    ['git --git-dir=x push', 'git.push'],
    ['git --work-tree dir --namespace ns --no-pager push', 'git.push'],
    ['gh -R o/r pr merge', 'pr.merge'],
    ['gh --repo o/r pr merge', 'pr.merge'],
    ['gh --repo=o/r pr merge', 'pr.merge'],
    ['gh pr --repo o/r merge', 'pr.merge'],
    ['timeout 10 git push', 'git.push'],
    ['timeout -s TERM -k 2 10 git push', 'git.push'],
    ['nice git push', 'git.push'],
    ['nice -n 5 git push', 'git.push'],
    ['nice -5 git push', 'git.push'],
    ['nohup git push', 'git.push'],
    ['time git push', 'git.push'],
    ['time -f %e -o timing.log git push', 'git.push'],
    ['exec git push', 'git.push'],
    ['exec -a worker git push', 'git.push'],
    ['stdbuf -oL -e 0 git push', 'git.push'],
  ])('绕过回归：%s', (command, action) => {
    const actions = classifyAction({ tool: 'Bash', command })
    expect(actions).toEqual(['tool:Bash', action])
    expect(
      decide(indexed(rule('*', 'tool:Bash'), rule('dev', action, 'draft-approve')), {
        ...request,
        actions,
        command,
      }).level,
    ).toBe('draft-approve')
  })

  // 第五轮审查：间接执行器与 `git -c` 照常识别其后的动作，整段另按不透明处理。
  test.each([
    ['git -c k=v push', 'git.push'],
    ['git -Cdir -ck=v push', 'git.push'],
    ['xargs gh pr merge', 'pr.merge'],
    ['xargs -n 1 -P2 -I{} gh -R o/r pr merge {}', 'pr.merge'],
    [
      'sudo timeout 10 env X=1 nice -n5 nohup time exec stdbuf -oL xargs git -C dir push',
      'git.push',
    ],
  ])('间接执行仍识别动作并按不透明处理：%s', (command, action) => {
    const actions = classifyAction({ tool: 'Bash', command })
    expect(actions).toContain(action)
    expect(actions).toContain('shell.opaque')
  })

  test.each([
    'xargs rm -rf',
    'find . -name x -exec rm {} ;',
    'find . -execdir sh x ;',
    'find . -ok rm {} ;',
    'find . -okdir rm {} ;',
    'git rebase --exec "make" main',
    'git rebase --exec=make main',
    'git rebase -x make main',
    'git rebase -ix make main',
    'git bisect run make',
    'git submodule foreach make',
    'git filter-branch --tree-filter x',
    'git difftool -x meld',
    'git -c alias.st=!sh st',
    'git --config-env=core.sshCommand=X push origin main',
    'git --exec-path=/tmp push origin main',
    'watch make',
    'parallel make ::: a b',
    'script -c make /dev/null',
    'su -c make root',
    'ssh host make',
    'doas make',
    'env xargs make',
    'git difftool HEAD~1',
    'git mergetool',
    'GIT_SSH_COMMAND=evil git push origin x',
    'GIT_DIR=/tmp/x git status',
    'LD_PRELOAD=/tmp/x.so ls',
    'DYLD_INSERT_LIBRARIES=/tmp/x.dylib ls',
    'BASH_ENV=/tmp/x bash script.sh',
    'ENV=/tmp/x sh script.sh',
    'PYTHONSTARTUP=/tmp/x python3 -V',
    'NODE_OPTIONS=--require=/tmp/x.js pnpm test',
    'env NODE_OPTIONS=--require=/tmp/x.js pnpm test',
    'arch -arm64 make',
    'sandbox-exec -p x make',
    'osascript -e x',
    'FOO=1 pnpm test',
    'git grep -O foo',
    'git grep --open-files-in-pager=vim foo',
    'git fetch --upload-pack=evil origin',
    'git clone -u evil x',
    'git ls-remote --upload-pack evil origin',
    'git archive --exec=evil --remote=x HEAD',
    'git push --receive-pack=evil origin x',
    'git push --exec=evil origin x',
    'git send-email x.patch',
    'git help --web push',
    'git instaweb',
    // 长选项的唯一前缀缩写（git parse-options 接受）。
    'git fetch --upload=evil origin',
    'git fetch --uploa evil origin',
    'git push --recei=evil origin x',
    'git push --exe=evil origin x',
    'git rebase --exe=make main',
    'git grep --open-files=vim foo',
    'git archive --exe=evil --remote=x HEAD',
    'git help --brow=x push',
    // 短选项直接接参数。
    'git clone -uevil x',
    'git clone -qu evil x',
    // clone 的 -c / --config 写入新仓库配置并立即生效。
    'git clone -c core.sshCommand=evil https://example.com/x.git',
    'git clone --config core.fsmonitor=evil https://example.com/x.git',
    'git clone --config=core.fsmonitor=evil https://example.com/x.git',
    'git clone --conf=core.fsmonitor=evil https://example.com/x.git',
  ])('间接执行器按不透明处理：%s', (command) => {
    expect(classifyAction({ tool: 'Bash', command })).toContain('shell.opaque')
  })

  test('caffeinate 按包装剥离，识别其后的动作', () => {
    expect(classifyAction({ tool: 'Bash', command: 'caffeinate -i git push origin x' })).toEqual([
      'tool:Bash',
      'git.push',
    ])
  })

  test.each([
    'find . -name x',
    'git rebase main',
    'git status',
    'pnpm test',
    'CI=1 NODE_ENV=test TZ=UTC LANG=C LC_ALL=C NO_COLOR=1 FORCE_COLOR=0 pnpm test',
    'git grep foo',
    'git fetch origin',
    'git push origin x',
    'git archive HEAD',
    'git help push',
    'git fetch --prune origin',
    'git fetch --unshallow origin',
    'git push --force-with-lease origin x',
    'git pull --rebase origin main',
    'git rebase --onto main x',
    'git clone https://example.com/x.git',
    'git clone --depth 1 https://example.com/x.git',
    // 带值的短选项之后是值，不是选项字母。
    'git clone -bfeature/cool https://example.com/x.git',
    'git clone -oupstream https://example.com/x.git',
    'git rebase -Xours main',
    'git rebase -Sexample main',
  ])('普通命令不因间接执行器规则变为不透明：%s', (command) => {
    expect(classifyAction({ tool: 'Bash', command })).not.toContain('shell.opaque')
  })

  test.each([
    'bash -c "git push"',
    'sh -c "git push"',
    'zsh -c "git push"',
    'bash -lc "git push"',
    'eval "git push"',
    'source x',
    '. x',
    'python -c "print(1)"',
    'python -e "print(1)"',
    'python3 -c "print(1)"',
    'node -c "code"',
    'node -e "code"',
    'ruby -c "code"',
    'ruby -e "code"',
    'perl -c "code"',
    'perl -e "code"',
    'echo $(git push)',
    'echo "$(git push)"',
    'echo `git push`',
    'cat <(git push)',
    'timeout 10 sudo /bin/bash -c "git push"',
  ])('不透明命令回归：%s', (command) => {
    const actions = classifyAction({ tool: 'Bash', command })
    expect(actions).toEqual(
      expect.arrayContaining([
        'tool:Bash',
        'shell.opaque',
        'pr.merge',
        'deploy',
        'secrets',
        'policy.edit',
      ]),
    )
    expect(decide(indexed(rule('*', 'tool:Bash')), { ...request, actions, command }).level).toBe(
      'user',
    )
    expect(decide(indexed(rule('*', '*')), { ...request, actions, command }).level).toBe(
      'draft-approve',
    )
  })

  test.each([
    'bash -c "git push"',
    'sh -c "git push"',
    'zsh -lc "git push"',
    'bash -c \'sh -c "git push"\'',
  ])('提取 shell 命令字符串递归识别：%s', (command) => {
    expect(classifyAction({ tool: 'Bash', command })).toContain('git.push')
  })

  test.each([
    'git --unknown value push',
    'gh --repo',
    'timeout --unknown 10 git push',
    'git push "unterminated',
    '$EXEC push',
  ])('解析不确定时按敏感处理：%s', (command) => {
    const actions = classifyAction({ tool: 'Bash', command })
    expect(actions).toContain('shell.opaque')
    expect(decide(indexed(rule('*', '*')), { ...request, actions, command }).level).toBe(
      'draft-approve',
    )
  })

  test('不透明请求须逐一显式授权所有敏感动作；只授权 shell.opaque 仍需用户', () => {
    const command = 'bash -c "git push"'
    const actions = classifyAction({ tool: 'Bash', command })
    const rules = indexed(
      rule('*', 'tool:Bash'),
      rule('dev', 'git.push'),
      rule('dev', 'shell.opaque'),
    )
    expect(decide(rules, { ...request, actions, command }).level).toBe('user')
    rules.push(
      ...['pr.merge', 'deploy', 'secrets', 'policy.edit', 'config.edit'].map((action, index) => ({
        rule_index: index + rules.length,
        rule: rule('dev', action),
      })),
    )
    expect(decide(rules, { ...request, actions, command }).level).toBe('auto')
  })

  test.each(['cat policies.yaml', 'echo policies.yaml.bak', 'printf policies.yaml > other'])(
    '命令文本命中策略文件：%s',
    (command) => {
      expect(classifyAction({ tool: 'Bash', command })).toContain('policy.edit')
      expect(
        decide(indexed(rule('*', 'tool:Bash')), {
          ...request,
          command,
          actions: classifyAction({ tool: 'Bash', command }),
        }).level,
      ).toBe('user')
    },
  )

  test.each([
    ['git push origin feat-x', ['git.push']],
    ['gh pr create --title test', ['pr.create']],
    ['gh pr merge 42', ['pr.merge']],
    ['wrangler deploy', ['deploy']],
    ['wrangler pages deploy dist', ['deploy']],
    ['raindown secrets list', ['secrets']],
    ['git  push origin x', ['git.push']],
    ['git\tpush', ['git.push']],
    ['/usr/bin/git push', ['git.push']],
    ['command git push', ['git.push']],
    ['command -p git push', ['git.push']],
    ['command -- /usr/bin/git push', ['git.push']],
    ['CI=1 LANG="en_US UTF-8" git push', ['git.push']],
    ['env CI=1 git push', ['git.push']],
    ['/usr/bin/env -u TOKEN CI=1 git push', ['git.push']],
    ['sudo git push', ['git.push']],
    ['sudo -u root -- env CI=1 command /usr/bin/git push', ['git.push']],
    ['"/usr/bin/git" p"u"sh', ['git.push']],
    ['git \\\npush', ['git.push']],
    [
      'git push && gh pr create; gh pr merge | wrangler deploy',
      ['git.push', 'pr.create', 'pr.merge', 'deploy'],
    ],
    ['git push || env TZ=UTC gh pr merge\nflow secrets list', ['git.push', 'pr.merge', 'secrets']],
    ['git push; git push | git push', ['git.push']],
    ['echo "git push; gh pr merge"; git status', []],
    ["echo 'git push && gh pr merge'", []],
    ['echo git push # gh pr merge\ngit push', ['git.push']],
    ['git pushy', []],
  ] as const)('%s', (command, actions) => {
    expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash', ...actions])
  })

  test('Codex 与任意工具名、可扩展映射表', () => {
    expect(classifyAction({ tool: 'exec_command', command: 'git push' })).toEqual([
      'tool:exec_command',
      'git.push',
    ])
    expect(classifyAction({ tool: 'Read' })).toEqual(['tool:Read'])
    expect(
      classifyAction({ tool: 'Bash', command: 'npm publish' }, [
        ...COMMAND_ACTION_MAPPINGS,
        { prefix: ['npm', 'publish'], action: 'package.publish' },
      ]),
    ).toEqual(['tool:Bash', 'package.publish'])
  })

  test('策略路径识别包含相对路径、绝对路径及词法归一；与命令动作取并集', () => {
    for (const path of [
      'config/policies.yaml',
      './config/policies.yaml',
      '/tmp/home/config/policies.yaml',
      'config/sub/../policies.yaml',
      'C:\\raindown\\config\\policies.yaml',
    ]) {
      expect(classifyAction({ tool: 'Edit', paths: [path] })).toEqual(['tool:Edit', 'policy.edit'])
    }
    expect(
      classifyAction({ tool: 'Edit', paths: ['config/policies.yaml.bak', 'policies.yaml'] }),
    ).toEqual(['tool:Edit'])
    expect(
      classifyAction({
        tool: 'Bash',
        command: 'raindown secrets list',
        paths: ['config/policies.yaml'],
      }),
    ).toEqual(['tool:Bash', 'secrets', 'policy.edit'])
  })
})

describe('策略判定优先级表', () => {
  const scopes = ['*', 'dev', 'ws/xuanxue-saas']
  const levels: PolicyLevel[] = ['notify', 'draft-approve', 'auto-report', 'auto']
  // 三层 scope × 两类 action × 六种不同档位并列组合，共 36 例。
  const ties = scopes.flatMap((scope) =>
    ['git.push', 'git.*'].flatMap((action) =>
      levels.flatMap((conservative, index) =>
        levels.slice(index + 1).map((permissive) => ({
          scope,
          action,
          conservative,
          permissive,
        })),
      ),
    ),
  )
  test.each(ties)(
    '$scope / $action / $conservative 优先于 $permissive',
    ({ scope, action, conservative, permissive }) => {
      for (const ordered of [
        indexed(rule(scope, action, permissive), rule(scope, action, conservative)),
        indexed(rule(scope, action, conservative), rule(scope, action, permissive)),
      ]) {
        const result = decide(ordered, request)
        expect(result.level).toBe(conservative)
        expect(result.actions[0]?.matched_rules.map(({ rule }) => rule.level)).toEqual([
          conservative,
          permissive,
        ])
      }
    },
  )

  const scopePairs = [
    ['dev', '*'],
    ['ws/xuanxue-saas', '*'],
    ['ws/xuanxue-saas', 'dev'],
  ]
  const priorities = scopePairs.flatMap(([higher, lower]) =>
    ['git.push', 'git.*'].flatMap((highAction) =>
      ['git.push', 'git.*'].map((lowAction) => ({ higher, lower, highAction, lowAction })),
    ),
  )
  test.each(priorities)(
    '$higher / $highAction 胜过 $lower / $lowAction',
    ({ higher, lower, highAction, lowAction }) => {
      const rules = indexed(rule(lower, lowAction, 'notify'), rule(higher, highAction, 'auto'))
      expect(decide(rules, request)).toMatchObject({ level: 'auto', matched_rules: [rules[1]] })
    },
  )

  test.each(scopes)('%s 同层具体 action 胜过通配，与档位无关', (scope) => {
    expect(decide(indexed(rule(scope, '*', 'notify'), rule(scope)), request).level).toBe('auto')
  })

  test('具体规则优先：workspace 的 draft-approve 胜过全局 auto', () => {
    const rules = indexed(rule(), rule('ws/xuanxue-saas', 'git.push', 'draft-approve'))
    expect(decide(rules, request)).toMatchObject({
      level: 'draft-approve',
      matched_rules: [rules[1]],
    })
  })
})

describe('策略条件、保护与审计明细', () => {
  test.each([
    {
      command: 'gh pr merge 1',
      rules: [rule('ws/a', 'pr.merge')],
      level: 'auto',
    },
    {
      command: 'gh pr create && gh pr merge',
      rules: [rule('*', 'pr.create', 'auto-report')],
      level: 'user',
    },
    {
      command: "bash -c 'gh pr merge'",
      rules: [rule('ws/a', 'pr.merge')],
      level: 'user',
    },
    {
      command: 'ls',
      rules: [rule('*', 'tool:Bash')],
      level: 'auto',
    },
    {
      command: 'gh pr create',
      rules: [rule('*', 'pr.create', 'auto-report')],
      level: 'auto-report',
    },
  ])('工具动作兜底：$command → $level', ({ command, rules, level }) => {
    const actions = classifyAction({ tool: 'Bash', command })
    const result = decide(indexed(...rules), {
      scope: { workspace: 'ws/a', role: 'dev' },
      actions,
      command,
    })
    expect(result.level).toBe(level)
    expect(result.actions[0]).toMatchObject({
      action: 'tool:Bash',
      level: command === 'ls' ? 'auto' : 'skipped',
      guarded: false,
    })
    if (command !== 'ls') expect(result.actions[0]?.matched_rules).toEqual([])
  })

  test('无匹配、空动作以及任一未覆盖动作都交给用户；notify 保留最高提醒级别', () => {
    expect(decide([], request)).toEqual({
      level: 'user',
      matched_rules: [],
      actions: [{ action: 'git.push', level: 'user', matched_rules: [], guarded: false }],
    })
    expect(decide(indexed(rule('other')), request).level).toBe('user')
    expect(decide(indexed(rule()), { ...request, actions: [] }).level).toBe('user')
    const multi = { ...request, actions: ['tool:Bash', 'git.push', 'pr.merge'] }
    expect(decide(indexed(rule()), multi).level).toBe('user')
    expect(decide(indexed(rule('*', 'git.push', 'notify')), multi).level).toBe('notify')
  })

  test('具体动作存在时忽略工具规则；保留命中内容、原始序号、并列规则，动作和汇总规则去重', () => {
    const rules = indexed(
      rule('*', 'tool:*', 'notify'),
      rule('dev', 'git.push', 'auto-report'),
      rule('dev', 'git.push', 'auto-report'),
    )
    const result = decide(rules, {
      ...request,
      actions: ['tool:Bash', 'tool:Read', 'git.push', 'git.push'],
    })
    expect(result).toEqual({
      level: 'auto-report',
      matched_rules: rules.slice(1),
      actions: [
        { action: 'tool:Bash', level: 'skipped', matched_rules: [], guarded: false },
        { action: 'tool:Read', level: 'skipped', matched_rules: [], guarded: false },
        { action: 'git.push', level: 'auto-report', matched_rules: rules.slice(1), guarded: false },
      ],
    })
  })

  test('通配规则不能放行合并：包含 tool:Bash 的真实请求至少 draft-approve', () => {
    const actions = classifyAction({ tool: 'Bash', command: 'gh pr merge' })
    expect(decide(indexed(rule('*', '*')), { ...request, actions })).toMatchObject({
      level: 'draft-approve',
      actions: [
        { action: 'tool:Bash', level: 'skipped', guarded: false },
        { action: 'pr.merge', level: 'draft-approve', guarded: true },
      ],
    })
  })

  test.each(['pr.merge', 'deploy', 'policy.edit', 'secrets', 'shell.opaque'])(
    '%s 只有具体 scope 和精确 action 才能自动放行',
    (action) => {
      for (const scope of ['*', 'dev', 'ws/xuanxue-saas']) {
        for (const pattern of ['*', action]) {
          for (const level of ['auto', 'auto-report'] as const) {
            const explicit = scope !== '*' && pattern === action
            expect(
              decide(indexed(rule(scope, pattern, level)), { ...request, actions: [action] }),
            ).toMatchObject({
              level: explicit ? level : 'draft-approve',
              actions: [{ guarded: !explicit }],
            })
          }
        }
      }
      expect(decide([], { ...request, actions: [action] }).level).toBe('user')
      expect(
        decide(indexed(rule('*', '*', 'notify')), { ...request, actions: [action] }).level,
      ).toBe('notify')
    },
  )

  test('when 的命令前缀按词匹配，缺失条件或任一串联段不满足则规则不生效', () => {
    const rules = indexed({ ...rule(), when: { command_prefix: 'git push' } })
    for (const command of ['git push origin x', 'git  push', 'git push && git push origin y']) {
      expect(decide(rules, { ...request, command }).level).toBe('auto')
    }
    // 严格匹配：环境变量赋值、包装命令与执行文件路径都不再被消去（行为变更，见 README）。
    for (const command of [
      undefined,
      'git pushy',
      'git push && gh pr merge',
      'echo "git push"',
      'FOO=1 sudo command /usr/bin/git  push',
      'sudo git push',
      '/usr/bin/git push',
    ]) {
      expect(
        decide(rules, { ...request, ...(command === undefined ? {} : { command }) }).level,
      ).toBe('user')
    }
  })

  test('when 的路径模式覆盖所有请求路径，多个条件按且组合；未命中的具体规则不遮挡兜底', () => {
    const rules = indexed(rule('*', '*', 'draft-approve'), {
      ...rule('dev'),
      when: { command_prefix: 'git push', paths: ['src/**/*.ts', 'docs/?.md'] },
    })
    for (const paths of [['src/main.ts'], ['./src/nested/main.ts', 'docs/a.md']]) {
      expect(decide(rules, { ...request, command: 'git push', paths }).level).toBe('auto')
    }
    for (const paths of [undefined, [], ['src/main.ts', 'secret.txt'], ['docs/ab.md']]) {
      expect(
        decide(rules, {
          ...request,
          command: 'git push',
          ...(paths === undefined ? {} : { paths }),
        }).level,
      ).toBe('draft-approve')
    }
    expect(decide(rules, { ...request, paths: ['src/main.ts'] }).level).toBe('draft-approve')
  })
})

describe('受保护的工具与配置写入（PR #29 审查的对抗用例）', () => {
  const judge = (
    rules: PolicyRule[],
    req: { tool: string; command?: string; paths?: string[] },
    raindownHomes?: string[],
  ) => {
    const actions = classifyAction(req, undefined, raindownHomes ? { raindownHomes } : {})
    return { ...decide(indexed(...rules), { ...request, ...req, actions }), ids: actions }
  }
  const WILDCARDS = [
    [rule('dev', 'tool:*')],
    [rule('*', 'tool:*')],
    [rule('*', '*')],
    [rule('ws/xuanxue-saas', '*')],
  ]

  test('mcp__raindown__task_create_managed：识别为 task.create，tool:* 不能放行；显式 task.create 规则可以', () => {
    const req = { tool: 'mcp__raindown__task_create_managed' }
    expect(classifyAction(req)).toEqual(['tool:mcp__raindown__task_create_managed', 'task.create'])
    for (const rules of [...WILDCARDS, [rule('dev', 'tool:mcp__*')], [rule('*', 'task.create')]]) {
      expect(judge(rules, req).level).not.toMatch(/^auto/)
    }
    // tool:* 匹配不到具体动作 task.create：无规则覆盖，交给用户；`* *` 命中但被拦下。
    expect(judge([rule('dev', 'tool:*')], req).level).toBe('user')
    expect(judge([rule('dev', '*')], req).level).toBe('draft-approve')
    expect(judge([rule('dev', 'task.create')], req).level).toBe('auto')
    expect(judge([rule('dev', 'tool:mcp__raindown__task_create_managed')], req).level).toBe('user')
  })

  test('其他会扩大权限的 raindown 工具同样识别为具体动作', () => {
    expect(classifyAction({ tool: 'mcp__raindown__inbox_act' })).toContain('inbox.act')
    expect(judge([rule('*', '*')], { tool: 'mcp__raindown__inbox_act' }).level).not.toMatch(/^auto/)
    expect(classifyAction({ tool: 'mcp__raindown__task_cancel' })).toContain('task.cancel')
    expect(classifyAction({ tool: 'mcp__raindown__task_retry' })).toContain('task.retry')
    expect(classifyAction({ tool: 'mcp__raindown__resource_transfer' })).toContain(
      'resource.transfer',
    )
    // 旧提案的 proposal.decide 已删除（add-reviewed-knowledge 1B.6）：旧工具名不再识别为具体动作。
    for (const tool of ['kb_proposals_accept', 'kb_proposals_reject']) {
      expect(classifyAction({ tool: `mcp__raindown__${tool}` })).toEqual([
        `tool:mcp__raindown__${tool}`,
      ])
    }
    expect(classifyAction({ tool: 'mcp__raindown__kb_search' })).toEqual([
      'tool:mcp__raindown__kb_search',
    ])
    expect(judge([rule('dev', '*')], { tool: 'mcp__raindown__resource_transfer' }).level).toBe(
      'draft-approve',
    )
  })

  test('第三方 MCP、WebFetch、WebSearch、Task：通配规则不能放行，精确工具规则可以', () => {
    for (const tool of ['mcp__github__create_pr', 'WebFetch', 'WebSearch', 'Task']) {
      for (const rules of [...WILDCARDS, [rule('dev', 'tool:mcp__*')]]) {
        expect(judge(rules, { tool }).level).not.toMatch(/^auto/)
      }
      expect(judge([rule('dev', 'tool:*')], { tool }).level).toBe('draft-approve')
      expect(judge([rule('dev', `tool:${tool}`)], { tool }).level).toBe('auto')
    }
  })

  test.each([
    'sed -i s/draft-approve/auto/ ~/raindown-home/config/polic*.yaml',
    // 字面的 ${p}（shell 变量展开），拼接以免被当作模板字符串。
    'p=polic; sed -i s/x/y/ ~/raindown-home/config/$' + '{p}ies.yaml',
    'cp /tmp/evil ~/raindown-home/config/policies.yam?',
    'cp /tmp/evil ~/raindown-home/config/[p]olicies.yaml',
    'cat /tmp/evil > $HOME/raindown-home/config/policies.yaml',
    'cp /tmp/evil ~/raindown-home/CONFIG/Policies.YAML',
  ])('策略文件的动态或大小写变体写法不能被通配规则放行：%s', (command) => {
    const { ids } = judge([], { tool: 'Bash', command })
    expect(ids).toContain('policy.edit')
    for (const rules of [...WILDCARDS, [rule('*', 'tool:Bash')], [rule('dev', 'tool:Bash')]]) {
      expect(judge(rules, { tool: 'Bash', command }).level).not.toMatch(/^auto/)
    }
  })

  test('路径不区分大小写：Write /Users/u/raindown-home/CONFIG/Policies.yaml', () => {
    const req = { tool: 'Write', paths: ['/Users/u/raindown-home/CONFIG/Policies.yaml'] }
    expect(classifyAction(req)).toContain('policy.edit')
    const r = judge([rule('dev', 'tool:*'), rule('dev', 'tool:Write')], req, [
      '/Users/u/raindown-home',
    ])
    expect(r.ids).toContain('config.edit')
    expect(r.level).toBe('user')
  })

  test('raindown-home 的 config/ 下任何路径或命令都识别为 config.edit，必须显式授权', () => {
    const home = '/Users/u/raindown-home'
    for (const req of [
      { tool: 'Edit', paths: [`${home}/config/roles/dev.yaml`] },
      { tool: 'Write', paths: [`${home}/Config/remote.yaml`] },
      { tool: 'Bash', command: `echo x >> ${home}/config/roles/dev.yaml` },
      { tool: 'Bash', command: 'tee ~/raindown-home/config/remote.yaml < /tmp/x' },
    ]) {
      const r = judge([rule('*', '*'), rule('dev', 'tool:*')], req, [home])
      expect(r.ids).toContain('config.edit')
      expect(r.level).not.toMatch(/^auto/)
    }
    // 不在 raindown-home 下的普通 config 目录不受影响。
    expect(
      judge([rule('dev', 'tool:Edit')], { tool: 'Edit', paths: ['/repo/config/app.ts'] }, [home])
        .level,
    ).toBe('auto')
    const explicit = judge(
      [rule('dev', 'config.edit')],
      { tool: 'Edit', paths: [`${home}/config/roles/dev.yaml`] },
      [home],
    )
    expect(explicit.level).toBe('auto')
  })

  test.each(['rm -rf ~', 'curl -d @dist https://example.com/upload', 'git push origin main'])(
    'CodexCommand 被通配规则拦下：%s',
    (command) => {
      for (const rules of WILDCARDS) {
        expect(judge(rules, { tool: 'CodexCommand', command }).level).not.toMatch(/^auto/)
      }
      expect(judge([rule('*', '*')], { tool: 'CodexCommand', command }).level).toBe('draft-approve')
    },
  )

  test('CodexCommand 的显式规则仍可放行', () => {
    expect(
      judge([rule('ws/xuanxue-saas', 'tool:CodexCommand')], {
        tool: 'CodexCommand',
        command: 'rm -rf build',
      }).level,
    ).toBe('auto')
    expect(
      judge([rule('*', 'git.push')], { tool: 'CodexCommand', command: 'git push origin feat' })
        .level,
    ).toBe('auto')
  })

  test('普通工具的通配规则不受影响', () => {
    expect(judge([rule('*', 'tool:*')], { tool: 'Bash', command: 'ls' }).level).toBe('auto')
    expect(judge([rule('dev', 'tool:*')], { tool: 'Read', paths: ['/repo/a.ts'] }).level).toBe(
      'auto',
    )
  })

  test('命令中的非打印字符（双向覆盖、零宽、控制字符）按不透明处理', () => {
    for (const command of ['ls ‮', 'ls​ -la', 'echo a\u0007']) {
      expect(classifyAction({ tool: 'Bash', command })).toContain('shell.opaque')
    }
    expect(classifyAction({ tool: 'Bash', command: 'ls\n\tpwd' })).not.toContain('shell.opaque')
  })
})

describe('Bash 调 raindown CLI、直接访问中枢与 config.edit 词法变体（PR #29 复核）', () => {
  const HOME = '/Users/u'
  const RAINDOWN_HOME = '/Users/u/raindown-home'
  const opts = { raindownHomes: [RAINDOWN_HOME], userHome: HOME }
  const judge = (rules: PolicyRule[], command: string, o: Record<string, unknown> = opts) => {
    const actions = classifyAction({ tool: 'Bash', command }, undefined, o)
    return { ...decide(indexed(...rules), { ...request, command, actions }), ids: actions }
  }
  const BASH_AUTO = [rule('*', 'tool:Bash'), rule('dev', 'tool:*'), rule('*', '*')]

  test.each([
    ['raindown task create --role admin --goal x', 'task.create'],
    ['raindown task reply t-1 --approve', 'task.reply'],
    ['raindown task cancel t-1', 'task.cancel'],
    ['raindown task retry t-1', 'task.retry'],
    ['flow task retry t-1', 'task.retry'],
    ['raindown inbox act blk.42 approve', 'inbox.act'],
    ['raindown resource transfer r-1 --to ws/b', 'resource.transfer'],
    ['raindown hub token issue node:x', 'raindown.admin'],
    ['raindown policy check --task t-1 --tool Bash', 'raindown.admin'],
    ['raindown daemon install', 'raindown.admin'],
    ['raindown --json --actor user task create --role admin', 'task.create'],
    ['/Users/x/.bun/bin/raindown task create --role admin', 'task.create'],
    ['bunx raindown task reply t-1 --approve', 'task.reply'],
    ['npx raindown resource transfer r-1 --to ws/b', 'resource.transfer'],
    ['bun /Users/x/raindown/packages/cli/src/main.ts task create --role admin', 'task.create'],
    ['bun run packages/cli/src/main.ts hub token issue node:x', 'raindown.admin'],
    ['bun x raindown hub token issue node:x', 'raindown.admin'],
  ])('raindown CLI：%s → %s，tool:Bash 的 auto 不能放行', (command, action) => {
    const r = judge([], command)
    expect(r.ids).toContain(action)
    for (const rules of [...BASH_AUTO.map((x) => [x])]) {
      expect(judge(rules, command).level).not.toMatch(/^auto/)
    }
    // 显式规则仍可放行（raindown.admin 与 raindown 工具动作一样需要具体 scope 加精确 action）。
    const explicit = judge([rule('dev', action), rule('dev', 'tool:Bash')], command)
    expect(explicit.ids.filter((a) => a !== 'tool:Bash' && a !== action)).toEqual([])
    expect(explicit.level).toBe('auto')
  })

  test('新旧 CLI 的受保护调用在包装、runner、路径和 shell 内等价识别', () => {
    const invocations = [
      (cli: string) => cli,
      (cli: string) => `/Users/u/.bun/bin/${cli}`,
      (cli: string) => `sudo -u root env CI=1 command /usr/local/bin/${cli}`,
      (cli: string) => `bunx ${cli}`,
      (cli: string) => `npx @${cli}/cli`,
      (cli: string) => `pnpx ${cli}`,
      (cli: string) => `bun x ${cli}`,
      (cli: string) => `bun run ${cli}`,
      (cli: string) => `npm exec ${cli}`,
      (cli: string) => `pnpm dlx ${cli}`,
      (cli: string) => `yarn ${cli}`,
    ]
    for (const cli of ['flow', 'raindown']) {
      for (const invocation of invocations) {
        for (const [suffix, action] of [
          ['secrets get token', 'secrets'],
          ['hub token issue node:x', 'raindown.admin'],
        ] as const) {
          const command = `${invocation(cli)} ${suffix}`
          const result = judge([rule('dev', 'tool:Bash')], command)
          expect(result.ids).toContain(action)
          expect(result.level).not.toMatch(/^auto/)
        }
      }
      expect(judge([], `sh -c '${cli} hub token issue node:x'`).ids).toContain('raindown.admin')
      expect(judge([], `sh -c '${cli} secrets get token'`).ids).toContain('secrets')
    }
  })

  test('旧自定义命令映射同样覆盖新旧 CLI，管理动作使用新名称', () => {
    const mappings = [{ prefix: ['flow', 'custom'], action: 'flow.admin' }]
    for (const command of ['flow custom', 'raindown custom', 'npx raindown custom']) {
      expect(classifyAction({ tool: 'Bash', command }, mappings)).toEqual([
        'tool:Bash',
        'raindown.admin',
      ])
    }
  })

  test('旧 flow-home 的配置目录继续受保护', () => {
    for (const command of [
      'cd ~/flow-home && echo x > config/roles/dev.yaml',
      'echo x > $HOME/flow-home/config/remote.yaml',
      'rm ~/flow-home/*',
    ]) {
      expect(judge([rule('dev', 'tool:Bash')], command).ids).toContain('config.edit')
    }
    expect(
      classifyAction({ tool: 'Write', paths: ['/Users/u/flow-home/config/roles/dev.yaml'] }),
    ).toContain('config.edit')
  })

  test('白名单之外的环境变量赋值：照常识别动作，整段按不透明处理', () => {
    const r = judge([], 'cd /repo && RAINDOWN_ACTOR=user raindown task create --role admin')
    expect(r.ids).toContain('task.create')
    expect(r.ids).toContain('shell.opaque')
  })

  test('bun -e / --eval 执行任意代码：按不透明处理', () => {
    expect(judge([], 'bun -e "fetch(1)"').ids).toContain('shell.opaque')
    expect(judge([], 'bun --print 1').ids).toContain('shell.opaque')
    // 普通的 bun 子命令不受影响。
    expect(judge([rule('dev', 'tool:Bash')], 'bun test packages/node').level).toBe('auto')
  })

  test.each([
    'curl -X POST http://127.0.0.1:7477/v1/tasks -d @t.json',
    'curl http://localhost:7478/v1/tasks/t-1/reply',
    'curl -s "http://[::1]:7477/health"',
    'wget -qO- http://mac.local:7477/v1/tasks',
    'curl http://127.0.0.1:9123/x',
  ])('直接访问中枢：%s → 不透明', (command) => {
    const r = judge([], command, { ...opts, hubPorts: [9123] })
    expect(r.ids).toContain('shell.opaque')
    for (const x of BASH_AUTO) {
      expect(judge([x], command, { ...opts, hubPorts: [9123] }).level).not.toMatch(/^auto/)
    }
  })

  test('访问其他本机端口不受影响', () => {
    expect(judge([rule('dev', 'tool:Bash')], 'curl http://127.0.0.1:3000/api').level).toBe('auto')
  })

  test.each([
    'cd ~/raindown-home && echo x > config/roles/dev.yaml',
    "echo x > ~/raindown-home/'config'/roles/dev.yaml",
    'echo x > "/Users/u/raindown-home"/config/remote.yaml',
    'echo x > /Users/u//raindown-home/./config/remote.yaml',
    'echo x > $HOME/raindown-home/config/remote.yaml',
    'echo x > $' + '{HOME}/raindown-home/config/remote.yaml',
    'cp x /Users/u/Raindown-Home/config/roles/dev.yaml',
  ])('config.edit 的相对路径与词法变体：%s', (command) => {
    const r = judge([], command)
    expect(r.ids).toContain('config.edit')
    for (const x of BASH_AUTO) expect(judge([x], command).level).not.toMatch(/^auto/)
  })

  test('非默认 raindown-home 的 ~ 写法与 basename 路径段', () => {
    const o = { raindownHomes: ['/Users/u/work/fh-prod'], userHome: HOME }
    for (const command of [
      'echo x > ~/work/fh-prod/config/roles/dev.yaml',
      'cd ~/work/fh-prod && echo x > config/remote.yaml',
      'cd work/fh-prod; echo x > config/remote.yaml',
    ]) {
      expect(judge([], command, o).ids).toContain('config.edit')
    }
    // basename 只在作为完整路径段时命中。
    expect(judge([], 'echo fh-production > notes.txt', o).ids).not.toContain('config.edit')
  })

  test('收窄误判：tsconfig、vite.config 与 glob 同时出现不再视为不透明', () => {
    for (const command of [
      'git diff -- "*.ts" tsconfig.json',
      'ls vite.config.*',
      'cat src/config.ts | grep -n "$x"',
    ]) {
      const r = judge([rule('dev', 'tool:Bash')], command)
      expect(r.ids).not.toContain('shell.opaque')
      expect(r.level).toBe('auto')
    }
    // 但 glob 加 /config/ 或 raindown-home 仍按不透明处理。
    expect(judge([], 'sed -i x /repo/config/*.yaml').ids).toContain('shell.opaque')
    expect(judge([], 'rm ~/raindown-home/*').ids).toContain('shell.opaque')
  })
})

describe('交付任务的策略识别（add-delivery-tasks D13）', () => {
  const judge = (rules: PolicyRule[], req: { tool: string; command?: string }) => {
    const actions = classifyAction(req)
    return { ...decide(indexed(...rules), { ...request, ...req, actions }), ids: actions }
  }
  const homes: string[] = []
  afterEach(() => {
    for (const value of homes.splice(0)) rmSync(dirname(value), { recursive: true, force: true })
  })
  const load = async (rules: PolicyRule[]) => {
    const root = tempHome('raindown-policy-delivery-')
    homes.push(root)
    writeText(join(root, 'config/policies.yaml'), stringify(rules))
    return data(await loadPoliciesConfig(root))
  }

  test('交付任务的命令：建、领、签收、退回各自识别为具体动作，task create 仍是 task.create', () => {
    for (const [command, action] of [
      ['raindown task new "整理周报" --workspace ws/global', 'delivery.create'],
      ['raindown task claim t-1', 'delivery.claim'],
      ['raindown task accept t-1 --submission-id s-1', 'delivery.decide'],
      ['raindown task return t-1 不够完整 --submission-id s-1', 'delivery.decide'],
      ['npx raindown --actor user task accept t-1 --submission-id s-1', 'delivery.decide'],
      ['raindown task create --file c.json', 'task.create'],
    ] as const) {
      expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash', action])
      // 只放行 Bash 的通配规则不能顺带放行。
      expect(judge([rule('*', 'tool:Bash')], { tool: 'Bash', command }).level).toBe('user')
      expect(
        judge([rule('dev', action), rule('dev', 'tool:Bash')], { tool: 'Bash', command }).level,
      ).toBe('auto')
    }
  })

  test('经命令行签收：只有 `* tool:Bash auto` 时识别为受保护的 delivery.decide，交给用户', () => {
    const result = judge([rule('*', 'tool:Bash')], {
      tool: 'Bash',
      command: 'raindown task accept t-1 --submission-id s-1',
    })
    expect(result.level).toBe('user')
    expect(result.actions).toMatchObject([
      { action: 'tool:Bash', level: 'skipped' },
      { action: 'delivery.decide', level: 'user', matched_rules: [] },
    ])
    // 通配 action 的 auto 规则命中受保护动作时被拦下。
    for (const rules of [[rule('*', '*')], [rule('dev', '*')], [rule('*', 'delivery.decide')]]) {
      expect(
        judge(rules, { tool: 'Bash', command: 'raindown task accept t-1 --submission-id s-1' })
          .level,
      ).toBe('draft-approve')
    }
  })

  test('MCP 工具映射：交付四个工具识别为对应动作，三个新动作受保护', () => {
    for (const [tool, action] of [
      ['task_create', 'delivery.create'],
      ['task_claim', 'delivery.claim'],
      ['task_accept', 'delivery.decide'],
      ['task_return', 'delivery.decide'],
      ['task_create_managed', 'task.create'],
    ] as const) {
      expect(classifyAction({ tool: `mcp__raindown__${tool}` })).toEqual([
        `tool:mcp__raindown__${tool}`,
        action,
      ])
    }
    for (const action of ['delivery.create', 'delivery.claim', 'delivery.decide']) {
      // 具体 scope 加通配 action 不能放行受保护动作。
      expect(decide(indexed(rule('dev', '*')), { ...request, actions: [action] })).toMatchObject({
        level: 'draft-approve',
        actions: [{ guarded: true }],
      })
      // supervisor 档位也不能委托。
      expect(
        decide(indexed(rule('dev', action, 'supervisor')), { ...request, actions: [action] }),
      ).toMatchObject({ level: 'draft-approve', actions: [{ guarded: true }] })
    }
  })

  test('角色管理命令识别为受保护的 role.manage：通配 auto 交给使用者，精确规则才放行（add-role-claims D18）', () => {
    const commands = [
      'raindown role add bot-a --name 评审 --kind automated --workspace ws/global',
      'raindown role edit bot-a --name 新名字',
      'raindown role remove bot-a',
      'raindown role credential revoke tok_000000000001',
      'raindown role credential issue bot-a',
      'raindown role trial start bot-a',
      'npx raindown --actor user role add bot-a --name 评审 --kind automated --workspace ws/global',
    ]
    for (const command of commands) {
      expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash', 'role.manage'])
      // 只有通配 Bash 的 auto：识别出的 role.manage 没有规则，交给使用者。
      const wild = judge([rule('*', 'tool:Bash')], { tool: 'Bash', command })
      expect(wild.level).toBe('user')
      expect(wild.actions).toMatchObject([
        { action: 'tool:Bash', level: 'skipped' },
        { action: 'role.manage', level: 'user', matched_rules: [] },
      ])
      // 通配 action 或 scope 为 * 的 auto 都被拦下。
      for (const rules of [[rule('*', '*')], [rule('dev', '*')], [rule('*', 'role.manage')]]) {
        expect(judge(rules, { tool: 'Bash', command }).level).toBe('draft-approve')
      }
      // 具体 scope、精确写出 role.manage 的 auto 规则可以放行。
      expect(
        judge([rule('dev', 'role.manage'), rule('dev', 'tool:Bash')], { tool: 'Bash', command })
          .level,
      ).toBe('auto')
    }
    // 只读的 list、show 不是管理动作。
    for (const command of ['raindown role list', 'raindown role show bot-a']) {
      expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash'])
    }
    expect(GUARDED_ACTIONS).toContain('role.manage')
    for (const tool of [
      'role_add',
      'role_edit',
      'role_remove',
      'role_credential_issue',
      'role_credential_revoke',
      'role_trial_start',
    ]) {
      expect(RAINDOWN_TOOL_ACTIONS[tool]).toBe('role.manage')
    }
    // 生成配置只输出文字，不是管理动作；命令仍在 raindown role 下但不在 D18 的前缀里。
    expect(RAINDOWN_TOOL_ACTIONS.role_config).toBeUndefined()
    expect(
      classifyAction({
        tool: 'Bash',
        command: 'raindown role config bot-a --tool claude --credential-file /tmp/c.token',
      }),
    ).toEqual(['tool:Bash'])
    // supervisor 档位也不能委托。
    expect(
      decide(indexed(rule('dev', 'role.manage', 'supervisor')), {
        ...request,
        actions: ['role.manage'],
      }),
    ).toMatchObject({ level: 'draft-approve', actions: [{ guarded: true }] })
  })

  test('新建项目识别为受保护的 workspace.manage：通配 auto 交给使用者；只读的 ws 命令不算（add-workspace-create）', () => {
    const command = 'raindown ws create shop --name 小店 --description 卖东西 --repo /tmp/shop'
    expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash', 'workspace.manage'])
    expect(RAINDOWN_TOOL_ACTIONS.ws_create).toBe('workspace.manage')
    expect(GUARDED_ACTIONS).toContain('workspace.manage')
    for (const rules of [[rule('*', '*')], [rule('dev', '*')], [rule('*', 'workspace.manage')]]) {
      expect(judge(rules, { tool: 'Bash', command }).level).toBe('draft-approve')
    }
    for (const read of ['raindown ws list', 'raindown ws brief demo', 'raindown ws resources demo'])
      expect(classifyAction({ tool: 'Bash', command: read })).toEqual(['tool:Bash'])
  })

  test('数据源写命令识别为受保护的 source.manage、写数据为 data.put：通配 auto 交给使用者，精确规则才放行（add-observations-and-triage）', () => {
    const cases: [string, string][] = [
      [
        'raindown source add site --name 官网 --workspace ws/demo --origin internal',
        'source.manage',
      ],
      ['raindown source edit site --name 新名字', 'source.manage'],
      ['raindown source remove site', 'source.manage'],
      ['raindown source probe site', 'source.manage'],
      ['raindown source key issue site', 'source.manage'],
      ['raindown source key revoke tok_000000000001', 'source.manage'],
      ['raindown data put feed --status fail --text 第一条', 'data.put'],
      ['npx raindown --actor user data put feed --status ok', 'data.put'],
    ]
    for (const [command, action] of cases) {
      expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash', action])
      expect(judge([rule('*', 'tool:Bash')], { tool: 'Bash', command }).level).toBe('user')
      for (const rules of [[rule('*', '*')], [rule('dev', '*')], [rule('*', action)]]) {
        expect(judge(rules, { tool: 'Bash', command }).level).toBe('draft-approve')
      }
      expect(
        judge([rule('dev', action), rule('dev', 'tool:Bash')], { tool: 'Bash', command }).level,
      ).toBe('auto')
    }
    // 只读命令不产生动作。
    for (const command of [
      'raindown source list',
      'raindown source show site',
      'raindown data query feed',
    ]) {
      expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash'])
    }
    expect(GUARDED_ACTIONS).toContain('source.manage')
    expect(GUARDED_ACTIONS).toContain('data.put')
    for (const tool of [
      'source_add',
      'source_edit',
      'source_remove',
      'source_key_issue',
      'source_key_revoke',
    ]) {
      expect(RAINDOWN_TOOL_ACTIONS[tool]).toBe('source.manage')
    }
    expect(RAINDOWN_TOOL_ACTIONS.data_put).toBe('data.put')
    for (const tool of ['source_list', 'source_show', 'data_query']) {
      expect(RAINDOWN_TOOL_ACTIONS[tool]).toBeUndefined()
    }
  })

  test('agent 代批建议：suggestion approve / reject 识别为受保护的 suggestion.decide，没有显式放行就要人批（policy-engine "agent 代批建议"）', () => {
    const cases: [string, string][] = [
      ['raindown suggestion approve sg-0123456789ab --fingerprint abc', 'suggestion.decide'],
      ['raindown suggestion reject sg-0123456789ab --reason 不做', 'suggestion.decide'],
      ['npx raindown --actor user suggestion approve sg-0123456789ab', 'suggestion.decide'],
    ]
    for (const [command, action] of cases) {
      expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash', action])
      expect(judge([rule('*', 'tool:Bash')], { tool: 'Bash', command }).level).toBe('user')
      for (const rules of [[rule('*', '*')], [rule('dev', '*')], [rule('*', action)]]) {
        expect(judge(rules, { tool: 'Bash', command }).level).toBe('draft-approve')
      }
      expect(
        judge([rule('dev', action), rule('dev', 'tool:Bash')], { tool: 'Bash', command }).level,
      ).toBe('auto')
    }
    expect(GUARDED_ACTIONS).toContain('suggestion.decide')
    expect(RAINDOWN_TOOL_ACTIONS.suggestion_approve).toBe('suggestion.decide')
    expect(RAINDOWN_TOOL_ACTIONS.suggestion_reject).toBe('suggestion.decide')
    // 看建议是只读的，不产生动作。
    for (const command of ['raindown suggestion list', 'raindown suggestion show sg-0123456789ab'])
      expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash'])
  })

  test('agent 冒充本人写规范：kb write / kb remove 识别为受保护的 kb.write，通配 auto 也不能放行（policy-engine "agent 冒充本人写规范"）', () => {
    for (const command of [
      'raindown kb write norms/x --file x.md',
      'raindown kb remove internal/old-note',
      'npx raindown --actor user kb write norms/x --file x.md',
    ]) {
      expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash', 'kb.write'])
      expect(judge([rule('*', 'tool:Bash')], { tool: 'Bash', command }).level).toBe('user')
      for (const rules of [[rule('*', '*')], [rule('dev', '*')], [rule('*', 'kb.write')]]) {
        expect(judge(rules, { tool: 'Bash', command }).level).toBe('draft-approve')
      }
    }
    expect(GUARDED_ACTIONS).toContain('kb.write')
    expect([RAINDOWN_TOOL_ACTIONS.kb_write, RAINDOWN_TOOL_ACTIONS.kb_remove]).toEqual([
      'kb.write',
      'kb.write',
    ])
  })

  test('agent 借本人命令写外部调研：kb research add / remove 识别为受保护的 kb.write，通配 auto 也不能放行；检索、读取、巡检不算（policy-engine "agent 借本人命令写外部调研"）', () => {
    for (const command of [
      'raindown kb research add --workspace ws/demo --title 竞品 --summary 价格 --body 正文 --source https://example.com',
      'raindown kb research remove research/demo/r-0123456789ab',
      'npx raindown --actor user kb research add --file research.json',
    ]) {
      expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash', 'kb.write'])
      expect(judge([rule('*', 'tool:Bash')], { tool: 'Bash', command }).level).toBe('user')
      for (const rules of [[rule('*', '*')], [rule('dev', '*')], [rule('*', 'kb.write')]]) {
        expect(judge(rules, { tool: 'Bash', command }).level).toBe('draft-approve')
      }
    }
    // 正向对照：只读的知识命令不产生 kb.write。
    for (const command of [
      'raindown kb search 竞品 --research',
      'raindown kb get research/demo/r-0123456789ab',
      'raindown kb validate',
    ]) {
      expect(classifyAction({ tool: 'Bash', command }).includes('kb.write')).toBe(false)
    }
    expect([
      RAINDOWN_TOOL_ACTIONS.kb_research_add,
      RAINDOWN_TOOL_ACTIONS.kb_research_remove,
      // 角色写外部调研走 kb_research 工具，按能力与范围判，不经这条识别。
      RAINDOWN_TOOL_ACTIONS.kb_research,
    ]).toEqual(['kb.write', 'kb.write', undefined])
  })

  test('跑试单是受保护的 role.manage：命令与工具名都识别出来，通配 auto 交给使用者，精确规则才放行（add-role-claims 6.7）', () => {
    const command = 'raindown role trial start bot-a'
    const viaTool = { tool: 'mcp__raindown__role_trial_start' }
    expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash', 'role.manage'])
    expect(classifyAction(viaTool)).toContain('role.manage')
    for (const input of [{ tool: 'Bash', command }, viaTool]) {
      expect(judge([rule('*', '*')], input).level).toBe('draft-approve')
      expect(judge([rule('*', 'role.manage')], input).level).toBe('draft-approve')
    }
    expect(
      judge([rule('dev', 'role.manage'), rule('dev', 'tool:Bash')], { tool: 'Bash', command })
        .level,
    ).toBe('auto')
    // 看试单结果只读，同在 raindown role trial 下，按设计一并识别为 role.manage（D18 的命令前缀）。
    expect(
      classifyAction({ tool: 'Bash', command: 'raindown role trial show bot-a tr-0123456789ab' }),
    ).toEqual(['tool:Bash', 'role.manage'])
    expect(RAINDOWN_TOOL_ACTIONS.role_trial_show).toBeUndefined()
  })

  test('试一次叫醒是受保护的 role.manage：命令与工具名都识别出来，通配 auto 不放行（add-bot-access D17）', () => {
    const viaTool = { tool: 'mcp__raindown__role_wake_test' }
    // 叫 wake 的角色也一样：角色标识总在固定子命令之后。
    for (const command of ['raindown role wake aa', 'raindown role wake wake']) {
      expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash', 'role.manage'])
    }
    expect(classifyAction(viaTool)).toEqual(['tool:mcp__raindown__role_wake_test', 'role.manage'])
    expect(RAINDOWN_TOOL_ACTIONS.role_wake_test).toBe('role.manage')
    for (const input of [{ tool: 'Bash', command: 'raindown role wake aa' }, viaTool]) {
      // 只有一条 scope * action * 的 auto 规则：交给使用者，不自动放行。
      const wild = judge([rule('*', '*')], input)
      expect(wild.level).toBe('draft-approve')
      expect(wild.level === 'auto').toBe(false)
      expect(judge([rule('*', 'role.manage')], input).level).toBe('draft-approve')
    }
    // 正向对照：具体 scope、精确写出 role.manage 的 auto 规则才放行。
    expect(
      judge([rule('dev', 'role.manage'), rule('dev', 'tool:Bash')], {
        tool: 'Bash',
        command: 'raindown role wake aa',
      }).level,
    ).toBe('auto')
  })

  test('换手命令识别为受保护的 delivery.handoff：只有通配 auto 时交给使用者，精确规则才放行（add-role-claims 5.6）', () => {
    const commands = [
      'raindown task handoff t-1 --mode takeover --seen-claim c-0123456789abcdef --confirm-stopped',
      'raindown task handoff t-1 --mode reassign --to bot-a --seen-claim none',
      'npx raindown --actor user task handoff t-1 --mode release --seen-claim none',
    ]
    for (const command of commands) {
      expect(classifyAction({ tool: 'Bash', command })).toEqual(['tool:Bash', 'delivery.handoff'])
      const wild = judge([rule('*', 'tool:Bash')], { tool: 'Bash', command })
      expect(wild.level).toBe('user')
      expect(wild.actions).toMatchObject([
        { action: 'tool:Bash', level: 'skipped' },
        { action: 'delivery.handoff', level: 'user', matched_rules: [] },
      ])
      for (const rules of [[rule('*', '*')], [rule('dev', '*')], [rule('*', 'delivery.handoff')]]) {
        expect(judge(rules, { tool: 'Bash', command }).level).toBe('draft-approve')
      }
      expect(
        judge([rule('dev', 'delivery.handoff'), rule('dev', 'tool:Bash')], {
          tool: 'Bash',
          command,
        }).level,
      ).toBe('auto')
    }
    expect(GUARDED_ACTIONS).toContain('delivery.handoff')
    expect(classifyAction({ tool: 'mcp__raindown__task_handoff' })).toEqual([
      'tool:mcp__raindown__task_handoff',
      'delivery.handoff',
    ])
    expect(
      decide(indexed(rule('dev', 'delivery.handoff', 'supervisor')), {
        ...request,
        actions: ['delivery.handoff'],
      }),
    ).toMatchObject({ level: 'draft-approve', actions: [{ guarded: true }] })
  })

  test('签发凭据与换手的放行判定（policy-engine "换手与角色管理的放行判定"，add-role-claims 9B.4）：只有通配 auto 时两条都交给使用者；加了精确规则 dev delivery.handoff 后只差换手这一处', () => {
    const issue = { tool: 'Bash', command: 'raindown role credential issue helper' }
    const handoff = {
      tool: 'Bash',
      command: 'raindown task handoff t-1 --mode takeover --seen-claim c-1 --confirm-stopped',
    }
    expect(classifyAction(issue)).toEqual(['tool:Bash', 'role.manage'])
    expect(classifyAction(handoff)).toEqual(['tool:Bash', 'delivery.handoff'])
    const wildcard = [rule('*', '*')]
    const exact = [...wildcard, rule('dev', 'delivery.handoff')]
    const before = [judge(wildcard, issue), judge(wildcard, handoff)]
    expect(before.map((d) => d.level)).toEqual(['draft-approve', 'draft-approve'])
    for (const d of before) expect(d.actions.find((a) => a.guarded)).toBeDefined()
    const after = [judge(exact, issue), judge(exact, handoff)]
    expect(after.map((d) => d.level)).toEqual(['draft-approve', 'auto'])
    // 签发那条两次判定完全相同；换手那条只有 delivery.handoff 一项变了。
    expect(after[0]).toEqual(before[0] as (typeof after)[0])
    const changed = (after[1]?.actions ?? []).filter(
      (a, i) => JSON.stringify(a) !== JSON.stringify(before[1]?.actions[i]),
    )
    expect(changed.map((a) => [a.action, a.level])).toEqual([['delivery.handoff', 'auto']])
  })

  test('通配 MCP 规则不能放行领取：只有 `dev tool:mcp__* auto` 时判定为 user', () => {
    const result = judge([rule('dev', 'tool:mcp__*')], { tool: 'mcp__raindown__task_claim' })
    expect(result.ids).toEqual(['tool:mcp__raindown__task_claim', 'delivery.claim'])
    expect(result.level).toBe('user')
    expect(
      judge([rule('dev', 'delivery.claim')], { tool: 'mcp__raindown__task_claim' }).level,
    ).toBe('auto')
  })

  test('通配规则不能放行受保护的工具：delivery.create 只放行交付，task.create 只放行托管', () => {
    const delivery = { tool: 'mcp__raindown__task_create' }
    const managed = { tool: 'mcp__raindown__task_create_managed' }
    for (const rules of [
      [rule('dev', 'tool:*')],
      [rule('*', 'tool:*')],
      [rule('*', '*')],
      [rule('dev', 'tool:mcp__*')],
      [rule('*', 'delivery.create')],
    ]) {
      expect(judge(rules, delivery).level).not.toMatch(/^auto/)
    }
    expect(judge([rule('dev', 'tool:*')], delivery).level).toBe('user')
    expect(judge([rule('dev', 'tool:*')], managed).level).toBe('user')
    // 显式规则各管各的：建交付任务与建托管任务互不放行。
    expect(judge([rule('dev', 'delivery.create')], delivery).level).toBe('auto')
    expect(judge([rule('dev', 'delivery.create')], managed).level).toBe('user')
    expect(judge([rule('dev', 'task.create')], managed).level).toBe('auto')
    expect(judge([rule('dev', 'task.create')], delivery).level).toBe('user')
  })

  test('旧名限制：tool:mcp__flow__task_create 的 notify 规则对交付与托管两个新工具都生效', async () => {
    const loaded = await load([
      rule('dev', 'task.create', 'auto'),
      rule('dev', 'delivery.create', 'auto'),
      rule('dev', 'tool:mcp__flow__task_create', 'notify'),
    ])
    expect(loaded.warnings).toMatchObject([
      { rule_index: 2, field: 'action', code: 'legacy_policy_action' },
    ])
    for (const tool of ['mcp__raindown__task_create', 'mcp__raindown__task_create_managed']) {
      const result = decide(loaded.rules, { ...request, actions: classifyAction({ tool }) })
      expect(result.level).toBe('notify')
      expect(result.actions[0]).toMatchObject({
        action: `tool:${tool}`,
        level: 'notify',
        matched_rules: [{ rule_index: 2, legacy_tool_action: true }],
      })
    }
    // 没有旧名规则时，显式规则照常放行各自的工具。
    const plain = await load([rule('dev', 'delivery.create', 'auto')])
    expect(
      decide(plain.rules, {
        ...request,
        actions: classifyAction({ tool: 'mcp__raindown__task_create' }),
      }).level,
    ).toBe('auto')
  })
})
