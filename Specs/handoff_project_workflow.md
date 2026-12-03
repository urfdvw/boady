# 实施 handoff：项目工作流与虚拟板子

**已实施（2026-12-03）：** 与文件工作流 handoff 一起实施完毕，实施中的决定见 `additional_specs.md` D53–D61。本文件保留作记录，行为以 spec 为准。

2026-12-03 · 依据 `Specs/specs.md`（2026-12-03 版）与 `Specs/additional_specs.md` 的 D51、D52（含 2026-12-03 修订）

**不迁移、不向后兼容**（主人，2026-12-03）：还没有发布，旧数据（按项目存的模拟器、`$BOADY_HOME/sync/*.json` 基准文件、`boady.json` 的 `board` 字段等）不转换、不保留读取逻辑，相关代码直接删除。

**与文件工作流 handoff 的关系：** 与 `Specs/handoff_files_and_permissions.md` 配套，两份可以一起实施。本文件里的"读入镜像""全部保存 / 全部不保存"都指那份 handoff 实现的功能。代码位置按 2026-12-02 分支状态写成，实施前要重新核对。

**依据的 spec 章节：**「项目工作流」（启动 App、创建项目、虚拟板子、连接板子、连接完成后、中途断开、引导页、初次同步）、「项目类型」「项目文件结构」「前端与 UI 职责 / 运行形态」「设备连接」「UI 初步设计」「通信协议」。

## 0. 现有代码与新设计的对应

| 新设计 | 现在的代码 | 处理 |
| --- | --- | --- |
| 启动 App 先连板子 | `App.tsx` 与 `Backend` 在连上后端后，按 `prefs.last_project` 直接打开上次的项目（`app.authenticate`） | 启动时不再打开项目；第一个界面是连接流程 |
| 板子种类、测试项目 | `boady.json` 的 `board`、`project_table.Project.board`、`projects.read_board` / `write_board`、`app.device_kind` / `emulator_owner` / `board_error` 里的 `board_kind_mismatch` | 全部删除；虚拟板子只是一块板子 |
| 虚拟板子按项目存储 | `hw/emulator/browser.ts` 的 IndexedDB 键 `project:<id>`，以及 `load` / `store` / `resetEmulatorStorage` / `startEmulator(projectId, …)` | 改为按板子 id，另加板子清单（名称、固件、机器 ID、建立时间） |
| 引脚设置按项目 | `hw/emulator/parts.ts` 的 `SavedParts`（localStorage，按项目） | 改为按板子 id |
| 连接入口 | 设备标签里的统一"连接板子"卡片（`tabs/HardwareTabs.tsx` 的 `DeviceTab`，按板子种类决定打开模拟器或串口选择框） | 改为独立的连接流程界面；设备标签只显示状态并提供"断开" |
| 克隆时判断类型、补齐文档 | `projects.clone(…, classify)`、`app.classify_clone`、`projects.fill_missing_docs`、`prompts/tasks/classify_clone.md` | 删除；没有 `boady.json`，或类型与板子运行时不符，就拒绝 |
| 新建时选类型 | `project.create {name, type}`、`Onboarding.tsx` 的类型按钮 | 类型取自板子识别出的运行时；界面去掉类型选择 |
| 绑定与改绑 | `app.project_for_device(explicit)`：打开绑定到别的板子的项目时只给提示（D25） | 从列表打开时改绑到当前板子；"正在创建"的项目绑定当前板子 |
| UF2 校验 | `hw/emulator/browser.ts` 的 `checkFirmware` | 复用于用户上传的 UF2 |

## 1. 后端

- **登录设定：** App 第一次启动时必须完成 Claude 登录，未完成时前端不显示连接界面，只显示登录设定页。
  - 这是把第四阶段的前端登录（spec「Claude 登录」：pty 里的 `claude setup-token`）提前实现。
  - 后端在 `state.auth` 里给出"已登录"判断：有长期 token 文件，或者 CLI 自身已登录。判断 CLI 是否已登录的方法，实施时查证 Claude Code 文档。
  - GitHub 登录不在这道门槛里（克隆私有仓库和发布时才需要）。
- **启动：** `authenticate` 不再按 `prefs.last_project` 打开项目；`prefs.last_project` 删除，或只用于排序列表。
- **板子种类：** 删除 `Project.board`、`read_board` / `write_board`、`device_kind`、`emulator_owner` 与 `board_kind_mismatch` 相关分支。`board_error` 只保留运行时不符和"绑定到别的项目"两种。
- **`project.create {name}`：**
  - 要求已识别出板子；类型取 `bridge.device.runtime`，不在 `PROJECT_TYPES` 里就报错。
  - 生成骨架后绑定当前板子。
  - 不立即读入镜像，先返回"需要初次同步的选择"。
- **`project.clone {url}`：**
  - 要求已识别出板子。
  - 克隆后读 `boady.json`：没有，或类型与板子运行时不符，就删除克隆并报错（`not_a_boady_project`、`type_mismatch`）。
  - 删除 `classify` 参数、`app.classify_clone`、`fill_missing_docs` 和 `tasks/classify_clone.md`。
- **初次同步 `project.initial_sync {direction: "to_local"|"to_board"|"none"}`：**
  - 先读入镜像，再按方向调用文件工作流 handoff 的"全部不保存"或"全部保存"。
  - 只在新建或克隆后接受一次；项目表记一个标志，防止重复。
  - 这是用户操作，不审批（D50）。
- **`project.select {id}`（从列表打开）：** 当前连着板子时，把项目的 `board_uid` 改为这块板子；类型与板子运行时不符时拒绝（`runtime_mismatch`），不改绑。
- **`project_for_device`：**
  - 按「连接完成后」1–6 步重写。
  - "正在创建"指新建或克隆后、绑定前的那个项目。
  - 打开项目后读入镜像（文件工作流 handoff）。
- **断开与重连（连接界面盖住 App，其他一切照旧）：**
  - `on_device_detached` 不关闭项目、不中断 agent 的这一轮，只记下离开的 UID。硬件工具照旧返回"设备未连接"。
  - 再连上的 UID 与之相同 → 撤掉连接界面，继续工作（重新读入镜像）。
  - UID 不同 → 关闭当前项目：沿用 `close_project`，这一轮被中断，未决审批被拒绝；然后按 UID 重新查找。
  - 前端根据 `state.device.attached` 用连接界面盖住 App，标签页状态保留。
- **虚拟板子不做识别：**
  - `device.attached` 带 `virtual: {id, uid, runtime, version, mpy}` 时，后端直接把这些写进 `bridge.device`，跳过 `identify_and_bind` 里的 agent 调用，然后走同样的 `project_for_device`。
  - 真实板子照旧识别。
- **协议：**
  - `device.attached` 的 `usb.emulator` 改为 `virtual: {id, uid, runtime, version, mpy}`；
  - `select_required` 的原因只剩 `unknown_board`、`multiple_projects`、`runtime_mismatch`；
  - 新增 `project.initial_sync`。

## 2. 前端

- **登录设定页（新建 `pages/Login.tsx`）：** 第一次启动、未登录时显示，完成后才进入连接流程。
- **连接流程界面（新建 `pages/Connect.tsx`）：** `App.tsx` 在"后端已连上、已登录、板子未连接"时显示它。启动 App 时整页显示；中途断开时作为遮罩盖住 App，下面的标签页不卸载。
  0. **自动连接：** 启动 App 时，`DeviceManager` 发现已授权的真实板子插着就直接连接（现有的 `autoConnect`），跳过选择。
  1. **选择虚拟或真实板子。**
  2. **虚拟板子列表：**
     - 显示名称、固件、机器 ID、建立时间；
     - 「新建」：填名称，选内置 CircuitPython / MicroPython 或上传 UF2（用 `checkFirmware` 校验，并由用户选它是 CircuitPython 还是 MicroPython）。生成随机机器 ID（8 字节，与现在模拟器的 READ_UNIQUE_ID 一致），首次启动时烧录。
       - 清单里记下 `{uid, runtime, version, mpy}`：内置固件的版本和 `.mpy` 版本按 `public/emulator/firmware/SOURCE.md` 固定写入；用户 UF2 的版本在第一次启动时从 REPL 横幅读出，这是前端解析，不是 agent 识别。
     - 「删除」：确认后删除清单项和 IndexedDB 里的闪存；
     - 「连接」：调用 `startEmulator(boardId, …)`。
  3. **真实板子：** 有已授权的板子插着就直接连接，否则调用现有的 `DeviceManager.requestBoard`。
  4. **真实板子等识别完成：** 显示"正在识别"；虚拟板子没有这一步。MicroPython 到此完成。
  5. **CircuitPython 的文件系统判断：**
     - 前端经 raw REPL 读 `storage.getmount('/').readonly`，这一步并入现有的识别后流程，复用 `hw/cpAccess.ts` 里的探测。
     - 可写：完成。
     - MSC 模式、真实板子：请用户选盘（`DeviceManager.chooseDrive`，沿用 UID 核对）。
     - 选盘失败、跳过，或是虚拟板子：探测 `hasattr(storage, "unsafe_disable_usb_drive")`，有就完成（之后写入走 D20）。
     - 都不行：显示帮助文档页（中英双语，`boot.py` 的写法和硬复位），「重新连接」按钮断开后回到第 1 步。
- **引导页 `pages/Onboarding.tsx`：**
  - 新建只填名称；克隆填地址。
  - 创建完成后弹出初次同步的三个选项。
  - 项目列表的打开即改绑（见后端）。
- **设备标签：** 去掉连接卡片；保留状态、刷新镜像、全部保存，再加「断开」（回到连接界面）。显示"真实 / 虚拟"。
- **模拟器标签：** 显示条件从"测试项目"改为"连着虚拟板子"；`parts.ts` 的存储键改为板子 id。
- **存储：** `browser.ts` 新增板子清单的读写（IndexedDB 新的 store 或键前缀 `board:`）。旧的 `project:<id>` 数据不迁移，相关代码删除（不向后兼容）。
- **i18n：** 新增连接流程、虚拟板子列表、帮助文档、初次同步和新错误码的文案；删除板子种类、测试项目、类型选择相关的文案。

## 3. 提示词

- **`system/common.md`：** 删去 `boady.json` 里的板子种类；提到板子时不区分真实与虚拟。
- **`system/rp2040js.md`：**
  - 改为"连接的是虚拟板子"，不再提测试项目。
  - 由后端在连着虚拟板子时追加，而不是按 `boady.json` 追加：`prompts.system_prompt(project_type, board)` 的第二个参数改为"当前板子是否虚拟"。
  - 切换板子后，系统提示按 review 8 已有的机制重建。
- **`tasks/identify_board.md`：** 不变。
- **`tasks/classify_clone.md`：** 删除。

## 4. 测试

- **要改写的现有测试：**
  - `test_device_flow.py` 中与板子种类、测试项目、自动打开上次项目相关的用例；
  - `test_projects_git.py` 的克隆分类与补齐文档用例，改为拒绝用例；
  - `hw/emulator/browser.test.ts` 与 `persist.test.ts` 的按项目存储；
  - `tabs/EmulatorTab.test.tsx` 的显示条件与设置存储；
  - `backend.test.ts` 中与选择卡片相关的部分。
- **新增 pytest：**
  - 启动 App 不打开项目；
  - 新建取板子运行时；没有识别出板子时新建或克隆被拒绝；
  - 克隆缺 `boady.json`、类型不符都被拒绝；
  - 初次同步三种方向各一次，第二次调用被拒绝；
  - 从列表打开已绑定别的板子的项目会改绑；运行时不符不改绑；
  - 断开后：项目和 agent 这一轮都不受影响；同一 UID 重连继续；不同 UID 关闭项目（中断这一轮、拒绝未决审批）再重新查找。
  - 虚拟板子的 `device.attached` 不触发识别调用（假 Claude 客户端没有被调用）。
  - 未登录时，`state.auth` 给出未登录。
- **新增 vitest：**
  - 虚拟板子的新建（两种内置固件；UF2 校验通过和失败）、删除、清单与闪存按板子 id 存取、两块板子的文件系统互不影响；
  - 连接流程的分支：MPY 直接完成；CPY 可写 / 选盘成功 / 后备切换 / 帮助文档，其中 CPY 在模拟器上覆盖可写和后备切换两条；
  - `App` 在未登录、未连板子、识别中、已连、中途断开（遮罩，标签页保留）五种状态下显示的界面（happy-dom）；
  - 启动时自动连接已授权的真实板子（模拟 `navigator.serial.getPorts`）。
- **端到端：** `npm run e2e:emu` 改为先建虚拟板子（`BOADY_E2E_TYPE` 决定固件）、连接，再新建项目 `e2e-<type>` 并选一个初次同步方向。脚本在 `src/web/scripts/emu-frontend.e2e.ts`，CLAUDE.md 里的说明要同步改。

## 5. 人工测试清单（实物板）

在 `additional_specs.md` 新增"项目工作流"清单：
- 全新安装后第一次启动：先出登录设定，登录前看不到连接界面。
- 启动 App 时插着已授权的真实板子：自动连接；没有时出连接界面。
- 真实 CircuitPython 板子：
  - 已开启串口文件系统；
  - MSC 模式选盘成功；
  - MSC 模式拒绝选盘走后备；
  - CircuitPython 8 老固件出帮助文档，改 `boot.py` 后重新连接成功。
- MicroPython 板子。
- 新建与克隆后的初次同步三种方向。
- 拔线后：连接界面盖住 App，agent 的这一轮继续；重连同一块板子后撤掉遮罩继续；换另一块板子则关闭项目重新开始。
- 两块板子绑定同一项目、一块板子被两个项目绑定的选择。

## 6. 完成标准

- 后端和前端测试全部通过，端到端流程跑通。
- `npm run build` 重新生成 `dist/web` 并提交。
- 更新 README 的用户指南（启动、连接、虚拟板子、创建项目）和 CLAUDE.md 的 e2e 说明。
- 实施中的决定从 D53 起记入 `additional_specs.md`，与文件工作流 handoff 共用编号。
- 实施完成后删除本 handoff，或在开头标注"已实施"。
