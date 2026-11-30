# 启动器：主界面 / 角色 / 世界

2026-11-28 起。借用 Terraria 的交互结构（不照搬它的外观）：**角色和世界分开存放，进入时组合**。画风按 `CL/design/STYLE.md`：页面主体是纸面，角色卡用箱庭的浅蓝玻璃网格。

## 用法

- 便携版双击 `CharacterCompanion.cmd`（不带参数）→ 打开启动器窗口（Electron，找不到时退回浏览器）。
- 主界面：**继续**（上次的角色 + 世界，一键进入；正在运行时显示“回到”）、开始 · 选角色、世界一览、模型设置、退出启动器。
- 流程：开始 → 选角色（单击选中，双击下一步）→ 选世界（单击选中，双击进入）。`Enter` 确认，`Esc` 返回。
- 世界卡片列出需求检查：✖ 是必需项（未通过不能进入，旁边有“去设置”）；! 是提示项（例如没检测到读取模组，仍可进入）。
- 进入后，浮窗托盘菜单有「返回主界面…」。关闭启动器不会停止鲸鲸；要停止就在主界面点「离开当前世界」（浮窗、relay 和内核一起停）。
- `CharacterCompanion.cmd start` 或带参数（如 `-Demo`）时，保留旧的直接启动。
- 源码检出：`node pet/launcher-app.mjs`（`--browser` 用浏览器，`--no-window` 只打印地址）。它和设置页一样，按安装版路径（`%LOCALAPPDATA%\CharacterCompanion`）运行 `start.ps1 -Installed`。

## 清单

| 文件 | 内容 |
| --- | --- |
| `characters/<id>/character.json` | `schema`、`id`（与目录同名）、`name`、`tagline`、`portrait`（仓库内 PNG）、`kernelCharacterId`、`memoryScope` |
| `worlds/<id>/world.manifest.json` | `schema`、`id`、`name`、`kind`（`game-companion` / `desktop`）、`summary`、`characters`（`*` 表示都可进）、`requires`、`env`、`settings`（可选） |

- `requires` 可选：`model-config`、`overlay-window`（必需项），`game-reader`（提示项）。新增检查项要改 `pet/launcher/checks.mjs`。
- `env` 只允许 `JINGJING_*` 变量（`JINGJING_WORLD_TOKEN` 除外），值里只能用 `${installDir}` 占位。进入前会清掉所有世界声明过的变量，再设置当前世界的值，避免串世界。
- `settings` 是玩家可改的世界设置，目前只有开关（`type: "toggle"`），每项含 `id`、`label`、`description`、`experimental`、`default`、`env`。开时把 `env` 设为 `1`，关时不设置；`env` 同样只能是 `JINGJING_*`，也不能和 `env` 字段重名。最多 8 项。
- 无效清单不会出现在列表里，页脚显示“N 个清单文件无效”。

## 世界设置

- 「世界一览」和选世界页的卡片下方有“「世界名」设置”面板，勾选后立即保存到 `state.json` 的 `settings.<worldId>`。
- 设置在下次进入该世界时生效。如果这个世界正在运行，面板会提示“还在用旧设置”。之后点「进入世界」或主界面的「回到」，会重启浮窗和 relay（保留内核）来应用新设置。设置没变时不会重启。
- `state.json` 的 `active.settings` 记录当前运行的世界是用哪组设置进入的。

### 深空当铺：允许鲸鲸直接买卖（实验性功能，默认关）

打开后设置 `JINGJING_GAME_ACTIONS=1`，relay 会启用交易员（`pet/game-actions.mjs`），需要读取模组 1.5.0 及以上：

- 来客要卖、谈判桌（内柜台）上恰好只有一件他的货时，鲸鲸会判断要不要按平板价格买下。来客要买、桌上恰好只有一件你放上去的货时，鲸鲸会判断要不要卖给他。同一笔单子要在桌上停留 3 秒不变才开始判断，每笔只判断一次。
- 判断用模型设置里配置的模型，只回答成交或放过，不还价、不送客。演示模式下一律放过。
- 执行走游戏平板“成交”按钮的同一条路径，买入前会先检查现金和游戏自己的条件。货还在外柜台时不会成交，需要先拖上谈判桌。如果超出来客预算，游戏需要弹窗确认，这种情况一律不成交。
- 每笔判断记进事件日志（`type: "trade"`）。`GET /api/game/trades` 返回最近 20 笔记录。
- 手动测试：`POST /api/game/action`，请求体为 `{"action":"buy|sell|dismiss","itemId":"可选"}`，只在开关打开时可用。

## 运行规则

- 同一时间只运行一个世界（浮窗和 relay 端口是共用的）。
- 切换世界：停掉浮窗和 relay（`stop.ps1 -Installed`），**保留 CL 内核**，再带新世界的变量启动。记忆跟着角色走。
- 离开世界：`stop.ps1 -Installed -IncludeCl`，全部停掉。
- 自动换端口：重新启动时先试默认端口（relay 8790、内核 8787、控制台 8788），只要有一个被占用，就依次试 8800/8801/8802、8810/8811/8812……直到 8890 那一组，三个都空闲才用（避开 8791 语音和 8795–8799 dsh 浮窗）。选好后通过 `PORT`、`CHARACTERLIFE_PORT`、`CHARACTERLIFE_CONSOLE_PORT` 传给 `start.ps1 -Installed`，并记进 `state.json` 的 `ports`；切换世界沿用同一组端口，离开后清空。页脚会显示“端口 88xx”。
- 判断鲸鲸是否在运行：用记录的端口（没有记录时用 8790）请求 `/api/status`，只有带 `cl.connected` 的回应才算，别的服务占着这个端口不会被误判。
- 已知限制：设置页（`config-app.mjs`）的“启动/运行中”仍按 8790 判断，`CharacterCompanion.cmd start` 的直接启动也不换端口。
- 启动器之外启动的鲸鲸视为“世界未知”，从启动器进入时会先停再启。
- 状态在 `%LOCALAPPDATA%\CharacterCompanion\launcher\state.json`（`last` 上次组合、`active` 当前世界）。

## 首批世界

| 世界 | 说明 |
| --- | --- |
| `probably-stolen` 深空当铺陪玩 | 原来的默认行为 |
| `desktop` 桌面闲聊 | 把游戏状态路径指向一个不存在的文件，鲸鲸不接游戏 |

## 分期

| 期 | 内容 | 状态 |
| --- | --- | --- |
| P0 | 清单格式 | 完成 |
| P1 | 主界面 + 一键继续 + 选角色/选世界 + 需求检查 + 托盘返回 | 完成；11-28 本机实测进入、切换、继续、离开均通过；默认端口被占时自动换到 8800 组也已实测 |
| P1.5 | 世界设置 + 深空当铺“允许鲸鲸直接买卖”实验开关 | 11-28 验证启动器与单元测试。11-30 在游戏 1.00-REV16 新档用固定接受决策验证了桥接 1.5.0 买入线缆、卖出绷带、送客和拒绝失效报价。 |
| P2 | 新建角色（人设模板 → 外观 → 声音；改人设必须升版本并 `migrateTemplate`） | 未开始；内核目前只绑定鲸鲸 |
| P3 | 小镇箱庭（CharacterLife-World）、QQ 群接入为世界 | 未开始 |
| P4 | 内核记忆分层：角色层跨世界，世界层留在世界；升格规则 | 未开始；改内核前先请 Codex 审查 |
