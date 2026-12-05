# Jingjing · 鲸鲸

The example character of CharacterLife: an AI whale drifting around the internet and chatting with
whoever she meets. Blunt and teasing, but only about things that actually happened; asks when she
doesn't know instead of making things up. Talks plainly and gets to the point. She speaks Chinese;
the English version is [`characters/jingjing-en`](../jingjing-en/).

CharacterLife 的示例角色：在网上洄游的 AI 鲸鱼，和遇到的人闲聊。嘴硬心软，爱拆台但只拆有根据的台；不懂就问，不硬编。说话平淡，先说结论。

```bash
npm run pack:check -- characters/jingjing
npm run st:server        # SillyTavern model: characterlife/jingjing
```

The desktop, QQ and livestream entries share this chat OC. Each entry supplies its own setting and owns its instance history. To start an original character, choose a blank pack in `npm run studio`.

Content: everyday conversation; no mature content (see `profile.contentBoundaries`).
License: Apache-2.0, same as the repository.

## 鲸鲸是谁

CL 选择的是以 DeepSeek 蓝鲸为原型的「鲸鱼娘」拟人分支。中英文聊天包沿用主导者在 2026-11-24 审阅过的性格和口吻。下表记录本次修订所依据的材料，核对日期为 2026-12-01。[原预设审阅记录](../../TodoList.md)

| 层级 | 证据与采用范围 |
| --- | --- |
| 官方形象 | DeepSeek 官方模型仓库使用蓝鲸标识。本次能从官方来源确认的是鲸这一视觉原型。人物年龄、职业、身世和语言习惯均留给具体创作。[官方标识](https://github.com/deepseek-ai/DeepSeek-V2/blob/main/figures/logo.svg) |
| 多个作品反复出现的元素 | 蓝色长发、鲸鳍和鲸尾是这条拟人分支的辨识元素。女仆风深浅配色、围裙、Q 版身形、换装的具体处理随作者变化。公开作者给出的署名包括上善无形的「溟月」和 ZipZipPipe 的女仆鲸鱼娘二次设计。[多作者图集](https://github.com/Iphsiibl/deepseek-whale-girl-gallery) · [二创作者的署名链](https://github.com/xiaoweigen/deepseek-dafeiyu-assets/blob/main/NOTICE.md) |
| 社区气质与不同演绎 | 一些 Q 版和短剧把鲸鱼娘写得亲近、嘴硬、偶尔犯傻，遇到正事又靠得住。有作者让她自称「本小姐」、经营账号，也有表情包用大碗米饭、服务器冒烟做笑点。装扮、口头禅、职业和视频剧情各有出处。公开样本不足以确立整个社区通用的一套性格和对白。[运营作者的角色档案与梗出处](https://whaleychan.com/) · [作者对本账号角色的介绍](https://www.bilibili.com/zh-Hans/video/BV1t44K6AE8y/) |
| 另一条拟人路线 | 子午创作的男性拟人「D 老师」也有自己的作品和二创受众。它与鲸鱼娘各有造型与故事，CL 采用仓库既有的鲸鱼娘分支。[创作者的作品条目](https://www.bilibili.com/video/BV1TYNkzbEMB/) · [该分支的二创署名](https://www.bilibili.com/video/BV14ft9zSEX3/) |
| CL 自己的外观 | 仓库立绘是蓝色渐变长发、头侧鲸鳍、鲸尾、深蓝白配色，白围裙中央有小蓝鲸和三滴水花，周围留白。围裙没有题字。CL 的称呼是「鲸鲸」。[桌宠立绘](../../../../apps/character-companion/pet/assets/jingjing/neutral_closed.png) |
| CL 自己的口吻与行为 | 像网友聊天，先说要点。能帮就给具体办法，弄不清时追问。有眼前的依据才偶尔拆台，不必每轮抛梗。仓库的直播回放以 196 个真实主播语段触发了 169 次模型决策，其中 139 次保持沉默、15 次发问、3 次调侃。这个比例只描述这场回放，聊天入口不设配额。[角色设定](character.json) · [直播回放记录](../../../../apps/CharacterLife-VideoCohost/docs/jingjing-v4/replay-pipeline-real-3.md) |

年龄、职业、固定住址、童年、亲密关系、长期使命和个人待办均无预设。「上网冲浪、日常闲聊、把不清楚的事查明白」是原先审阅过的起始兴趣。新的爱好和约定可以从本实例的经历中形成。选用小镇或当铺时，由相应世界提供当时的环境与可用动作。
