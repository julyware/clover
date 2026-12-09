# Changesets 使用说明

本仓库使用 [Changesets](https://github.com/changesets/changesets) 管理发版与版本号升级。所有 `packages/*` 下的子包（含私有包）组成一个固定分组，始终使用同一版本号，一次提交统一升级；对外发布时只发布 `@julyware/clover-server`、`@julyware/clover-ui` 两个包；`@julyware/clover-example` 为私有示例包，不参与发布。

## 相关命令

```bash
pnpm changeset          # 交互式添加变更说明（选择 patch / minor / major）
pnpm version-packages   # 执行 changeset version：统一 bump 所有子包版本 + 更新 CHANGELOG + 同步内部依赖
pnpm login              # 发布前登录 npm（必须用 pnpm login，不要用 npm login）
pnpm release            # 先 version-packages，再发布两个包（会触发各包 prepublishOnly 构建）
pnpm release:flow       # 一键串起以上全部步骤，并打 tag、监听 CI（见第 5 节）
```

## 日常流程

### 1. 代码改动时（每个需要发版的改动）

```bash
pnpm changeset
```

按提示选择：
- `patch`（0.1.0 → 0.1.1）：bug 修复、小改动
- `minor`（0.1.0 → 0.2.0）：新功能（向后兼容）
- `major`（0.1.0 → 1.0.0）：破坏性变更

会在 `.changeset/` 下生成一个 `*.md` 变更说明文件，与代码一起提交（普通 commit）。

### 2. 发版时

```bash
pnpm version-packages
```

- 所有子包统一升级到同一版本号
- 生成/更新各包的 `CHANGELOG.md`
- 同步包间 `workspace:*` 内部依赖版本
- 同步 `Cargo.toml` 的 `[workspace.package] version`，保证 `clover -v` 与 npm 包版本一致

然后手动提交（一次 git commit）：

```bash
git add -A
git commit -m "chore: release vX.Y.Z"
git push
```

> 注意：`pnpm-workspace.yaml`、`pnpm-lock.yaml` 按仓库规则不纳入提交，提交前请排除：
> ```bash
> git restore --staged pnpm-workspace.yaml pnpm-lock.yaml
> ```

### 3. 发布

```bash
pnpm login   # 登录 npm，并在浏览器完成认证
pnpm release
```

> 必须使用 `pnpm login`（不要用 `npm login`）。`npm login` 生成的 token 在账号开启 `auth-and-writes` 2FA 时，发布需要 OTP 校验，`pnpm` 会将其显示为误导性的 `404 Not Found`；`pnpm login` 可直接用于 `pnpm release`。

等价于先执行 `pnpm version-packages`，再对两个发布包执行 publish（publish 时会先跑各包的 `prepublishOnly` 构建）。

### 4. 发布二进制（tag）

npm 包发布完成后，在同一个版本提交上按需打 tag：

```bash
# CLI：5 个平台的 npm 二进制
git tag clover-cli-vX.Y.Z
git push origin clover-cli-vX.Y.Z

# 桌面端：GitHub Releases 安装包
git tag clover-desktop-vX.Y.Z
git push origin clover-desktop-vX.Y.Z
```

- CLI tag 由 `.github/workflows/publish-clover-cli.yml` 构建并发布 npm；
- 桌面端 tag 由 `.github/workflows/release-desktop.yml` 构建 4 个平台并创建
  **draft** GitHub Release，确认后手动 Publish；
- 两个 tag 都必须指向包含版本 bump 的提交，且 tag 里的版本要与对应
  `package.json` 一致。

### 5. 一键发版（`pnpm release:flow`）

第 1–4 步可以用 `scripts/release-flow.mjs` 串起来。前提：在 `main` 上、工作区干净、
已 `pnpm login`、`gh` 已登录且有 push 权限。

```bash
pnpm release:flow
```

| 步骤 | 内容 |
| --- | --- |
| Preflight | 分支、工作区、`gh`/npm 登录、workflow 是否在 HEAD 上 |
| Changeset | 复用已有 changeset，或交互式运行 `pnpm changeset`；`--bump` 时直接生成（新文件单独提交） |
| Version bump | `pnpm version-packages`，并校验所有 `@julyware/*` 与 Cargo 版本一致 |
| Release commit | 只暂存 `package.json` / `CHANGELOG.md` / `Cargo.toml` / `Cargo.lock`，bot 身份提交 |
| Push | `git push origin main` |
| npm publish | `pnpm release` 发布两个 JS 包（`--skip-npm` 跳过） |
| Tags | 按目标打并推送 `clover-cli-vX.Y.Z` / `clover-desktop-vX.Y.Z` |
| CI | 并行 `gh run watch` 两个 workflow，任一失败即退出非零 |
| Verify | 轮询 npm dist-tags，列出 draft Release 产物；可选发布 |

常用参数：

```bash
pnpm release:flow                       # 两个 tag 都发
pnpm release:flow --cli                 # 只发 clover-cli-v*
pnpm release:flow --desktop             # 只发 clover-desktop-v*
pnpm release:flow --bump minor --summary "..."
pnpm release:flow --yes                 # 跳过确认（无人值守）
pnpm release:flow --resume --yes        # 失败后从 push 继续（已完成的步骤自动跳过）
pnpm release:flow --offline             # 跳过 fetch，用本地缓存的 origin/main（网络不可用）
pnpm release:flow --dry-run             # 只做预检并打印计划，不写任何东西
```

> preflight 会执行 `git fetch origin main`，因此带 passphrase 的 SSH key 需要能弹出终端输入；
> fetch 失败时脚本直接中止，避免用过期 ref 发版（否则会在 `git push` 时才以 non-fast-forward 失败）。

- 桌面端默认停在 **draft**；`--publish-desktop`（或最后一步的交互确认）会把它转正。
- 已存在的 tag：如果远端 tag 已指向 HEAD 则跳过推送，指向其它提交则直接报错，避免误发。
- `--help` 查看全部参数。

## 配置说明（.changeset/config.json）

| 配置项 | 值 | 说明 |
| --- | --- | --- |
| `commit` | `false` | 不自动 commit/tag，由开发者手动提交，便于遵守仓库 commit 规则 |
| `fixed` | `@julyware/*` | 固定分组，所有子包统一版本号，一次发版全部升级 |
| `privatePackages` | `version: true, tag: false` | 私有包也参与版本升级，但不打 tag |
| `access` | `public` | 按公开包发布（npm 需要登录且有权限） |
| `baseBranch` | `main` | 版本比较基准分支 |

## 其他说明

- 所有子包（含私有包）统一版本号同步升级；发布时仅发布 `@julyware/clover-server`、`@julyware/clover-ui` 两个包；`@julyware/clover-example` 为私有示例包，不发布。
- 二进制产物走 tag：`clover-cli-vX.Y.Z`（npm）与 `clover-desktop-vX.Y.Z`（GitHub Releases），见上一节。
- 若某个改动不需要发版，可运行 `pnpm changeset add --empty` 生成空 changeset 跳过该包。
