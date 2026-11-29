# NAS 统一登录

登录入口为 [Voice Studio 账号中心](https://voice-studio.heyonepiece.com/account.html)。账号中心保留用户名密码登录。选择「使用统一账号登录」时，服务端通过 Auth Center SDK 检查授权码、PKCE、state、nonce、令牌签名、issuer、客户端和 `voice-web` 的 `login` 角色。应用随后查找受信的 `(issuer, sub)` 绑定并签发原有的 Voice Studio 会话。用户、权限、声音与任务历史继续按原账号 UUID 管理。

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

## 登记与撤回

1. 通过可信的人工流程确认 Keycloak 用户和现有 Voice Studio 用户属于同一人。用 Auth Center 的 NAS 私有管理命令查到准确 Keycloak subject，并给该身份分配 `voice-web/login`。在 Voice Studio 管理员界面的用户资料或受限运维数据库中确认本地账号 UUID。
2. 从 NAS 执行绑定。原账号可以拥有业务角色，也可以没有角色。用户名相同、邮箱相同及首次登录都不会创建绑定。

   ```sh
   docker exec voice-studio-app-1 node scripts/oidc-accounts.mjs bind <keycloak-sub> <voice-studio-user-id>
   docker exec voice-studio-app-1 node scripts/oidc-accounts.mjs list
   ```

3. 立即撤回时，先执行下方解绑命令，再按需撤回 Keycloak 角色。解绑同步撤销该身份在 Voice Studio 的统一登录会话，密码会话仍可使用。Keycloak 角色在每次新登录时检查。应用退出只关闭 Voice Studio 会话，Keycloak 仍可为下一次登录提供现有的统一会话。

   ```sh
   docker exec voice-studio-app-1 node scripts/oidc-accounts.mjs unbind <keycloak-sub>
   ```

## 备份和回滚

发布前用 SQLite 在线备份接口备份 `access.sqlite`，运行 `PRAGMA integrity_check`，并保护该备份和旧发行目录配置。仅关闭统一登录时，用新镜像和基础 Compose 启动，省略统一登录覆盖文件。回退整个应用时，从旧发行目录用原环境和镜像重建原 `voice-studio` 项目中的 `app`，保持所挂载的数据目录。账号库的新增 OIDC 表与旧版本兼容。只在数据损坏时按事故处理步骤恢复 SQLite 备份，以保留切换后产生的数据。

## 生产验收记录

2026-11-29 发布 `voice-studio-nas:oidc-30977e4`，保留旧镜像 `voice-studio-nas:studio-be07df77d5bf`。切换前生成并校验在线备份 `/volume1/docker/voice-studio/data/backups/pre-oidc.JLVjDv/access.sqlite`。在隔离容器中确认生产新镜像的 issuer、回调和 PKCE，随后用旧镜像读取经过迁移的备份副本。切换后对照生产账号、角色、审计、声音和任务历史表，发布前的记录均保留，SQLite 完整性及外键检查通过。

用两个独立浏览器会话验证密码登录、Keycloak 回调、授权与绑定、历史及附件访问和解绑。绑定前，同名 Keycloak 身份仍被拒绝。真实用户仍使用原权限和账号 ID。测试身份及测试任务已从两端清理，当前无正式用户绑定。
