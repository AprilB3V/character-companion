# 步 2 屏幕观察 v1 · 负责人验收清单

> 2026-12-06。代码在 `feat/presence`（`4adcd23`），设计见 [screen-observe-v1.md](screen-observe-v1.md)。
> 用**独立测试实例**验收，不碰日常在用的 `_wt-cc-x1` 鲸鲸：测试数据目录 `%LOCALAPPDATA%\Temp\cl-observe-verify`（新建的空白人生“观察验收”，模型配置拷自日常实例），端口 8797/8798/8799。

## 启动 / 停止（PowerShell）

```powershell
$env:CHARACTER_COMPANION_HOME="$env:LOCALAPPDATA\Temp\cl-observe-verify"; $env:PORT='8799'; $env:CHARACTERLIFE_PORT='8797'; $env:CHARACTERLIFE_CONSOLE_PORT='8798'; $env:CL_COMPANION_PACK='<CL>\core\CharacterLife\characters\jingjing'; $env:CL_COMPANION_CHARACTER_ID='jingjing'; $env:CL_COMPANION_TEMPLATE_ID='char_jingjing'; $env:CL_COMPANION_SAVE_ID='<save-id>'; $env:CL_COMPANION_ENTRY='desktop'; $env:CL_COMPANION_NAME='鲸鲸'; powershell -NoProfile -ExecutionPolicy Bypass -File .\pet\start.ps1 -Installed
```

停止：同一个窗口里把最后的 `start.ps1` 换成 `stop.ps1` 再跑一次（停后 Core 若仍占 8797，结束命令行含 `cl-observe-verify` 的 node 进程即可）。

## 清单

**A 隐私闸门**
1. 初始状态：测试鲸鲸托盘 →“屏幕观察”，确认默认是关的，“允许她看截图”也是关的。
2. 首次开启：点开启后应弹出纸面说明卡（看什么、不看什么、截图默认不发、Ctrl+Alt+O 暂停），先点“算了”，确认没有开始观察（小鲸旁没有 👁）；再开一次点“同意”，出现 👁。
3. 黑名单：切到微信/QQ 停 30 秒以上 → 日记“她看到的”只显示“跳过：在聊天”，没有标题；开一个浏览器无痕窗口 → 显示“跳过：无痕浏览”；在任一网页的密码框里点一下 → “跳过：密码输入框”。
4. 脱敏：在记事本里写一行假邮箱、假手机号、长数字，停留 30 秒 → 日志里应是 [邮箱]/[手机]/[数字]。
5. 暂停：按 Ctrl+Alt+O，👁 闭眼，再切几个应用，日志不应新增；再按恢复。托盘“暂停 30 分钟”同理。
6. 删除：在“她看到的”里删一条、清空当天，确认删掉。

**B 分层感知**
7. 正常用电脑 10–15 分钟（写代码/看网页/看视频各几分钟），看日志：换应用后约 20 秒出现一条，类别对不对（coding/browsing/video…），摘要像不像一句人话。
8. 打开“允许她看截图”，播放一段视频停 1 分钟：小鲸 👁 应闪一下（发图那一刻），该条日志标“vision”。“她看到的”页签里看“今天看图 n 次 / 思考 m 次”，应 ≤ 每 10 分钟 1 次。

**C 打扰预算**
9. 在测试实例里聊一句后 2 分钟内她不应主动开口；之后安静用电脑 20 分钟以上，留意她有没有先开口（沉默也是正常结果）。
10. 她先开口时，气泡上有“嗯”“先别说”；点“先别说”后当天同类内容不再提。
11. 全屏游戏或开会（Zoom/腾讯会议）时她不开口；日志照常记录，标为静默。

**整体感受**：开口时机、是否像在看着你、有没有让你觉得被监视。记下来给我。

## 自动测试与已验证

- 合并后相关测试 106/106 通过（observe-* 6 个文件、shell-companion、companion-fullscreen、named-life-host、desktop-relay 集成、companion/companion-desk 浏览器、geometry）。`companion.browser` 的小鱼焦点用例在并发下偶发失败，单跑分支 3/3、基线 2/2 通过，属基线既有不稳定。
- Codex 全量：CX-25 275 项 269 过、CX-26 264 项 259 过；失败项都与基线 `cb2a07f` 同败（`console-management`、`editor-launcher`、`launcher-desktop`、`named-life-roundtrip`，沙箱拒绝 WMI / 起 Electron）。
- 实机（独立实例 8797–8799）：启动正常；默认两个开关都是关、黑名单 21 个进程 + 29 个标题词；未授权请求全部被拒（无令牌/错令牌 401，带 Origin 403，日志与事件流无绑定 409）；未同意时不产生任何观察条目。

## 没验证到的（需要你在清单里实测）

- 同意后的整链路（真实桌面采样 → OCR → 发图 → 她开口）：Claude 未替你点“同意”，没有采集你的真实屏幕。
- UIA 密码框识别、真实桌面 OCR、多屏、缺中文 OCR 语言包时的回退。
- 已知限制：OCR 和截图是**前台窗口所在整块屏幕**，旁边露出的其他窗口也会被读到（已脱敏）；v1 只支持人生存档入口；改观察令牌需整套重启。
