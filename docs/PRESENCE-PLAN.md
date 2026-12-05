# 鲸鲸“在场感”小企划（feat/presence）

> 起草 2026-12-05。分支 `feat/presence`，worktree `CL/_wt-cc-presence`，基线 `feat/buddy-journal`（含阶段 1b）+ `feat/experience-r1`（自然口吻）。
> 目标：让鲸鲸常驻桌面时“一直在、看得懂、不打扰”。每一步一个可验收增量，验收后再进下一步。

## 顺序

| 步 | 内容 | 要点 | 状态 |
|---|---|---|---|
| 0 | 清欠账 | 自然口吻已试玩（12-05，见下）；1b 点击穿透不单独验收，并入步 1；主动搭话依赖当铺，随当铺插件化后再验收 | 口吻待修（步 0.5） |
| 0.5 | 口吻修正 | ① 伴侣开启 Core 的 `conversationStyle`（与 OneBot 一致）；② 模型与口吻跟 QQ 同配置（Gemini + 默认口吻），自然口吻废弃；③ 低增量输入（“确实”）模型回空时不用“刚才那句我没接住”兜底 | ①② 已做（12-06）；③ 未开 |
| 1 | K 小鱼模式 | 48–64px 小鲸常驻；按像素点击穿透只保留在小鱼模式，完整形态的穿透后续删除；全屏/专注自动缩小；有话先吐泡泡、点开再展开；状态用颜色/小动画；贴边吸附、点穿透。先静态图验证轮廓与画风 | 未开 |
| 2 | 屏幕观察 v1（A+B+C） | A 隐私闸门：应用黑白名单、敏感窗跳过、本地脱敏、一键暂停、“她看到了什么”日志；B 分层感知：窗口标题/进程/OCR/差异检测粗筛，显著变化才调视觉模型；C 打扰预算：全屏/会议/游戏静默，按反馈调频 | 未开 |
| 3 | D 观察→记忆/日记 + F 记忆面板 | 一天的观察压成日记；用户可看、可删 | 未开 |
| 4 | G 回放评测 | 观察日志离线重放，回归人设一致性与搭话质量 | 未开 |
| 5 | E 跨端统一 + 主人后台统一 | 同一记忆与关系状态；主人后台（六语义 + 思维链，`characterlife/console`）作为全 CL 的唯一后台：现在 OneBot 与伴侣各起一个（都默认 8788），改为一个后台汇总所有实例与入口 | 未开 |
| 6 | 动作状态机 → 视频 AIGC + H 语音 | 先定状态与切换清单，首批做“小鲸↔完整形态”过渡；需 alpha 与奶油纸面画风 | 未开 |
| — | I 陪伴工具、J 多角色同屏 | 穿插 | 未开 |
| — | 当铺 | 作为可选扩展插件，不收敛进主线；主动搭话验收随它 | 冻结 |

## 步 0 试玩反馈（12-05，`deepseek-flash`，15 轮）

- 点评用户的话而不是回应：“这话我没法反驳”“那我不演”“你这么说不是矫情，是把话说实了”“你这一句问得跟出远门回来似的”。
- 几乎每句以问句或引导收尾；用户明确说“陪我说说话就够了”后才停两轮。
- 句子偏长（2–4 句），用户多是短句；伴侣没开对话风格学习。
- “确实”触发模型空回复 → 兜底台词“刚才那句我没接住”（`core/_wt-voice-m1/src/conversation/service.ts:171`）。
- 好的地方：记得四天前立绘坏了并主动接回。

## 步 0 验收清单（负责人）

启动：`CL\_wt-cc-presence\CharacterCompanion.cmd`（Core 走 `core/_wt-voice-m1`；与 QQ 同口吻，自然口吻已废弃）。

1. **口吻**：日常闲聊 10 分钟，记下生硬、编造、像客服的句子。
2. **伙伴页 / 1b**：鲸鲸窗口的点击穿透、拖动翻边、右键环、双击摊开日记；换一个自定义角色包再看一遍。
3. **主动搭话**：玩一局当铺 10–15 分钟，OBS **同时录桌面音频**。关注：开口时机、是否打断你、两种提示音能否听到。录完把录像路径给我，我按中转日志 `type: mic`、`data/game-events/`、`data/proactive/` 对照出报告。

## 依赖接入（本 worktree，不入库）

- `vendor/CharacterLife-VideoCohost`：从 `_wt-cc-x1` 本地克隆，检出 `ea30c85`。
- `vendor/CharacterLife-VideoCohost/node_modules/characterlife` → `core/_wt-voice-m1`（联接）。
- `vendor/CharacterLife-VideoCohost/vendor/characterlife` → `core/_wt-voice-m1`（联接；漏接会让 7 个测试文件加载失败）。
- `pet/node_modules` → 主检出 `apps/character-companion/pet/node_modules`（联接）。

## 记录

- 2026-12-05：建分支，合入 experience-r1（`cbb3355`），两处测试文案冲突按自然口吻更新；相关 31 项测试通过。全量回归派 Codex CX-20。
- 2026-12-05：负责人反馈——QQ 后台指主人后台（六语义+思维链）；穿透并入小鱼模式；当铺移出主线。新增步 0.5 口吻修正。
- 2026-12-05：CX-20 全量回归无合并引入的新失败（报告 `apps/team-dev/runs/codex-pool/CX-20-regression.md`）；补嵌套 Core 联接后 9 个未验证文件 35/35 通过；`editor-launcher`（Electron 启动）、`console-management`（QQ 菜单）与基线分支同败。
- 2026-12-05：口吻对比重放（`docs/voice-ab-2026-12-05.md`）：QQ 同配置（Gemini + 非自然口吻 + 风格学习）最好；自然口吻只把最新一句包成【】块，Gemini 会误判用户在套模板。桌面默认改为与 QQ 同口吻；VideoCohost `fd9ea8a` 开启风格学习；实机桌面数据目录放入与 QQ 相同的 `model-settings.json`（Gemini）。
- 2026-12-06：负责人决定废弃自然口吻。Core m1 撤回 `bf66a51`/`551d595`（`a7f7380`，DECISIONS §30），提示词回到 `b6081a8`；伴侣删去 `JINGJING_NATURAL_VOICE` 开关、命名人生的 voice 透传与鲸鲸样句，两项集成测试恢复严格的来源断言。
- 2026-12-06：更正——`fd9ea8a` 只改了 cohost 的 `start-server.ts`，启动器带角色包时走 `pet/desktop-character.mjs`，风格学习此前并未生效（C 组也没用上）；`c09eb53` 补上。DeepSeek 补测（QQ 口吻）：D 无风格学习空回 2/15，D' 有风格学习空回 4/15；空回全部是 deepseek-flash 开推理 + JSON 模式时正文为空白、答案写在推理里（turn 15 整段 JSON 都在 reasoning），推理草稿本身质量不错。下一步先修 DS 空回（重试/关 JSON 模式/从推理中取回），再重测。
