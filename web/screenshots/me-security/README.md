# 账户安全卡 + 修改密码验收

**中文**：`/me` 概览页「登录设备」下方的「账户安全」卡与改密对话框，1440 / 390、亮 / 暗。

- `card-*.png`：卡片本身（标题 + 说明 + 修改密码按钮），含 en；
- `dialog-*.png`：三个密码字段的对话框；
- `reveal-*.png`：显示密码后的状态（按钮 `aria-pressed=true`，输入框变 text）；
- `validation-min-*.png` / `validation-mismatch-*.png` / `validation-same-*.png`：
  新密码 <8 位、两次不一致、新旧相同三条规则，错误都挂在对应字段上；
- `success-*.png`：成功 toast（其它设备已下线、当前设备保持登录），对话框关闭；
- `failure-*.png`：旧密码错误（后端 401 + `auth.wrong_password`）留在对话框内，
  页面没有被全局 401 处理器踢回登录页。

`report.json` 里的断言：卡片在登录设备卡下方；卡内不含用户名；三个字段的
`aria-describedby` 指向真实错误文本、`aria-invalid` / `aria-required` 齐全；
校验失败不发请求；提交 payload 恰好 `{old_password, new_password}`；
成功 / 失败 toast 文案；1440 / 390 全程无横向溢出、无未预期的 console 错误。

**English**: The "Account security" card under "Login devices" on `/me`, plus
the change-password dialog, at 1440 / 390 in dark and light.

- `card-*.png`: the card itself (title + factual note + change-password action), en included;
- `dialog-*.png`: the dialog with the three password fields;
- `reveal-*.png`: fields revealed (`aria-pressed=true`, input type becomes text);
- `validation-min-*.png` / `validation-mismatch-*.png` / `validation-same-*.png`:
  the three rules (shorter than 8, confirmation mismatch, new equals old), each error
  attached to its own field;
- `success-*.png`: success toast (other devices signed out, this device stays), dialog closed;
- `failure-*.png`: wrong current password (backend 401 + `auth.wrong_password`) stays
  inside the dialog; the global 401 handler does not bounce the page to `/login`.

Checks in `report.json`: the card follows the login-devices card; no username in it;
every field's `aria-describedby` resolves to the real error text with
`aria-invalid` / `aria-required`; invalid forms send nothing; the payload is exactly
`{old_password, new_password}`; success / failure toast copy; no horizontal overflow
and no unexpected console errors at 1440 / 390.

Generated: 2026-12-01T14:25:43.598Z
Checks: 225/225 passed
