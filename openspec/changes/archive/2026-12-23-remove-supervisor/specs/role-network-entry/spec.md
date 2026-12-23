## MODIFIED Requirements

### Requirement: 网络入口只接受角色凭据
网络入口 SHALL 只认 `Authorization: Bearer <角色凭据>`，不接受查询参数、Cookie 或请求体里的凭据。其他调用方 MUST 在读请求体之前被拒（GET 与 POST 都按认证出的身份种类判断）：不带令牌、令牌不认识或已撤销 401 `unauthorized`；使用者令牌（含降级成 AI 身份）、普通绑定令牌、派工令牌 403 `forbidden`；节点令牌 403 `scope_denied`。角色文件不在或类别不符 403 `role_unavailable`；带了别的角色的预期角色头 403 `role_mismatch`；声明别的身份 403 `actor_mismatch`。被拒的请求 MUST 不读请求体、不执行任何工具，绝不以使用者本人或任何非角色身份执行；网络入口 MUST 永远不返回本机会话的 `credential_missing`。

#### Scenario: 拿使用者令牌来连
- **WHEN** 用使用者令牌请求 `POST /v1/mcp`，请求体是合法的 `tools/call`（`task_list`）
- **THEN** 返回 403 `forbidden`，说明是"网络入口只接受角色凭据"；读取的请求体字节数为 0；操作调用次数为 0

#### Scenario: 不带凭据
- **WHEN** 不带 `Authorization` 请求 `POST /v1/mcp`
- **THEN** 返回 401 `unauthorized`；读取的请求体字节数为 0
