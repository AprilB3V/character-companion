# 小鱼模式贴图候选（2026-12-06）

> **未采用，仅留档。** 负责人 12-06 决定小鱼模式初版用 emoji 🐋🐳；这批不加约束的 AI 生图“AI 味”太重，不作为正式素材。后续正式形象要另定约束（人工绘制或严格受控的生成）。

桌宠缩小形态，常驻 48–64px。候选原图在 `raw/`，对比图 `contact-sheet.png`（原图 / 64px / 48px × 浅底、深底，最后一列是 48px 放大看像素），由 `python tools/contact-sheet.py raw contact-sheet.png` 生成。

| 候选 | 来源 | 方向 |
|---|---|---|
| A_apron_whale | LibTV Seedream 5.5，文生图透明底，项目「鲸鲸小鱼模式贴图」 | 围裙上的小蓝鲸放大 |
| B_jingjing_marks | 同上 | 小鲸 + 鲸鲸的脸、呆毛、发箍、蓝结 |
| C_dumpling | 同上 | 极简团子鲸（偏紫，需改色） |
| D_pixel | 同上 | 像素画（像素未对齐网格，选中需量化） |
| E_mini_maid_front | Codex 内置 image_gen，以 `../neutral_closed.png` 为参考（CX-23） | 正面小鲸 + 女仆头饰 |
| F_mini_float_side | 同上 | 侧身漂浮 + 围裙星星 |
| G_mini_peek_round | 同上 | 圆球形，适合贴屏幕角 |

提示词：LibTV 四张见 LibTV 项目节点；Codex 三张见 `apps/team-dev/runs/codex-pool/CX-23.brief.md`。原图未经改动。
