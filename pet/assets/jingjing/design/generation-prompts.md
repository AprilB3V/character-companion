# 鲸鲸立绘与三视图 v001

生成方式：内置 image_gen，非 CLI/API。用户原始提示词与提供的正面图、三视图共同构成角色设定。前一次未结合参考图的绘画已放弃，未接入项目。

## 文件与来源

- neutral_closed.png：以用户正面图为唯一身份/画风参考重新绘制的闭口基础立绘。生成原件：exec-0840bf3c-04f6-40f6-8534-ca7fc38f97d5.png。
- neutral_open.png：以上一张为编辑目标，仅要求改变嘴部，保留画布和其他细节。生成原件：exec-4c80ccbb-d64d-439d-baf2-a11263f9f864.png。
- three-view-v1.png：结合生成的正面立绘与用户提供的三视图，重绘正/侧/背三视图。生成原件：exec-f9288f27-59a6-4df8-8d24-ef7e1f8e476e.png。
- 用户原始参考图副本：素材库同目录 reference-front.png、reference-three-view.png。

所有图均直接复制内置工具输出，未用脚本改图。运行时仅在画布中按可见轮廓居中与等比例绘制，PNG 源文件保持原样。

## 闭口立绘：实际生成提示词

Use case: identity-preserve / stylized-concept. The attached image is the ONLY character identity and drawing-style reference. Redraw the SAME chibi blue whale maid girl as a polished full-body game sprite, not a new character. Preserve this reference's very large round head, tiny rounded body, simple clean anime outlines, broad blue-violet bangs, bright blue eyes with white and cyan highlights, round pink cheeks, long fluffy blue-to-cyan hair, whale-fin ears with white inner frills, white ruffled maid headband, bright-blue side bows, navy-and-white frilled maid dress, white apron bearing a small blue whale with water splashes, small gold embroidered stars and bows, blue collar bow with oval gold-edged blue gemstone, thick curved whale tail, little white frilly socks and round navy Mary Jane shoes. Match the reference's recognizable face and cheerful cute personality. Use flat clean cel shading close to the reference, restrained smooth gradients, no elaborate painterly rendering or blue glow. The ONLY expression adjustment is a calm friendly neutral face with a tiny CLOSED smiling mouth so this can be the neutral_closed sprite. Keep both eyes open. Frontal standing pose, arms relaxed by the skirt, feet together. One character, entire ahoge, ears, tail, skirt and shoes inside the canvas, precisely centered with equal transparent margins around the complete silhouette. Square 1536x1536 or 1024x1024 canvas; character occupies about 85-90% of height. Background must be genuine empty RGBA transparency, fully transparent all around and in gaps between hair strands: no black, no white, no grey checkerboard drawn in, no blue atmosphere, no halo or gradients behind the character, no cast shadow. No text, labels, logos, frame, decorations outside the character, or sprite-sheet panels. Preserve alpha transparency.

## 开口立绘：实际编辑提示词

Use case: precise-object-edit. This image is the final neutral CLOSED-mouth character sprite. Make the corresponding OPEN-mouth speaking animation frame. Change ONLY the tiny mouth on the face from a closed curved smile to a small cheerful open speaking mouth, with a pink inner mouth. Keep every other pixel as unchanged as possible: exact same canvas dimensions 1254x1254, character size, coordinates, full silhouette, ahoge, hair, face outline, eyes and gaze, eyebrows, cheeks, headband, ears, hands, dress, apron pattern, whale tail, socks, shoes, shading, linework and transparent background. Do not move, resize, redraw, reframe or re-pose the character. The sprite must register exactly with the original when rapidly alternating the two frames. True RGBA transparent background, no background color, glow, labels, text or added elements. Output ONE full-body image on the same square canvas. Mouth-only edit.

## 三视图：实际生成提示词

Use case: stylized-concept. Asset type: clean professional three-view character turnaround / 三视图设定稿. Image 1 is the approved front-facing character identity, proportions and exact illustration style. Image 2 is the supplied structural reference for side and back views, tail attachment, back apron bow, costume and hair construction. Create a NEW clean horizontal character turnaround of this SAME blue whale chibi maid. Exactly THREE equally sized full-body views in a single row: front view at left, true left-facing side profile in center, true back view at right. All three have exactly the same head-to-body ratio, eye height, ahoge height, shoulder height, waistline, hemline and feet baseline, like orthographic production reference; no dramatic perspective. Leave clear, equal white space separating silhouettes. Plain white background. No extra detail panels, closeups, inset heads, duplicate poses, text, title, measurements, watermark or colored backgrounds. Match reference 1's large rounded head and tiny body, recognizable round face, huge blue/cyan eyes, deep cobalt-blue to cyan wavy long hair and broad bangs, small curved ahoge, whale-fin ears with white ruffled inner edges, ruffled white maid headband with bright blue bows, navy/white maid costume, white whale-logo apron, gold embroidered stars and tiny bows, collar sapphire brooch, flared layered frill skirt, white lace socks and navy Mary Jane shoes. Front view has a tiny closed friendly smile and relaxed slightly extended arms; all poses must stay anatomically consistent. On side/back views show the thick whale tail emerging naturally from the lower back at waist level then curving toward the character's side; two rounded tail flukes, dark blue top and lighter blue underside. Back view has long hair falling over the back, white apron waistband tied into a bow; no front apron whale drawn on the back. Keep the same clean anime outline and cel shading as the provided references. Entire hair, ears, ahoge, tail and shoes uncut in every view. Crisp high-resolution landscape illustration, approximately 2304x1024 or wider. This is ONE cohesive three-view reference sheet.

## 2026-11-30 表情差分

内置 image_gen 使用透明背景。闭口三张以 `neutral_closed.png` 为输入，完整提示词由以下公共前缀和各自的表情要求拼接而成。

```text
Use case: identity-preserve, registered expression animation sprite. Input image 1 is the actual edit target, an approved square game PNG of Jingjing. Match its exact scale, head position, eye locations, pose, outlines, colors and empty transparent margins at all four sides. Keep all of the bangs, blush, costume, hands, feet, tail and silhouette in their exact original positions on the square canvas. Edit only the existing two eyebrows, eye interiors/eyelids, and tiny closed mouth; if tears are specifically requested, fit them on her cheeks. Replace the old brows, with exactly one pair. Preserve original chibi cel-shading and ink line weight. View straight ahead. No text, symbols floating outside the face, extra background or drop shadow. One character, one square full body sprite. Empty RGBA background.
```

- **worried_closed** — WORRIED, quietly concerned about a friend's small injury. Draw the inner ends of her blue brows raised and drawn together with outer ends angled downward, large blue eyes attentive and slightly lowered, and a tiny CLOSED mouth pulled into a soft worried frown. Clear concern even at small size. Eyes dry, no tears.
- **crying_closed** — CRYING, her friend is seriously hurt. Inner brows raised in distress, both lower eyelids visibly brimming, two large translucent light cyan tear drops running down the cheeks from the eyes with small white reflections in clean anime ink. Ink a small CLOSED wobbly downturned mouth. Make her tears clearly legible at 150px. Preserve her blue irises and don't enlarge the eyes.
- **disgust_closed** — DISGUSTED, mild wry revulsion at something unpleasant. Asymmetric skeptical furrowed brows, blue eyes half-lidded with the upper lids lowered and slightly sidelong gaze, and a tiny visibly CLOSED crooked grimace turned down at one corner. A dry unimpressed reaction. Distinct from anger or a smug smile. No effects or tears.

开口三张以对应的闭口原图为输入，按下表替换 `{mouth}`。

```text
Use case: precise-object-edit for an animation mouth flap. Edit target is the supplied full-body square Jingjing PNG. Change exactly one thing: replace the closed mouth with {mouth}. Make it visibly open when scaled down: dark maroon mouth interior and a muted pink tongue, restrained and natural, retaining the same mouth center. Keep the cheeks, tears if present, brows, eyes, pose, costume, tail, outfit details, hands, boots, outlines and transparent square canvas completely registered and unmoved compared to the supplied image. Same composition and scale, entire character. No text, symbols, lighting, shadow or backdrop. All background genuinely transparent.
```

| 帧 | mouth |
|---|---|
| worried_open | slightly parted small oval, hesitant speech with a frown |
| crying_open | a small open trembling sobbing mouth with an arched upper edge |
| disgust_open | a small asymmetrical open grimace, voicing a short disapproving remark |
