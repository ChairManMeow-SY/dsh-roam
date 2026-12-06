# 发布终端漫游插件

当前包名是 `@local/dsh-roam`，`private: true`。它可以直接从本地目录或 GitHub 安装；如果要发布到 npm，必须先改名并去掉 `private`。

## 路径 A：GitHub 发布（不需要改名）

适合先让朋友试用，安装命令是 `dsh plugin add github:<user>/<repo>`。

```bash
cd /data_0/Work/DSH/SyncPlugin
git init
git add .
git commit -m "feat: workspace roaming plugin"
git branch -M main
git remote add origin git@github.com:<user>/dsh-roam.git
git push -u origin main
git tag v0.1.2
git push --tags
```

然后在另一台机器：

```bash
dsh plugin add github:<user>/dsh-roam
```

或者在 DSH 的「插件 → 添加插件」里填 GitHub 仓库地址。

> GitHub 安装不经过 npm，所以 `@local/dsh-roam` 这个包名本身不是问题。若安装器坚持按 npm 包名解析，再走路径 B 改名。

## 路径 B：发布到 npm

### 1. 选一个你拥有的包名

`@local` 不是你拥有的 npm scope，npm 会拒绝发布。可以改成：

- `@<你的 npm 用户名>/dsh-roam`（例如 `@heathcliff/dsh-roam`）
- 或先查一个可用的无 scope 名称：`npm view dsh-roam version`

### 2. 同步改三处名称

包名必须在这三个地方一致，否则面板不会注册或安装失败：

1. `package.json` 的 `"name"`
2. `cordis.patch.yml` 里 `workspace-roam` 行的 `name`
3. `client.js` 第一行 `window.__ModuleLoader__.load({ id: ... })`

`workspace-roam` 这个 **row id 不要改**，这样已保存的 WebDAV 配置和选择仍然能对上。

### 3. 补全 npm 清单

- 删除 `"private": true`
- 增加 `"publishConfig": { "access": "public" }`（scoped 包必须）
- 增加 `author`、`repository`、`homepage`、`bugs`、`keywords`
- 增加 `LICENSE` 文件（MIT）
- 可选：`"engines": { "dsh": ">=0.2.2-0" }`，阻止旧版 DSH 安装
- `files` 已包含 `index.js`、`client.js`、`lib`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`；README/LICENSE 由 npm 自动带上

### 4. 检查打包内容

```bash
npm pack --dry-run
```

确认输出里有 `index.js`、`client.js`、`lib/*`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`，没有 `test/`、没有本机路径、没有账号密码。

### 5. 登录并发布

```bash
npm login
npm publish --access public
npm view @<你的scope>/dsh-roam version
```

### 6. 安装验证

```bash
dsh plugin add @<你的scope>/dsh-roam
```

或者在 DSH 的「插件 → 添加插件」里填包名。发布新版本时先改 `version`，再 `npm publish`。

## 发布前检查

- [ ] 三处包名一致
- [ ] `workspace-roam` row id 未改
- [ ] `private` 已删除
- [ ] `npm pack --dry-run` 内容正确
- [ ] 在干净 profile 里安装并打开侧栏面板，确认图标、标题、描述正常
- [ ] 用测试 WebDAV 账号跑一次 probe / publish / sync
- [ ] 没有把个人 WebDAV 账号、密码、`~/.config` 路径写进仓库

## 注意

- 本机目前安装的是较早构建的 `@local/dsh-roam` 0.1.2；当前源码也是 0.1.2，但包含密码前后空白裁剪修复。发布后本机要加载这段修复，需要重新安装并重启 Harness。
- 如果改成新的包名后又要安装到本机，先移除旧的 `@local/dsh-roam`，避免两个 bundle 同时占用 `workspace-roam` 行。移除前记下连接配置，装好新包后重新填一次。
- 只发布 GitHub 时，不需要改包名；只发布 npm 时才需要。
