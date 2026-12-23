import { fail, type Result } from '../result.ts'

/**
 * 写入失败时对外的说法（add-reviewed-knowledge D5、D7）：密钥扫描器、提交与钩子的原始诊断可能带着待写原文，
 * 不能进建议、错误、日志与事件。这里把它们换成固定的话，其余错误原样返回。外部调研与知识修改共用这一份。
 */
export interface WriteSubject {
  /** 扫描器出错时说"无法检查<scan>中是否含有密钥"。 */
  scan: string
  /** 提交或写文件出错时说"未能保存<save>"。 */
  save: string
}

export function hideWriteDiagnostics(
  error: Extract<Result<never>, { ok: false }>,
  subject: WriteSubject,
): Result<never> {
  const { kind, code } = error.error
  if (code === 'secret_scan_failed' || code === 'gitleaks_missing')
    return fail(kind, code, `无法检查${subject.scan}中是否含有密钥，请检查 gitleaks 是否可用后重试`)
  if (code.startsWith('git_') || code === 'write_failed')
    return fail(kind, code, `未能保存${subject.save}，请检查知识库的写入权限和提交设置后重试`)
  return error
}
