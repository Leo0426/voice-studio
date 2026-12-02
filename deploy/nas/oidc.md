# NAS 统一登录

[Voice Studio 账号中心](https://voice-studio.heyonepiece.com/account.html)使用 Keycloak 登录。Keycloak 的 `personal` realm 管理用户名、密码、MFA 和 Voice Studio 的访问角色。Voice Studio 使用 `(issuer, sub)` 识别登录者，内部 UUID 用于记录个人任务、声音及审计。账号页支持简体中文和英文，登录请求把语言偏好传给 Keycloak，登录后采用 Keycloak 返回的个人语言。

## NAS 配置

在生产发行目录以现有 `voice-studio` Compose 项目名合并 `compose.yaml` 和 `compose.oidc.yaml`。继续挂载 `/volume1/docker/voice-studio/data`。应用回环监听 14003，现有共享 frpc 和 Caddy 提供公网 HTTPS。在发行目录的受限 `runtime-domain.env` 加入以下非密钥配置。客户端密钥内容只读挂载到容器，文件所在 NAS 目录由 root 控制，文件仅允许容器 UID 1000 读取。

```dotenv
VOICE_STUDIO_OIDC_ISSUER=https://voice-studio.heyonepiece.com/sso/realms/personal
VOICE_STUDIO_OIDC_SECRET_FILE=/volume1/docker/auth-center/deploy/ds920/secrets/voice-studio-client
```

Auth Center 客户端 ID 为 `voice-web`，精确回调地址为 `https://voice-studio.heyonepiece.com/api/auth/oidc/callback`。从发行目录执行以下命令，生产构建可用 `VOICE_STUDIO_BASE_IMAGE` 构建参数固定已验证且包含 FFmpeg 与 Python 的 NAS 运行镜像。DS920 当前需要为 Docker 构建设置 `DOCKER_BUILDKIT=0`。

```sh
docker compose -p voice-studio --env-file runtime-domain.env \
  -f deploy/nas/compose.yaml -f deploy/nas/compose.oidc.yaml config --quiet
docker compose -p voice-studio --env-file runtime-domain.env \
  -f deploy/nas/compose.yaml -f deploy/nas/compose.oidc.yaml up -d --no-deps --wait app
```

## 授权和数据迁移

- 在 Keycloak 的 `personal` realm 为用户授予 `voice-web` 的 `login` 角色。首次成功登录自动建立该身份的 Voice Studio 记录。同一个主体再次登录继续使用原来的记录。
- `voice-web/admin` 授予 Voice Studio 管理权限，`voice-web/auditor` 授予审计查看权限。只有 `login` 时使用成员权限。当会话达到 60 秒复核间隔时，下一个受保护请求会刷新并验证 Keycloak 令牌。撤权、降权、账号停用或 Keycloak 会话失效时须重新登录。刷新凭据仅保存在内存，应用重启后须重新登录。Keycloak 暂不可用时，需要复核的请求返回 503。
- 若要保留某个用户的旧任务和声音，需先确认两边身份归属，再用旧 UUID 明确登记。用户名或邮箱相同不会自动关联。选择新账号时，旧数据仍保存在原 UUID 下。

```sh
docker exec voice-studio-app-1 node scripts/oidc-accounts.mjs bind <keycloak-sub> <voice-studio-user-id>
docker exec voice-studio-app-1 node scripts/oidc-accounts.mjs list
```

## 备份和回滚

发布前用 SQLite 在线备份接口备份 `access.sqlite`，运行 `PRAGMA integrity_check`，并保护该备份和旧发行目录配置。回退整个应用时，从旧发行目录用原环境和镜像重建原 `voice-studio` 项目中的 `app`，保持所挂载的数据目录。账号库新增的 OIDC 记录与旧版本存储兼容。回退前撤销现有 OIDC 会话，避免旧版本从历史本地角色解释这些会话。只在数据损坏时按事故处理步骤恢复 SQLite 备份，以保留切换后产生的数据。

## 生产验收记录

2026-11-29 发布 `voice-studio-nas:oidc-30977e4`，保留旧镜像 `voice-studio-nas:studio-be07df77d5bf`。切换前生成并校验在线备份 `/volume1/docker/voice-studio/data/backups/pre-oidc.JLVjDv/access.sqlite`。在隔离容器中确认生产新镜像的 issuer、回调和 PKCE，随后用旧镜像读取经过迁移的备份副本。切换后对照生产账号、角色、审计、声音和任务历史表，发布前的记录均保留，SQLite 完整性及外键检查通过。

用两个独立浏览器会话验证密码登录、Keycloak 回调、授权与绑定、历史及附件访问和解绑。绑定前，同名 Keycloak 身份仍被拒绝。真实用户仍使用原权限和账号 ID。测试身份及测试任务已从两端清理，当前无正式用户绑定。

统一运维入口为 DS920 的 `/volume1/docker/auth-center/deploy/ds920/admin.sh`。使用 `app-role inspect EMAIL voice-web` 查看直接和有效角色，用 `app-role grant|revoke EMAIL voice-web ROLE SUBJECT` 调整已核实用户。此版本要求中心把 `email_verified` 同时写入 ID token 和 access token，刷新时也检查绑定的 subject。
