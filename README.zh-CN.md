# OMP Workspace Write Guard

**中文** | [English](README.md)

为 Oh My Pi 提供低打扰的工作区写入保护, 行为类似 OpenCode 的 `external_directory` 权限。

## 行为

- 任意位置的读取默认允许, 但显式配置的 `protectedPaths` 或 `protectedFiles` 规则匹配的访问除外。默认不保护任何文件名。
- 当前工作区内的其他直接文件修改默认允许。
- 工作区外的直接修改按 `externalWrites` 策略处理, 默认要求交互确认; 但启用 `temporary.allowAll` 时, `temporary.root` 严格后代的写入除外。
- 对 `/dev/null` 的写入无需确认; 其他设备路径仍按适用策略处理。
- 当前规范化工作区对应的标准 OMP 会话目录 `<agentDir>/sessions/<workspace-bucket>/` 可直接写入, 无需确认。其他工作区 bucket 仍属于外部目录; 显式保护规则仍优先。

- 外部目标通过确认后, 插件只在当前 OMP 进程和当前工作区内记住其真实父目录。后续写入该目录及其子目录不再提示。
- OMP 重启后清空目录授权; 不同工作区之间不共享授权。
- 没有交互 UI 时, 需要确认但尚未授权的外部写入会被拒绝。
- 检查和记录目录前会解析符号链接。
- 启用临时命名空间自动认领且 `mktemp` 使用配置的临时根目录时, Bash 命令可使用 `name=$(mktemp -d)` 创建目录, 并通过 `rm` 或 `rmdir` 精确引用同名变量清理, 无需外部写入确认; 其他变量展开仍属于未经批准的显式目标。
- 若此类清理仍需确认, 批准不会记住临时根目录或其任何后代。

- 新建临时命名空间可按 `temporary` 规则自动获得当前进程的临时所有权。默认允许新建 `/tmp/<name>`; 工具成功创建后, 同一进程和工作区可以修改或删除该命名空间。`mktemp` 成功结果报告了与显式模板匹配的新路径时可以认领该命名空间; `eval` 代码创建命名空间后, 成功结果报告新路径时也可以认领。
- 既有临时命名空间不会被自动认领。临时所有权在 OMP 重启后清空, 也不会跨工作区共享。
- `temporary.allowAll` 默认 `true`, 因此 `temporary.root` 严格后代中既有和新建路径的直接写入会绕过 `externalWrites`; 临时根目录自身仍受保护。显式 `protectedPaths` 和 `protectedFiles` 规则仍优先。
- Bash 自动审批开启时, 插件仍检查命令行中可识别的显式写入目标。
- `git push` 使用独立策略, 默认直接拒绝。
- 任意 LSP `request` 使用独立的 `lspRequests` 策略, 默认放行. 其他受支持文件操作仍按目标路径检查.

## 自定义配置

插件按以下顺序加载 `workspace-write-guard.json`, 后加载的配置覆盖先加载的配置:

1. 插件包内默认配置。
2. 当前 OMP profile 的 agent 配置目录。默认 profile 通常是 `~/.omp/agent/workspace-write-guard.json`。
3. 当前工作区的 `<workspace>/.omp/workspace-write-guard.json`。

### 用户级配置

需要对所有工作区生效的规则写在用户级配置中。默认 OMP profile 可用以下命令直接创建一份完整配置。这个示例由用户主动启用 SSH 和 GnuPG 路径拒绝; 包内默认配置不保护这些路径。

安装或升级插件不会创建或覆盖此文件。配置必须由用户显式执行, 避免插件生命周期操作修改全局访问策略。

```bash
mkdir -p ~/.omp/agent
cat > ~/.omp/agent/workspace-write-guard.json <<'JSON'
{
  "externalWrites": "prompt",
  "lspRequests": "allow",
  "allowPaths": [],
  "protectedPaths": {
    "paths": ["~/.ssh", "~/.gnupg"],
    "policy": "deny"
  },
  "protectedFiles": {
    "names": [],
    "policy": "prompt"
  },
  "temporary": {
    "root": "/tmp",
    "allowOwned": true,
    "allowAll": true
  },
  "sessionDirectory": {
    "allow": true
  },
  "gitPush": "deny"
}
JSON
```

如果 OMP 使用其他 profile 或设置了 `PI_CODING_AGENT_DIR`, 应将文件放到对应 profile 的 agent 配置目录。

### 项目级配置

项目级配置只用于可信工作区。在工作区根目录执行:

```bash
mkdir -p .omp
cat > .omp/workspace-write-guard.json <<'JSON'
{
  "allowPaths": ["../shared-build"],
  "temporary": {
    "allowOwned": false
  }
}
JSON
```

配置文件只需填写需要修改的字段; 未填写字段继承前一层配置。

配置文件必须是严格 JSON, 不是 JSONC 或 YAML。属性名和字符串必须使用双引号; 不允许注释或尾随逗号。

普通字段逐字段覆盖; `allowPaths`、`protectedPaths.paths` 和 `protectedFiles.names` 数组整体替换; `temporary`、`sessionDirectory`、`protectedPaths` 和 `protectedFiles` 按子字段合并。相对路径以当前工作区为基准, `~` 会展开为用户主目录。路径字段 (`allowPaths`、`protectedPaths.paths` 和 `temporary.root`) 会从 OMP 进程环境展开 `$NAME` 和 `${NAME}`。只展开一次; 不支持 `${NAME:-default}` 等 shell 默认值、命令替换、`%NAME%` 或 glob。引用未定义或空值变量属于配置错误。配置在当前 OMP 进程首次执行受保护操作时加载并缓存; 修改配置或其引用的环境变量后需要重启 OMP。

默认配置:

```json
{
  "externalWrites": "prompt",
  "lspRequests": "allow",
  "allowPaths": [],
  "protectedPaths": {
    "paths": [],
    "policy": "deny"
  },
  "protectedFiles": {
    "names": [],
    "policy": "prompt"
  },
  "temporary": {
    "root": "/tmp",
    "allowOwned": true,
    "allowAll": true
  },
  "sessionDirectory": {
    "allow": true
  },
  "gitPush": "deny"
}
```

字段含义:

- `externalWrites`: `"prompt"`, `"deny"`, `"allow"`。控制未被其他规则匹配的外部写入。
- `lspRequests`: `"prompt"`, `"deny"`, `"allow"`. 只控制通用 LSP `request`, 与 `externalWrites` 独立. 默认 `"allow"`, 跳过 guard 的这项确认, 无交互 UI 时也允许. `"prompt"` 每次调用确认, 无交互 UI 时拒绝; `"deny"` 不提示直接拒绝. 已知的重命名和 code action 仍按目标路径检查.
- `allowPaths`: 自动允许写入的目录或文件路径。只允许该路径及其后代。
- `protectedPaths.paths`: 保护显式访问的文件或目录路径。读取匹配该路径及其后代; 写入还匹配可能包含受保护路径的父目录删除或移动操作。优先级高于工作区、`allowPaths` 和会话授权。设置为 `[]` 可关闭路径保护。
- `protectedPaths.policy`: `"prompt"` 或 `"deny"`。`"prompt"` 会为每次匹配的工具调用确认, 无交互 UI 时安全拒绝, 且不会记住批准; 确认框标明受保护路径目标. `"deny"` 直接拒绝且不打开确认框。
- `protectedFiles.names`: 在任意目录中保护显式读写的精确文件名。不允许 glob 或路径分隔符。默认列表为空。
- `protectedFiles.policy`: `"prompt"` 或 `"deny"`。`"prompt"` 会为每次匹配的工具调用确认, 无交互 UI 时安全拒绝, 且不会记住批准; 确认框标明受保护文件目标. `"deny"` 直接拒绝且不打开确认框。

- `temporary.root`: 可自动认领新命名空间的临时根目录。
- `temporary.allowOwned`: 是否启用临时命名空间自动认领。
- `temporary.allowAll`: 允许直接写入 `temporary.root` 下的路径。默认 `true`; 显式保护规则仍优先。
- `sessionDirectory.allow`: 是否允许写入当前工作区对应的标准 OMP 会话目录。默认 `true`; 设置为 `false` 后改按 `externalWrites` 处理。显式保护规则仍优先。

- `gitPush`: `"deny"`, `"prompt"`, `"allow"`。即使设为 `"allow"`, `git -C` 或 `--git-dir` 指向外部仓库时仍会执行外部路径检查。

若想在当前工作区要求确认通用 LSP 请求, 在 `.omp/workspace-write-guard.json` 中加入 `"lspRequests": "prompt"` 并重启 OMP. 使用用户配置可全局覆盖.

例如, 拒绝显式访问密钥及 XDG 配置路径, 交互确认 `.env` 和 `.env.local`, 自动允许一个共享构建目录, 禁用临时目录自动认领, 并让 `git push` 每次确认:

```json
{
  "allowPaths": ["~/shared-build"],
  "protectedPaths": {
    "paths": ["~/.ssh", "$XDG_CONFIG_HOME/shell/private", "./secrets"],
    "policy": "deny"
  },
  "protectedFiles": {
    "names": [".env", ".env.local"],
    "policy": "prompt"
  },
  "temporary": {
    "allowOwned": false
  },
  "gitPush": "prompt"
}
```

项目配置最后加载, 因此可以放宽用户配置。只对可信仓库启用项目级配置; 不可信仓库应使用用户级配置并检查项目中的 `.omp/workspace-write-guard.json`。

配置包含未知字段、非法枚举、空路径或文件名、未定义或空值环境变量、受保护文件名中的路径分隔符或 glob, 或路径字段中的 glob 时, 插件会安全拒绝其保护范围内的操作并返回具体配置错误。不在覆盖范围内的只读工具不受非法配置影响。

## 推荐的低打扰配置

保守配置继续使用 OMP 的普通 `write` 审批模式, 只自动批准 Bash:

```bash
omp config set tools.approvalMode write
omp config set tools.approval '{"bash":"allow"}'
```

这样不会为以下只读命令或项目 runner 额外提示:

```bash
git rev-parse HEAD
just test
npm test
cargo build
```

在可信的本地开发环境中, 常用的低打扰配置为:

```bash
omp config set tools.approvalMode write
omp config set tools.approval '{"bash":"allow","task":"allow","eval":"allow","hub":"allow","browser":"allow"}'
```

- `bash`: shell 命令和项目 runner。
- `task`: 委派给 worker agent 的任务。
- `eval`: 持久化 Python 和 JavaScript kernel。
- `hub`: agent 协调及后台进程控制。
- `browser`: Chromium 自动化。OMP 19.1+ 不再通过 `write(path="xd://browser")` 路由浏览器调用; Bash 激活时, 挂载的 tool command 使用 `browser` 工具自身的审批策略, 而不是外层 `write` 策略。

这些都是可执行工具。`bash`、`eval`、`browser.run`、后台进程和委派 agent 都可能产生无法从显式文件目标中识别的文件系统副作用。只在可信仓库及命令中使用这组配置。与 `yolo` 不同, 未列出的其他可执行工具仍需确认。

### 使用工作区保护的 yolo

对于优先降低提示频率的可信工作区, 可启用 OMP 的 `yolo` 模式, 并保留本插件的策略:

```bash
omp config set tools.approvalMode yolo
```

OMP 会跳过自身的工具和高危命令审批提示, 但本插件仍会按配置对它识别到的显式目标拒绝或提示: `protectedPaths`、`protectedFiles`、外部写入和 `git push`。这样可清理配置的临时根目录后代, 而不会触发 OMP 的 `rm` 高危确认。

这不是沙箱。插件无法证明隐藏在脚本、项目 runner、`eval` 子进程、命令替换、动态展开、alias、函数或未知程序中的文件系统副作用。只有接受这一边界时才使用 `yolo`。

## Marketplace 安装

注册 marketplace 并安装插件:

```bash
omp plugin marketplace add fcying/omp-workspace-write-guard
omp plugin install omp-workspace-write-guard@fcying-omp-plugins
omp config set tools.approvalMode write
omp config set tools.approval '{"bash":"allow"}'
```

统一刷新 marketplace catalog 并升级所有已安装的 marketplace 插件:

```bash
omp plugin marketplace update
omp plugin upgrade
```

`marketplace update` 只刷新 catalog; `plugin upgrade` 才会根据 catalog 中的版本重新安装插件。安装或升级 extension 后需要重启 OMP。

卸载插件:

```bash
omp plugin uninstall omp-workspace-write-guard@fcying-omp-plugins
```

卸载插件后 marketplace 仍保持注册, 其中的其他插件仍可被发现。不再需要该 marketplace 时可以单独移除注册:

```bash
omp plugin marketplace remove fcying-omp-plugins
```

本地开发可以将仓库作为本地 marketplace 注册:

```bash
omp plugin marketplace add /path/to/workspace-write-guard
omp plugin install omp-workspace-write-guard@fcying-omp-plugins
```

当前仓库同时是 `fcying-omp-plugins` marketplace 和插件源码。远程用户通过 GitHub 仓库更新 catalog; 本地 marketplace 直接读取工作树。

## 覆盖的受保护访问

`protectedPaths` 检查传给 `read` 的显式文件路径、`grep` 的非 glob 根路径, 以及下列修改工具。读取匹配受保护路径及其后代; 写入还匹配可能包含受保护路径的父目录删除和移动操作。`protectedFiles` 对相同的显式目标执行精确文件名匹配。匹配前会解析符号链接; 请求路径与真实路径不同时, 确认框会同时显示两者。目录搜索或 glob 搜索不会被展开以发现受保护的后代文件。

## 覆盖的修改路径

插件拦截:

- `write`
- `edit` / `apply_patch`
- `ast_edit`
- `delete`
- `move`
- LSP 修改操作
- 带显式写入目标的常见 Bash 命令

Bash 检查覆盖 shell 输出重定向, `rm`, `rmdir`, `mkdir`, `mktemp`, `touch`, `truncate`, `cp`, `mv`, `install`, `ln`, `chmod`, `chown`, `chgrp`, `tee`, `dd of=`, 原地修改的 `sed` / `perl`, 以及会修改仓库的 Git 命令。比较前会解析结构化 Bash `cwd`, `cd`, Git `-C`, glob, home 路径和符号链接。只有工具结果确认目录已经创建后, 插件才会授予新临时命名空间当前进程的所有权。对于 `mktemp`, 插件仅认领成功结果中报告了完整路径、与显式尾部 `X` 模板匹配的新增一级命名空间。对于 `eval`, 插件仅认领成功结果中报告了完整路径的新增一级命名空间。

`git add` 和 `git commit` 检查实际 Git 目录、共享 worktree 元数据、index 及其 `.lock` 路径和 objects 目录, 不再把整个工作目录当作写入目标. index 涉及软链接时, 同时检查原始路径与解析后路径旁的锁文件. 因此, 受保护的工作树文件不会阻止无关的暂存或提交, 但受保护或位于工作区外的 Git 元数据仍受检查.

guard 使用 `git rev-parse` 查询这些路径, 保留仓库选择选项及命令中可静态识别的 `GIT_*` 环境覆盖, 并在应用常规策略前解析软链接. 探测进程关闭 Git trace 输出, 包括继承的设置, 避免权限检查在审批前写入追踪文件. 该隔离不改变原始命令的设置. 通过支持的 `GIT_TRACE*` 环境变量显式指定的绝对文件路径, 包括继承值, 会单独按常规文件策略检查. 仅写文件描述符的 trace 不增加文件目标; 不支持的 trace 目标按无法解析处理. 不枚举隐藏在 Git 配置中的 trace 目标. 这两个命令的显式 `--work-tree` 路径按读取检查.

元数据探测不重放 `env -u` / `--unset`, `env -i` / `--ignore-environment`, `sudo` 等改变环境的包装器, 而是将对应 Git 操作按无法解析处理. 观察到 `GIT_*` 的 export, unset, 独立赋值, 追加赋值 (`+=`), shell 变量写入或 `source` / `eval` 后, 同一次 Bash 调用余下的 Git 元数据操作也按无法解析处理. 未解析的 shell 复合结构同样使后续元数据探测失效. Git 路径含有被引用或转义的波浪号时按无法解析处理, 不展开成另一个路径. 这一保守状态不会延续到后续工具调用. 简单的字面量命令级赋值和普通 `env` 前缀仍受支持.

无论是元数据查询失败还是静态解析失败, 都保留已配置的 `protectedPaths` 检查: `deny` 直接拒绝, `prompt` 每次确认且无 UI 时拒绝, 即使 `externalWrites` 为 `allow` 也不例外. 否则, 无法解析的目标按 `externalWrites` 处理, 默认确认. 不缓存无法解析目标的目录授权. 其他会修改仓库的 Git 命令仍保守检查工作目录.

`git push` 检测覆盖直接调用、wrapper、`git -C`、Git 全局选项和复合命令。`gitPush: "deny"` 时立即拒绝且不打开确认框; `"prompt"` 时独立确认; `"allow"` 时仍保留仓库路径检查。

普通文件、归档条目、SQLite 行写入和 `file://` URL 按其底层文件路径判断。`conflict://` 写入按当前会话登记的底层冲突文件路径判断。`local://`, `agent://` 和 `proc://` 不做文件路径检查. 本插件也继续排除旧版 `xd://` 目标, 但 OMP 19.1+ 已用 tool command 替代 `xd://` 工具设备路由. 挂载的工具按各自工具名分发, 因此本插件支持的显式文件目标工具仍执行原有检查; 任意工具的副作用仍不在 Bash 解析器覆盖范围内. OMP 19.1+ 使用只读工具文档 scheme `help://` 替代 `xd://<tool>/<topic>`. 读取不会被当作文件目标. 本插件会将 `write(help://...)` 按不透明目标处理, 因此 OMP 拒绝只读写入前, `externalWrites` 可能先弹出确认. 其他已知只读资源 (`artifact://`, `attachment://`, `history://`, `issue://`, `memory://`, `omp://`, `pr://`, `rule://`, `security://`, `skill://`) 不触发外部写入提示; OMP 会拒绝对它们的写入. `cfg://`, `mcp://`, `ssh://`, `vault://` 和未知前缀仍按不透明目标保守处理.

任意 LSP `request` 按 `lspRequests` 处理, 默认放行. 设置为 `"prompt"` 时, 确认显示请求方法, 不再声称已发现外部文件目标, 批准不会被记住. 与旧版本不同, `externalWrites` 不再控制 LSP 请求; 如需确认或拒绝, 显式设置 `lspRequests`.

## 安全边界

本插件用于防止误写, 不是操作系统沙箱。shell 解析器无法证明任意命令的实际副作用。

自动批准 Bash 会信任 `just`, `make`, `npm`, `cargo`, Python 和项目二进制等 runner 或脚本。最终路径没有出现在工具参数中时, 它们可以读取受保护路径或文件, 或写入工作区外。启用 `temporary.allowAll` 时, 指向 `temporary.root` 严格后代的显式写入也会有意绕过 `externalWrites`; 临时根目录自身不在此范围内。命令替换、动态 shell 展开、被 source 的脚本、alias、函数、未知命令、目录搜索和 glob 搜索也有同样限制。临时根目录快照只能识别结果中报告的新命名空间, 不能审计代码的其他副作用。

Git hooks 和 clean filters 可能执行程序并修改受保护文件或工作区外的路径. 元数据查询不执行所请求的 `add` 或 `commit`, 也不执行它们的 hooks 或 filters, 但 guard 无法静态检查实际命令运行时这些程序的副作用.

通过 `proc://` 向进程发送输入可能执行命令并修改工作区外的文件。guard 不检查进程输入的文件系统副作用。

放行通用 LSP 请求意味着信任语言服务器和请求内容. 这类请求可能触发命令或服务端发起的工作区外编辑, 包括受保护文件, 而执行前无法获得完整目标列表. 该选项不放宽其他受支持工具调用的路径检查.

需要强制文件系统边界时, 使用 Bubblewrap、容器或虚拟机。

## 测试

要求 Node.js 22.18 或更高版本:

```bash
npm test
```

测试覆盖受保护路径和文件的提示与拒绝、工作区内外写入、配置覆盖、白名单和受保护路径优先级、临时命名空间所有权、目录授权缓存、符号链接逃逸、AST 和 LSP 修改、Bash 重定向、Git 命令、`cwd` / `cd`, 以及常见文件修改命令。
