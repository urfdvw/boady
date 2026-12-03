# 实施 handoff：文件工作流与权限重设计

**已实施（2026-12-03）：** 与项目工作流 handoff 一起实施完毕，实施中的决定见 `additional_specs.md` D53–D61。本文件保留作记录，行为以 spec 为准。

2026-12-01 · 依据 `Specs/specs.md`（2026-12-02 版）与 `Specs/additional_specs.md` 的 D49（含 2026-12-02 修订：保存与不保存都按文件）、D50

**实施时机：** 等项目工作流设计完成后再实施（主人指示）。届时先把本文件和项目工作流的 spec 一起读一遍，冲突处以较新的 spec 为准；本文件里的代码位置按 2026-12-01 分支状态写成，实施前要重新核对。

**依据的 spec 章节：**「权限」「MCP 工具与前后端分工」「文件工作流」「库管理与 Git 备份」「UI 初步设计」「通信协议」「项目文件结构」「项目工作流 / 连接完成后」。本文件只写怎么改现有代码；spec 是行为的唯一依据。

## 0. 现有代码与新设计的对应

| 新设计 | 现在的代码 | 处理 |
| --- | --- | --- |
| 镜像（板上副本） | 基准文件 `$BOADY_HOME/sync/<project>.json`（`app.get_baseline` / `get_baseline_texts` / `set_baseline`，只存哈希和部分文本）和 `compare_with_device` 的缓冲区 | 合并成完整的镜像：存全部文件内容 |
| 刷新镜像 | `mcp_tools.pull_from_device`（写进 `src/`）、`compare_with_device` 读板子的那一半 | 改为只写镜像 |
| 未保存清单与 diff | `compare_with_device` 的对比部分 | 改为本地 `src/` 对镜像，不读板子 |
| 不保存（discard，即用镜像覆盖本地） | `pull_from_device(paths=…)`（部分拉取） | 改为从镜像复制或删除，不读板子；大小写和链接检查（D41、`sync._through_link`、`case_alias`）照旧用在本地 `src/` 上 |
| 保存 | `mcp_tools.push_to_device` + 前端 `fs.plan` / `fs.apply` | 写入计划由镜像算出，只发 `fs.apply` |
| 用户操作的审批 | `app.confirm` → `permission_request kind:"confirm"`（`pull_overwrites`） | 删除 |

## 1. 后端

### 1.1 镜像：新模块 `src/backend/boady/mirror.py`

- **存储：** `$BOADY_HOME/mirrors/<project_id>/`，内容寻址：
  - `blobs/<sha256>` 存文件内容；
  - `meta.json` 记录 `{board_uid, time, complete, files: {板上路径: sha256}}`。
  - 不把板上路径直接当主机文件名，所以板上只差大小写或 NFC/NFD 写法的两个文件、链接、目录与文件互换（review 5、6、9、13、14）在镜像里都不会出问题；这些检查只在写进本地 `src/` 时做。
  - 写 `meta.json` 用原子替换（`util.write_json`）；没有被引用的 blob 在下次替换时清理。
  - 取代 `$BOADY_HOME/sync/<project>.json`。
  - 迁移：旧基准文件直接丢弃，下次连接时整盘读入。
  - 删除项目时一并删除镜像目录。
  - 路径加到 `config.Paths`。
- **函数：**
  - `replace_all(files)`：刷新时整盘替换。
  - `apply_written(written, deleted)`：保存成功后更新。
  - `status(local_src)`：返回 `[{path, status: local_only|board_only|modified}]`，排除 `sync.excluded()` 匹配的文件和根目录的 `boot_out.txt`。
  - `diff(local_src, path)`：用 difflib 生成 unified diff，`a/` 是镜像，`b/` 是本地；二进制文件只返回一行"有差异"。
  - `discard(local_src, paths)`：按文件用镜像覆盖本地——板上有的写进本地，仅本地有的从本地删除。
  - `boot_out()`：返回镜像里的 `boot_out.txt` 内容。
- **复用 `sync.py`：**
  - `excluded`、`mirror_files`、`snapshot`、`manifest`、`sha256`、`mirror_src`（D35 的 `src` 链接检查）；
  - `case_insensitive`、`normalization_insensitive`、`case_collisions`、`case_alias`、`_through_link`。
  - `discard` 写入本地时沿用部分拉取现有的全部保护（大小写、NFC/NFD、链接、目录与文件互换）。

### 1.2 MCP 工具：`src/backend/boady/mcp_tools.py`

- **`sync_to_device {paths?}`（保存，按文件；不给 paths 即全部未保存文件）：**
  - 改写 `push_to_device`：在所选文件里，写入清单 = 本地有且与镜像哈希不同的；删除清单 = 只在镜像中的，排除 `boot_out.txt`。
  - 只发 `fs.apply`；成功后调用 `mirror.apply_written`。
  - 保留现有行为：返回保存前的 REPL 游标、`restarted`、`_check_board` / `_bound`。
- **`refresh_from_device`：**
  - 取代 `sync_from_device` 的全盘拉取和 `compare_with_device` 读板子的部分：发 `fs.read_all`，结果交给 `mirror.replace_all`。
  - 返回未保存清单的摘要和"是否停过程序"，后者沿用 `_read_channel`。
- **`device_diff {path?}`：** 取代 `compare_with_device` 的对比部分，不读板子。
- **`discard_changes {paths?}`（不保存，按文件；不给 paths 即全部）：** 取代 `sync_from_device(paths=…)`，调用 `mirror.discard`。
- **删除：**
  - `_dirty_src`、`_ignored_src` 和三处 `ctx.confirm("pull_overwrites", …)`；
  - `ToolContext.confirm`。
- **保留：** `install_library`、`list_libraries`、`read_repl`、`write_repl`、`read_data`、`write_data`。
- **识别调用：** 仍只开放 `read_repl` / `write_repl`（`build_server(..., only=…, check_board=False)`）。

### 1.3 `src/backend/boady/app.py`

- **`project_ready`：** 识别、绑定之后调用 `refresh_from_device` 的实现，不再拉进 `src/`，改发通知 `mirror_refreshed: {json}`。
- **删除：**
  - `confirm()`；
  - action `git.reset_file`、`git.reset_all`、`git.commit`、`git.push`、`device.pull`、`device.push`；
  - `get_baseline*` / `set_baseline`（由 `mirror.py` 取代）。
- **新增 action：**
  - `board.save {paths?}`、`board.discard {paths?}`、`board.refresh`、`board.diff {path}`；
  - `file.create {path}`、`file.delete {path}`、`file.rename {from, to}`：放在 `files.py`，沿用 `files.resolve` / `files.entry`；
  - `git.pull`、`git.commit_push {message?}`、`git.publish`（即原 `git.create_remote`）；
  - `project.set_permission {level}`。
  - 以上都加进 `_PROJECT_SCOPED`，沿用 review 13 的"写入要带项目"规则。
- **`snapshot()`：**
  - 新增 `board: {status, mirror_time, stale, complete}`；
  - `project` 带上 `permission_level`。
- **`on_synced`：** 改为记录保存的摘要，镜像时间从 `meta.json` 取。

### 1.4 文件监听：新模块 `src/backend/boady/watcher.py`

- **方式：** 每 0.5 秒用 `os.scandir` 递归扫描项目根目录，跳过 `.git` 和链接，比较 `(mtime_ns, size)`。不用 watchfiles，因为它在 Termux 上需要 Rust 编译。
- **事件：** 发 `{"type": "files.changed", "project": <id>, "paths": [...]}`，然后 `push_state()`。带项目 id，前端丢弃不属于当前项目的事件（沿用 review 13 的规则）。
- **生命周期：** 打开项目时启动，关闭项目时停止。

### 1.5 权限：`src/backend/boady/permissions.py`

- **`hard_block`（两档相同），只保留"项目以外"的规则：**
  - 文件工具的路径在项目外：拒绝。现在的 `classify` 对此返回 ask，改为在 `hard_block` 里拒绝。
  - 写入 `.git`（`util.in_git_dir`）。
  - Bash 的 `parse_bash` / `parse_command` / `_expands`：串联、替换、隐藏展开。
  - 非 git 程序：现在 circup 是放行的，改为拒绝。
  - git 的全局选项：只放行 `--literal-pathspecs`（D48 选项 B）。
  - `GIT_DENY_OPTS` 列出的选项。
  - `git config` 写入。
  - 参数指向项目外（`_args_leave_root`）。
- **删除：** `CIRCUP_AUTO`、`_circup_*`、`GIT_READONLY` / `GIT_SAFE_OPT_RE` 的"需询问"分支、`MCP_AUTO_ALLOW` / `MCP_ASK`。
- **`classify(tool, level)`：** 只在 `level == "write_protect"` 且 `tool == "mcp__boady__sync_to_device"` 时返回 ask，其余一律 allow。
- **`agent.py` 的 `_can_use_tool`：** 每次调用都从项目表读当前档位，所以切换立即生效；PreToolUse hook 照旧调用 `hard_block` 并写审计日志。
- **`project_table.Project`：** 新增 `permission_level: str = "write_protect"`；旧数据缺这个字段时用默认值。

### 1.6 Git：`src/backend/boady/gitops.py`

所有命令都保留 `--literal-pathspecs`（D48）。

- **`pull`：** `git pull --ff-only --autostash`；不能快进时返回 `pull_not_ff`。
- **`commit_push(message)`：**
  - `add -A` 后 `commit`。
  - message 为空时用一次性 Claude 生成：
    - 新提示词 `src/prompts/tasks/commit_message.md`；
    - 输入 `git diff --cached --stat` 加截断到约 8 KB 的 diff；
    - 不开放任何工具，`setting_sources=[]`，写法参照 `app.classify_clone`。
  - 有远端就 `git push -u origin HEAD`。
  - 返回 `{hash, message, pushed}`。
- **`publish`：** 即 `projects.create_github_remote`。
- **分支：** 保持克隆来的默认分支，不切换。

### 1.7 库：`src/backend/boady/libraries.py`

- CircuitPython：每次调用 circup 都传 `--path <root>/src --cpy-version X --board-id Y`，X 和 Y 从镜像里的 `boot_out.txt` 解析。
  - 已查证 circup 3.2.1 的 `DiskBackend.get_circuitpython_version`：两个覆盖参数都给出时不读 `boot_out.txt`。
  - 从没读过镜像时报错 `no_board_info`。
  - review 6 和 review 18 的 circup 保护（只允许一个 `--path`、不允许网络目标、拒绝 `--stubs`）保留在 `libraries.py` 里。
- MicroPython 的 mip 不变。

### 1.8 提示词：`src/prompts/`

- **`system/common.md`：** 工具和规则两节重写：
  - 代码改在本地 `src/`；`sync_to_device` 就是保存。
  - 保存和不保存都按文件；保存前先用 `device_diff`；要保留板上版本的文件用 `discard_changes`，否则告诉用户会被覆盖或删除。
  - 板上程序写的文件只有 `refresh_from_device` 之后才可见。
  - 两档权限的含义；项目以外的操作会被拒绝。
  - 删掉 `compare_with_device`、`sync_from_device`、"pull 会覆盖"的说明，以及 Bash circup。
- **`system/circuitpython.md`、`system/micropython.md`、`system/rp2040js.md`：** 同步相关的措辞对应改。
- **新增 `tasks/commit_message.md`。**

## 2. 前端：`src/web/src/`

- **`backend.ts`：**
  - `BackendState` 新增 `board`，`ProjectInfo` 新增 `permission_level`；
  - 处理 `files.changed`，用订阅接口按路径分发；
  - 删除 `perm_kind: "confirm"` 的分支。
- **文件标签 `tabs/FilesTab.tsx`（重写）：**
  - 树：本地树加上 `board_only` 的虚拟条目，标记为绿 A、红 D、黄 M，只标 `src/`。合并逻辑抽成纯函数。
  - 每个文件的操作：编辑；diff（`board.diff` + `components/DiffView.tsx`）；未保存的文件有「保存」「不保存」。
  - 未保存的文件可多选（复选框），并有全选；顶部对选中的文件一起「保存」或「不保存」。设备标签的「全部保存」等于全选后保存。
  - 顶部：未保存数量、全选、「保存」「不保存」（作用于选中的文件）、「刷新」、镜像时间，以及过时提示。
  - 新建、删除、重命名。
  - 编辑器停止输入 400 毫秒后自动调用 `file.write`。
  - 收到 `files.changed` 时：
    - 读回的内容等于最后一次写出的，是回声，忽略；
    - 没有还没写出的输入时，替换内容并保持光标；
    - 有还没写出的输入时，以界面为准，后写的一方胜出。
  - 沿用并改造 `state/drafts.ts`（D34 按项目保存草稿）与 review 2 / D35 的"迟到的读结果不覆盖输入"。
  - 去掉手动保存到磁盘的按钮。
  - 关闭页面时，只在还有没写出去的编辑时提醒（D34 的提示保留，含义缩小）；这是防丢数据的提示，不是审批。
- **版本标签 `tabs/VersionTab.tsx`（重写）：**
  - 保留改动列表、diff 和提交历史；保留 review 13 的"diff 结果只给当前选中的文件"。
  - 按钮：有远端时「拉取」；「提交并推送」带说明输入，留空由 Claude 生成，没有远端时显示为「提交」；没有远端时「发布到 GitHub」。
  - 删除还原单个文件和全部还原。
- **对话标签 `tabs/ChatTab.tsx`：** 页头加两档切换；审批卡只剩保存一种。
- **设备标签 `tabs/HardwareTabs.tsx`：** 「刷新镜像」和「全部保存」按钮，显示镜像时间和上次保存的摘要。
- **硬件层 `hw/device.ts`：**
  - 删除 `fs.plan` 分支和 `planSync`；
  - `syncRules.plan` 随之删除，或只留给测试；
  - `fs.read_all` 和 `fs.apply` 不变，MSC 和串口两条通道、模拟器都不变。
- **i18n `i18n/en.json`、`zh.json`：**
  - 删除：`pull_overwrites`、拉取覆盖类通知、reset 类、拉取/同步按钮、"未保存到磁盘"类文案；
  - 新增：保存、不保存、全选、刷新、未保存计数、镜像时间与过时提示、两档名称、拉取、提交并推送、发布、`pull_not_ff`、`no_board_info`、`mirror_refreshed`。

## 3. 要改写的现有测试

- **`src/backend/tests/`：**
  - `test_device_flow.py`：连接后断言镜像被写入、`src/` 不变、没有审批。
  - `test_tools_and_actions.py`：
    - `compare_with_device` 和部分拉取的用例改为 `device_diff` / `discard_changes`；
    - 删除 `pull re-asks` 类用例；
    - git action 改为新的三个。
  - `test_permissions.py`：按两档重写；项目外的路径和非 git 的 Bash 都断言被拒绝。
  - `test_libraries.py`：断言带有 `--cpy-version` 和 `--board-id`；Bash circup 的用例改为拒绝。
  - `test_sync.py`：只保留仍在用的函数。
  - `test_server.py`、`test_agent.py`：权限相关的部分。
- **`src/web/src/`：**
  - `hw/device.test.ts`：删除 plan 相关断言。
  - `hw/emulator/onEmulator.test.ts`：同步流程改为刷新加保存。
  - `backend.test.ts`：去掉 confirm 卡，加 `files.changed`。
  - `tabs/VersionTab.test.tsx`：按新的按钮重写。

## 4. 新增测试

- **pytest：**
  - `mirror.py`：三种状态；diff（文本和二进制）；`discard` 的三种情况（覆盖、删除仅本地有的、写入仅板上有的，含大小写、链接保护）；内容寻址存储能同时存 `A.txt` 与 `a.txt`；`boot_out.txt` 排除；替换与写后更新。
  - 按文件保存：只保存所选文件，其他未保存文件保持未保存。
  - 保存：只发一次 `fs.apply`；写入和删除清单正确；成功后未保存数归零；保存不读板子。
  - 监听器发出 `files.changed`。
  - 权限矩阵：两档 × 文件工具（项目内、项目外）× Bash（git 读、git 写、非 git、串联、危险选项）× 各 MCP 工具；只有写入保护档下的 `sync_to_device` 返回 ask。
  - 切换档位立即生效。
  - 用户的 `board.save` 在写入保护档下也不产生 `permission_request`。
  - `git.pull`：用本地裸仓库测快进和非快进。
  - `git.commit_push`：带说明、空说明（假 Claude）、没有远端三种情况。
  - `git.publish`：没有 gh 时返回清楚的错误。
- **vitest：** 树状态合并；自动写入的防抖和回声判断；i18n 键一致。
- **端到端：**
  - 准备：启动后端后，在 `src/web` 里运行 `npm run e2e:emu`（真实 Claude 加模拟的 Pico，见 CLAUDE.md），再在 headless Chrome 里看界面；远端用本地裸仓库。
  - 流程：
    1. 连接后看红绿标记；
    2. Claude 改文件，界面实时刷新；
    3. 在界面编辑，磁盘随之变化；
    4. 保存后未保存数归零；
    5. 板上程序写文件 → 刷新 → 出现红色 → 对它「不保存」，文件进入本地；多选几个文件一起保存；
    6. 写入保护档下 Claude 保存会出审批卡，全自动档下不会；
    7. 提交并推送，再拉取。

## 5. 人工测试清单（实物板）

改写 `additional_specs.md` 里的"Phase 2 manual test checklist"，与 MicroPython 清单中同步相关的项：
- 连接后文件标签显示红绿、`src/` 不变；
- 同步改为保存，并对比两档；
- 新增板上程序写日志 → 刷新 → 对日志文件「不保存」（写进本地）；多选与全选的保存 / 不保存；
- 删除涉及还原和拉取覆盖确认的步骤。

## 6. 完成标准

- 后端和前端测试全部通过，端到端流程跑通。
- `npm run build` 重新生成 `dist/web` 并提交。
- 更新 README 的用户指南：文件、版本、设备标签和权限两档。
- 实施中做出的决定从 D53 起记入 `additional_specs.md`。
- 本 handoff 实施完成后删除，或在文件开头标注"已实施"。
