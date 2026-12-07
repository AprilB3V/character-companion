# 把主人在 QQ 的记忆带到桌宠

鲸鲸可以把主人在 QQ 的情景记忆（`episodic`）和用户记忆（`user`）单向导入当前桌宠存档，作为共享笔记。每条副本的标题以 `（QQ）` 开头，带有 `from:qq` 标签。同步只读取指定 QQ 号绑定的 OneBot 实例。群聊旁听本身不写入记忆，关系值、情绪和时间线也不参与同步。

## 安装版配置

在 `%CHARACTER_COMPANION_HOME%\config\.env.video.local` 中加入下列配置，把令牌和主人 QQ 号换成自己的。未设置 `CHARACTER_COMPANION_HOME` 时，文件位于 `%LOCALAPPDATA%\CharacterCompanion\config\.env.video.local`。如果指定过 `CHARACTER_COMPANION_CONFIG`，请编辑它指向的文件。

```dotenv
JINGJING_MEMORY_BRIDGE_URL=http://127.0.0.1:8788
JINGJING_MEMORY_BRIDGE_TOKEN=替换为QQ进程的后台令牌
JINGJING_MEMORY_BRIDGE_QQ=123456789
JINGJING_MEMORY_BRIDGE_INTERVAL_MIN=10
```

QQ 服务及其后台必须在同一台机器运行。令牌取自 **QQ 进程**的 `CHARACTERLIFE_CONSOLE_TOKEN`，或该 Core 的 `data/console-token.txt`；这是管理员令牌，不要贴到聊天里或提交到仓库。桥只发 GET，不直接打开 QQ 存档，也不写 QQ 后台。主人 QQ 号只填数字，默认匿名化与保留原始号码的部署都支持。

地址可省略，默认如上。只允许 HTTP 的 `127.0.0.1`、`localhost` 或 `[::1]`，不跟随重定向。QQ 后台与桌宠后台须使用不同端口；请填 QQ 侧实际端口。

同一桌宠存档请固定使用同一份源库和同一个 QQ 号。Core 的记忆编号只在源实例内唯一。更换来源后，同号记录会跳过导入，源端的同号删除也可能删到旧来源的副本。

重新进入目标鲸鲸的「桌面闲聊」后，启动时先同步一次，之后默认每 10 分钟同步。间隔设为 `0` 时只在启动时同步一次。每次最多导入 50 条，从最早创建的记忆开始。演示模式不启用同步。源码开发时也可通过 PowerShell 设置同名环境变量，示例见 [pet/local.example.ps1](../pet/local.example.ps1)。

每轮只处理后台返回的记忆（最多 2000 条）；未返回不视为删除。QQ 服务未运行、超时或令牌错误时，本轮跳过，不影响桌宠；默认在下个周期重试。若提示「未找到主人 QQ」，请确认该号码已和 QQ 机器人建立绑定，且 QQ 侧 Core 的实例接口支持 `playerId`。

## 删除与关闭

- 在 QQ 端软删除记忆后，下次同步会软删除对应的桌宠副本。
- 在桌宠端删除副本后，同一条源记忆不会再次导入。桌宠上的操作不会改动 QQ 源库。
- 在鲸鲸的命名人生里，QQ 笔记默认仅在桌面可见。主人从桌面显式分享后，同一人生的当铺入口也能使用该条笔记。
- 功能默认关闭。移除桥接令牌或 QQ 号的配置并重启桌宠即可停用，已经导入的副本会保留。
