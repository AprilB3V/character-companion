# 鲸鲸游戏世界接口

面向 Probably Stolen 0.46（游戏版本号 `0.46D`；模组列表比对版本时会去掉末尾字母，所以 manifest 写 `0.46`）。使用游戏内置 `IMod` 加载器，无需修改原版 DLL。每两秒在 Unity 主线程读取一次并原子写入 `%LOCALAPPDATA%\CharacterCompanion\probably-stolen\state.json`（1.2.0 起；与安装位置无关，工坊订阅也能用。1.1 写在游戏 `Mods/JingjingWorldBridge/` 下，浮窗两处都会找，读最近写入的那份）。

以读取为主（1.5.0 的交易指令见下文）。读取资金、存档槽、周目 ID，以及玩家拥有的物品名称、标识、数量、库存位置。覆盖主库存、柜台、后仓、展示柜、暗仓、文件区、播放器、自动贩卖设备、雇员库存和外出口袋；递归读取容器内容，排除顾客未成交物品、已售区、垃圾区和查看界面的虚拟物品。同时记录游戏写入对话记录的每句完整台词（柜台与电话，最多保留 40 句，单句截断到 180 字），说话人取自游戏显示的名字，店主自己的台词标为 player。1.3.0 起读取柜台物品的鉴定结果：游戏自己算出的标称成色与实际成色是否一致（ItemFeature 的 fake/real condition，游戏标为隐藏的标称不读），以及报价方是客人（client_offer）还是店主（player_offer）。不读取隐藏估价，不修改存档。

1.4.0 起新增以下读取，全部只读，任何一项失败只会把该项置空，不影响库存快照：

- `scene`：玩家所在位置，取值为 `store`、`map`、`end_of_day` 或夜间地点的 Id。夜间地点还会带上游戏自己记录的访问次数。
- `health`：伤势值、伤情是否稳定、是否今晚刚受伤、是否重伤。重伤按游戏的阈值判断（伤势大于 5）。
- `difficulty`：当前难度、零售加价等规则数值，以及游戏自己生成的规则说明（本地化文本）。
- `scavLeft`：今晚剩余的拾荒次数。
- 来客带 `visit` 编号：每换一个来客实例就加一，同一个人再来也算新的一次。台词同样带上来访编号、来客名字和当时所在位置。
- 事件日志新增以下几类：
    - `scav_loot`：拾荒所得，包括物品、数量和单件估值；
    - `scav_injury`：拾荒受伤；
    - `bargain`：议价，包括打折、加价、勒索、威胁，以及游戏掷骰后对方是否接受；
    - `night_log`：晨报，在游戏清空之前读取。

这些全部通过 Harmony 的后置钩子（议价另加前置钩子）读取，不改变游戏结果。

1.5.1 为快照加入 `tradeProtocol: 2`。在同一命令执行期间，模组将唯一且匹配的账务回调与命令编号、游戏局及最终回执关联。普通游戏操作只标明来自桥接命令之外；旧快照缺少经手人时保留未知。

1.5.0 起新增读取：来客的 `client.intent`（从来客角度：`buy` 来买、`sell` 来卖、`sell_and_buy`，其他意图用游戏枚举名的小写）和 `client.businessComplete`；柜台物品的 `offer`，即谈判平板上显示的价格。

1.5.0 起新增**实验性的交易指令**，默认不会触发。模组每 0.25 秒检查一次 `state.json` 同目录下有没有 `command.json`。只有角色伴侣在启动器里打开“允许鲸鲸直接买卖”后，才会写这个文件。

- 指令带 `id`、`action`（`buy` / `sell` / `dismiss`）、`issuedAt`（毫秒）和最近快照的 `client.visitKey`（写入 `visitKey`）。买卖还须带目标物品的 `quoteId`，可附 `itemId`；自动交易会设置 `requireSingle: true`。换存档、换来客、换货、改价或数量变动都会使原指令失效。多件同款合计的库存行没有可执行的报价。模组读入并删除文件后才执行，超过 15 秒的旧指令会被拒绝。
- `buy`：来客要卖时，买下谈判桌上他的货（内柜台，不含外柜台）。`sell`：来客要买时，把谈判桌上店主的货卖给他。两者都走游戏平板“成交”按钮的同一条路径（`NegociationUIManager.BuyItem` / `TrySellItem`），执行前先过游戏自己的 `CanBuyItemFromTable` / `CanSellItemFromTable(false)` 检查。如果超出来客预算，游戏需要弹窗确认，这种情况直接拒绝，不会打开弹窗。
- `dismiss`：用游戏自己的 `TryPlayerDismissCurrentClient` 送客，前提是这位来客允许被送走。
- 不在店里、正在逮捕或枪战、来客生意已做完、现金不够、桌上有多件同类货却没指明 `itemId` 时，一律拒绝。
- 结果写进 `command-result.json`：`{id, action, itemId, itemName, ok, reason, price, cashBefore, cashAfter, at}`。`reason` 的取值见 `pet/game-actions.mjs` 的 `REASON_LABELS`。
- 不改存档文件；成交之后由游戏自己存档。

```powershell
# Build and install with the existing .NET Framework compiler and game assemblies.
powershell -NoProfile -File .\build.ps1 -Install
# Run the production collector against minimal game/Unity test doubles.
powershell -NoProfile -File .\test.ps1
```

安装目录为游戏的 `Mods/JingjingWorldBridge`，只部署 DLL 和 manifest。首次使用需在游戏模组菜单审阅并启用 `Jingjing World Bridge`，允许声明的本地文件能力；如游戏提示重启则重启，然后载入存档。不会代替用户确认游戏自带的模组信任提示。

浮窗读取接口：`GET http://127.0.0.1:8790/api/game/state`。未载入、读取失败或超过 15 秒没有新快照时返回 HTTP 503 和 `state: null`。正常时返回 HTTP 200 和完整快照，`connected` 单独表示最近一次 CL 事件投递是否成功。

CL 端配置与事件说明见 [`pet/README.md`](../../pet/README.md)。自动化测试覆盖采集逻辑和文件到 CL 的完整通道；实际游戏载入和游戏内数量对照仍需验证。

## 创意工坊测试包

```powershell
# Build, then stage content + preview + SteamCMD item file under workshop/stage (gitignored). Default visibility: private.
powershell -NoProfile -File .\workshop\prepare.ps1
```

上传需用自己的 Steam 账号手动执行脚本最后打印的 `steamcmd ... +workshop_build_item ...` 命令。首次上传会创建新条目并打印 ID；之后更新带上 `-PublishedFileId <ID>`。改为公开：`-Visibility 0`。

验收步骤：

1. 删除或停用游戏目录 `Mods\JingjingWorldBridge` 里手动安装的旧版（同一 ID，避免重复加载）。
2. 订阅自己的私有条目，等待下载；在游戏模组窗口启用并允许“本地文件”能力，重启后载入存档。
3. 确认 `%LOCALAPPDATA%\CharacterCompanion\probably-stolen\state.json` 每两秒更新，`capturedAt` 递增、资金与游戏一致。
4. 浮窗 `GET http://127.0.0.1:8790/api/game/state` 返回 200。
