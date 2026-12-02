import {
    BANDS, POINT_TOTAL, PRESETS, makeTuning, personalitySeed, rollTuning, seedDescription, validateTuning,
} from './personality-points.mjs';

const FILE_LIMIT = 8 * 1024 * 1024;
const GRAPHEMES = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
const WORDS = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const FIELD_GROUPS = {
    edPublicFields: [
        { path: 'name', label: '名字', max: 80 },
        { path: 'profile.occupation', label: '身份或职业', max: 200 },
        { path: 'summary', label: '公开简介', max: 280, rows: 2 },
    ],
    edPersonaFields: [
        { path: 'profile.background', label: '背景经历', max: 2000, rows: 3 },
        { path: 'profile.traits', label: '性格', list: true },
        { path: 'profile.speechStyle', label: '说话方式', max: 400, rows: 2 },
    ],
    edExtraFields: [
        { path: 'profile.shortPersona', label: '核心人设', max: 600, rows: 2, optional: true },
        { path: 'profile.age', label: '年龄', number: true },
        { path: 'profile.interests', label: '兴趣', list: true },
        { path: 'profile.values', label: '在乎的事', list: true },
        { path: 'profile.goals', label: '目标', list: true },
        { path: 'profile.dislikes', label: '讨厌的事', list: true },
        { path: 'profile.relationshipNotes', label: '相处方式', max: 1000, rows: 2 },
        { path: 'profile.contentBoundaries', label: '内容边界', list: true },
        { path: 'voice.proactive.idle_check_in', label: '主动问候', list: true },
        { path: 'voice.proactive.promise_reminder', label: '提醒约定', list: true },
        { path: 'voice.proactive.life_update', label: '分享近况', list: true },
        { path: 'voice.proactive.story_followup', label: '接续上次的话题', list: true },
        { path: 'voice.proactive.boundary_pushback', label: '回应越界', list: true },
    ],
};
const PUBLIC_PATHS = new Set(FIELD_GROUPS.edPublicFields.map(field => field.path));
const fieldValue = (object, path) => path.split('.').reduce((value, key) => value?.[key], object);
const asText = value => Array.isArray(value) ? value.join('\n') : String(value ?? '');

export function nameInitial(name) {
    return GRAPHEMES.segment(name?.trim() || '？')[Symbol.iterator]().next().value.segment.toUpperCase();
}

// New card formats must explicitly opt fields into this projection.
export function publicCardFields(manifest) {
    return {
        name: String(manifest.name || '').trim() || '未命名',
        occupation: String(manifest.profile?.occupation || '').trim(),
        summary: String(manifest.summary || '').trim(),
    };
}

function writeField(manifest, field, input) {
    const parts = field.path.split('.');
    const key = parts.pop();
    const parent = parts.reduce((value, part) => value[part], manifest);
    let value = input.value.trim();
    if (field.list) value = value.split('\n').map(line => line.trim()).filter(Boolean);
    if (field.number) value = input.value === '' ? null : input.valueAsNumber;
    if (field.path === 'profile.shortPersona' && !value) delete parent[key];
    else parent[key] = value;
    if (field.path === 'name') manifest.profile.name = value;
}

function wrapLines(context, value, width) {
    if (!value) return [];
    const lines = [];
    for (const paragraph of value.split(/\r?\n/)) {
        let line = '';
        for (const { segment } of WORDS.segment(paragraph)) {
            if (line && context.measureText(line + segment).width > width) {
                lines.push(line.trimEnd());
                line = '';
            }
            if (context.measureText(segment).width > width) {
                for (const { segment: letter } of GRAPHEMES.segment(segment)) {
                    if (line && context.measureText(line + letter).width > width) {
                        lines.push(line);
                        line = '';
                    }
                    line += letter;
                }
            } else if (line || segment.trim()) {
                line += segment;
            }
        }
        lines.push(line.trimEnd());
    }
    return lines;
}

function makeCardPainter(canvas) {
    const style = getComputedStyle(document.documentElement);
    const token = key => style.getPropertyValue('--cl-' + key).trim();
    const ink = token('ink');
    const card = token('card');
    const font = token('font');
    const hand = token('font-hand');
    const width = 640;
    const gutter = 32;
    const textWidth = width - 2 * gutter;
    const context = canvas.getContext('2d');
    function roundedBox(x, y, w, h, radius, fill) {
        context.beginPath();
        context.roundRect(x, y, w, h, radius);
        context.fillStyle = fill;
        context.fill();
        context.strokeStyle = ink;
        context.lineWidth = 3;
        context.stroke();
    }
    return (fields, portrait) => {
        // This canvas is also the export source. No manifest, card metadata or source bytes go to the PNG.
        const sections = [
            { value: fields.name, font: `bold 52px ${font}`, lineHeight: 65, color: ink, gap: 8 },
            { value: fields.occupation, font: `bold 28px ${font}`, lineHeight: 39, color: token('ink-soft'), gap: 16 },
            { value: fields.summary, font: `30px ${font}`, lineHeight: 44, color: ink, gap: 0 },
        ];
        let bottom = 286;
        for (const section of sections) {
            context.font = section.font;
            section.lines = wrapLines(context, section.value, textWidth);
            section.top = bottom;
            if (section.lines.length) bottom += section.lineHeight * section.lines.length + section.gap;
        }
        canvas.width = width;
        canvas.height = bottom + gutter;
        roundedBox(3, 3, width - 6, canvas.height - 6, 20, card);
        context.save();
        roundedBox(18, 18, width - 36, 202, 12, token('glass'));
        context.clip();
        context.strokeStyle = token('glass-grid');
        context.lineWidth = 2;
        context.beginPath();
        for (let x = 30; x < width; x += 25) { context.moveTo(x, 18); context.lineTo(x, 220); }
        for (let y = 32; y < 220; y += 25) { context.moveTo(18, y); context.lineTo(width - 18, y); }
        context.stroke();
        if (portrait) {
            const scale = Math.min((width - 44) / portrait.naturalWidth, 198 / portrait.naturalHeight);
            const imageWidth = portrait.naturalWidth * scale;
            const imageHeight = portrait.naturalHeight * scale;
            context.drawImage(portrait, (width - imageWidth) / 2, 119 - imageHeight / 2, imageWidth, imageHeight);
        } else {
            roundedBox(width / 2 - 58, 61, 116, 116, 18, ink);
            roundedBox(width / 2 - 62, 56, 116, 116, 18, card);
            context.fillStyle = ink;
            context.font = `bold 66px ${hand}`;
            context.textAlign = 'center';
            context.textBaseline = 'middle';
            context.fillText(nameInitial(fields.name), width / 2 - 4, 115, 102);
        }
        context.restore();
        context.fillStyle = token('tape');
        context.fillRect(gutter, 242, 164, 29);
        context.fillStyle = ink;
        context.textBaseline = 'top';
        context.font = `bold 23px ${hand}`;
        context.fillText('公开角色名片', gutter + 12, 242);
        for (const section of sections) {
            context.font = section.font;
            context.fillStyle = section.color;
            section.lines.forEach((line, i) => context.fillText(line, gutter, section.top + i * section.lineHeight));
        }
        canvas.setAttribute('aria-label', [fields.name, fields.occupation, fields.summary].filter(Boolean).join('，'));
    };
}

async function readCardFile(file) {
    if (!file || !file.size || file.size > FILE_LIMIT) throw new Error('请选择一个 8 MiB 以内的酒馆 PNG 或 JSON 角色卡。');
    const url = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('文件未能读取，请重新选择。'));
        reader.readAsDataURL(file);
    });
    return url.slice(url.indexOf(',') + 1);
}

async function saveCardImage(canvas, name) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('名片图片未能生成，请重试。');
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const stem = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 80);
    link.download = `${stem}-公开名片.png`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function createCharacterEditor({ api, el, notice, openSettings, close, onSaved, onDesktop }) {
    const $ = id => document.getElementById(id);
    const form = $('edForm');
    const paintCard = makeCardPainter($('edCard'));
    const controls = new Map();
    const pointInputs = [];
    const weightInputs = [];
    const weightsBox = el('details', { class: 'ed-weights' }, el('summary', {}, '调整随机权重'),
        el('p', { class: 'ed-hint' }, '每组按相对权重抽取。填 0 会跳过该项。'));
    let draft = null;
    let tuning = makeTuning();
    let portrait = null;
    let draftModel = null;
    let dirty = false;
    let saving = false;
    let loading = false;
    let generation = 0;
    const say = (kind, message) => notice($('edNotice'), kind, message);
    const saySave = (kind, message) => notice($('edSaveNotice'), kind, message);
    const cardPreview = () => paintCard(publicCardFields(draft.manifest), portrait);

    function edited() {
        dirty = true;
        $('edSave').hidden = false;
        $('edDesktop').hidden = true;
        saySave('', '');
    }

    for (const [group, fields] of Object.entries(FIELD_GROUPS)) {
        for (const field of fields) {
            const attribute = {
                name: field.path, required: field.path === 'name', maxlength: field.max,
                'aria-label': field.label, autocomplete: 'off',
            };
            let input;
            if (field.number) input = el('input', { ...attribute, type: 'number', min: 0, max: 100000, step: 'any' });
            else if (field.rows || field.list) input = el('textarea', { ...attribute, rows: field.rows ?? 2 });
            else input = el('input', { ...attribute, type: 'text' });
            controls.set(field.path, input);
            const hint = field.list ? '可留空，一行一条' : field.path === 'name' ? '' : '可留空';
            $(group).append(el('label', { class: 'ed-field' }, field.label, hint && el('small', {}, hint), input));
            input.addEventListener('input', () => {
                if (!draft) return;
                writeField(draft.manifest, field, input);
                edited();
                if (PUBLIC_PATHS.has(field.path)) cardPreview();
            });
        }
    }

    function fillFields() {
        for (const [path, input] of controls) input.value = asText(fieldValue(draft.manifest, path));
    }

    function pointTotal() {
        return tuning.points.reduce((sum, value) => sum + value, 0);
    }

    function validPoints() {
        try {
            personalitySeed(tuning);
            return true;
        } catch {
            return false;
        }
    }

    function updatePoints() {
        const total = pointTotal();
        const valid = validPoints();
        $('edPresetName').textContent = PRESETS.find(preset => preset.id === tuning.preset)?.label ?? (total ? '自定义' : '无种子');
        $('edPointTotal').textContent = tuning.points.every(value => Number.isInteger(value) && value >= 0 && value <= POINT_TOTAL)
            ? `已分配 ${total} / ${POINT_TOTAL} 点${total < POINT_TOTAL ? `，还可分 ${POINT_TOTAL - total} 点` : total > POINT_TOTAL ? `，请减去 ${total - POINT_TOTAL} 点` : ''}`
            : `每项请填 0 至 ${POINT_TOTAL} 之间的整数`;
        for (const [index, { minus, plus }] of pointInputs.entries()) {
            minus.disabled = !(tuning.points[index] > 0);
            plus.disabled = total >= POINT_TOTAL || tuning.points[index] >= POINT_TOTAL;
        }
        $('edSave').disabled = !valid;
        $('edSuggestions').textContent = valid ? seedDescription(personalitySeed(tuning)) : '';
    }

    function setPoint(index, value) {
        tuning.points[index] = value;
        if (tuning.points.every(point => point === 0)) tuning.preset = 'blank';
        edited();
        updatePoints();
    }

    for (const [index, preset] of PRESETS.entries()) {
        const input = el('input', { type: 'number', min: 0, max: POINT_TOTAL, step: 1, 'aria-label': `${preset.trait}点数` });
        const minus = el('button', { type: 'button', 'aria-label': `减少${preset.trait}` }, '−');
        const plus = el('button', { type: 'button', 'aria-label': `增加${preset.trait}` }, '+');
        for (const [button, delta] of [[minus, -1], [plus, 1]]) {
            button.addEventListener('click', () => {
                input.value = Math.max(0, Math.min(POINT_TOTAL, (Number(input.value) || 0) + delta));
                setPoint(index, input.valueAsNumber);
            });
        }
        input.addEventListener('input', () => setPoint(index, input.valueAsNumber));
        pointInputs.push({ input, minus, plus });
        $('edPoints').append(el('div', { class: 'ed-point' }, preset.trait, el('div', { class: 'ed-step' }, minus, input, plus)));
    }

    for (const [key, label, items] of [['presetWeights', '预设出现权重', PRESETS], ['bandWeights', '集中程度权重', BANDS]]) {
        const grid = el('div', { class: 'ed-weight-grid' });
        for (const [index, item] of items.entries()) {
            const input = el('input', { type: 'number', min: 0, step: 'any', required: true, 'aria-label': `${item.label}权重` });
            input.addEventListener('input', () => {
                tuning[key][index] = input.valueAsNumber;
                if (draft) edited();
            });
            weightInputs.push({ key, index, input });
            const title = key === 'bandWeights' ? `${item.label}（${item.min}–${item.max} 点）` : item.label;
            grid.append(el('label', {}, title, input));
        }
        weightsBox.append(el('fieldset', {}, el('legend', {}, label), grid));
    }

    function fillTuning() {
        for (const [index, item] of pointInputs.entries()) item.input.value = tuning.points[index];
        for (const { key, index, input } of weightInputs) input.value = tuning[key][index];
        updatePoints();
    }

    function roll() {
        const base = makeTuning(tuning.preset);
        return rollTuning({ ...base, presetWeights: tuning.presetWeights, bandWeights: tuning.bandWeights });
    }
    $('edRoll').addEventListener('click', () => {
        try {
            tuning = roll();
            edited();
            say('', '');
            fillTuning();
        } catch (error) {
            weightsBox.open = true;
            notice($('edWeightNotice'), 'bad', error.message);
        }
    });
    weightsBox.append(el('div', { id: 'edWeightNotice', role: 'status' }));
    weightsBox.addEventListener('input', () => notice($('edWeightNotice'), '', ''));

    function setDraftModel(model) {
        draftModel = model;
        $('edDescribe').disabled = !model;
        $('edDescription').disabled = !model;
        $('edModelSettings').hidden = Boolean(model);
        $('edModel').textContent = model ? `由 ${model} 根据描述起草，至少写 10 个字。` : '配置模型后可以使用一句话起草。';
    }

    function newCharacter() {
        generation++;
        draft = null;
        portrait = null;
        tuning = makeTuning();
        dirty = false;
        saving = false;
        loading = false;
        $('edTitle').textContent = '新建角色';
        $('edStart').hidden = false;
        $('edStart').disabled = false;
        form.hidden = true;
        $('edStartName').value = '';
        $('edDescription').value = '';
        $('edFile').value = '';
        $('edStartWeights').append(weightsBox);
        weightsBox.open = false;
        notice($('edWeightNotice'), '', '');
        fillTuning();
        say('', '');
    }

    async function loadDraft(request, { create, initial, waiting }) {
        if (loading) return;
        const ticket = ++generation;
        loading = true;
        $('edStart').disabled = true;
        say('ok', waiting);
        try {
            const result = await request();
            if (ticket !== generation) return;
            if (!result.ok) throw new Error(result.message || '草稿未能打开，请重试。');
            let image = null;
            const notes = [...(result.notes ?? [])];
            if (result.portrait) {
                try {
                    if (!/^data:image\/(?:png|jpeg|webp);base64,/i.test(result.portrait)) throw new Error();
                    image = new Image();
                    image.src = result.portrait;
                    await image.decode();
                } catch {
                    image = null;
                    notes.push('肖像未能读取，名片将使用名字字标。');
                }
            }
            if (ticket !== generation) return;
            tuning = initial ?? (result.tuning ? validateTuning(result.tuning) : makeTuning());
            portrait = image;
            draft = { manifest: result.manifest, create, revision: result.revision, pendingId: result.pendingId,
                previousSeed: create ? null : personalitySeed(tuning) };
            dirty = create;
            $('edTitle').textContent = create ? '新建角色' : '编辑角色';
            $('edStart').hidden = true;
            form.hidden = false;
            $('edControls').disabled = false;
            $('edSave').hidden = !create;
            $('edDesktop').hidden = create;
            $('edFormWeights').append(weightsBox);
            weightsBox.open = false;
            $('edExtraFields').parentElement.open = false;
            notice($('edWeightNotice'), '', '');
            fillFields();
            fillTuning();
            cardPreview();
            saySave('', '');
            say(notes.length ? 'warn' : '', notes.join(' '));
            controls.get('name').focus();
        } catch (error) {
            if (ticket === generation) say('bad', error.message);
        } finally {
            if (ticket === generation) {
                loading = false;
                $('edStart').disabled = false;
            }
        }
    }

    function beginSeed(id) {
        let initial;
        try {
            initial = id === 'random' ? roll() : {
                ...makeTuning(id), presetWeights: [...tuning.presetWeights], bandWeights: [...tuning.bandWeights],
            };
            initial = validateTuning(initial);
        } catch (error) {
            weightsBox.open = true;
            notice($('edWeightNotice'), 'bad', error.message);
            return;
        }
        const body = { kind: 'blank', name: $('edStartName').value.trim() };
        loadDraft(() => api('/api/characters/draft', body), { create: true, initial, waiting: '正在准备角色草稿…' });
    }
    const seeds = [
        ['blank', '空白角色', '只填写想设定的内容'],
        ...PRESETS.map(preset => [preset.id, preset.label, `种子倾向 · ${preset.trait}`]),
        ['random', '随机起步', '按权重抽取种子和点数'],
    ];
    for (const [id, label, hint] of seeds) {
        $('edSeeds').append(el('button', { type: 'button', class: 'ed-seed', 'data-seed': id, onclick: () => beginSeed(id) },
            label, el('small', {}, hint)));
    }
    $('edFile').addEventListener('change', () => {
        const file = $('edFile').files[0];
        if (!file) return;
        $('edFile').value = '';
        loadDraft(async () => api('/api/characters/draft', { kind: 'import', cardBase64: await readCardFile(file) }),
            { create: true, waiting: '正在读取酒馆角色卡…' });
    });
    $('edDescribe').addEventListener('click', () => {
        if (!draftModel) return;
        const description = $('edDescription').value.trim();
        if (description.length < 10) {
            say('warn', '至少写 10 个字，描述角色的身份、性格或经历。');
            $('edDescription').focus();
            return;
        }
        loadDraft(() => api('/api/characters/draft', { kind: 'description', description }),
            { create: true, waiting: '模型正在起草人设…' });
    });
    $('edModelSettings').addEventListener('click', () => {
        openSettings();
        say('ok', '模型设置已打开。保存设置后回到这里即可起草。');
    });

    function openCharacter(id) {
        newCharacter();
        $('edTitle').textContent = '编辑角色';
        $('edStart').hidden = true;
        return loadDraft(() => api('/api/characters/open', { id }), { create: false, waiting: '正在打开角色设定…' });
    }

    function back() {
        if (saving) return;
        if (dirty && !window.confirm('角色设定尚未保存。放弃草稿并返回角色列表？')) return;
        generation++;
        dirty = false;
        draft = null;
        portrait = null;
        close();
    }
    for (const button of document.querySelectorAll('.ed-back')) button.addEventListener('click', back);
    form.addEventListener('invalid', event => {
        const detail = event.target.closest('details');
        if (detail) detail.open = true;
    }, true);
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (!draft || !dirty || saving) return;
        try {
            const seed = personalitySeed(tuning);
            const payload = { manifest: draft.manifest, create: draft.create, tuning: seed ? validateTuning(tuning) : null };
            if (draft.pendingId) payload.pendingId = draft.pendingId;
            if (draft.revision != null) payload.revision = draft.revision;
            saving = true;
            $('edControls').disabled = true;
            saySave('ok', '正在保存角色…');
            const result = await api('/api/characters/save', payload);
            if (!result.ok) throw new Error(result.message || '角色未能保存，请重试。');
            const newSeed = JSON.stringify(seed) === JSON.stringify(draft.previousSeed) ? null : seed;
            draft = { manifest: result.manifest, create: false, revision: result.revision, previousSeed: seed };
            tuning = result.tuning ?? makeTuning();
            dirty = false;
            fillFields();
            fillTuning();
            cardPreview();
            $('edTitle').textContent = '编辑角色';
            const saveNotice = await onSaved(result.id, newSeed);
            $('edSave').hidden = true;
            $('edDesktop').hidden = false;
            say('', '');
            saySave(saveNotice ? 'warn' : 'ok', `已保存「${result.manifest.name}」。${saveNotice || ''}`);
        } catch (error) {
            saySave('bad', error.message);
        } finally {
            saving = false;
            $('edControls').disabled = false;
            if (!dirty && !$('edDesktop').hidden) $('edDesktop').focus();
        }
    });
    $('edDesktop').addEventListener('click', () => { if (!dirty && !saving) onDesktop(); });
    $('edExport').addEventListener('click', async () => {
        const button = $('edExport');
        button.disabled = true;
        try {
            await saveCardImage($('edCard'), publicCardFields(draft.manifest).name);
        } catch (error) {
            say('bad', error.message);
        } finally {
            button.disabled = false;
        }
    });
    return { newCharacter, openCharacter, setDraftModel, back };
}
