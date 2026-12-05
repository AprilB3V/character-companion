import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { findBrowser } from '../render-overlay.mjs';
import { publicCardFields } from '../launcher/editor.mjs';

const ORIGIN = 'http://127.0.0.1:38752';
const PRIVATE_BACKGROUND = '只在后台出现的花园钥匙';
const TOKEN = 'editor-fixture';
const PAGE_FILES = {
    '/': ['../launcher.html', 'text/html; charset=utf-8'],
    '/launcher/editor.mjs': ['../launcher/editor.mjs', 'text/javascript'],
    '/launcher/editor.css': ['../launcher/editor.css', 'text/css'],
    '/launcher/personality-points.mjs': ['../launcher/personality-points.mjs', 'text/javascript'],
    '/launcher/mods.mjs': ['../launcher/mods.mjs', 'text/javascript'],
    '/launcher/mods.css': ['../launcher/mods.css', 'text/css'],
};

function manifest(name) {
    return {
        id: 'oc-lin', name, summary: '修理旧物的朋友', version: 1,
        profile: {
            name, age: 24, occupation: '修理师', background: PRIVATE_BACKGROUND, traits: ['耐心'],
            interests: ['收藏旧书'], dislikes: [], goals: [], values: ['诚实'], speechStyle: '慢慢说',
            relationshipNotes: '逐渐建立信任', contentBoundaries: ['尊重隐私'],
        },
        voice: { proactive: { idle_check_in: ['早'], promise_reminder: ['记得'], life_update: ['见闻'], story_followup: ['后来呢'], boundary_pushback: ['换个话题'] } },
        timeline: [{ id: 'secret-event' }], knowledge: [{ description: 'private-knowledge' }],
    };
}

function createFixture() {
    const builtin = { id: 'jingjing', name: '鲸鲸', tagline: '店员', available: true, editable: false, hasPortrait: false };
    return {
        model: null, portrait: null, stored: null, entered: null, lastDraft: null, lastSave: null, saves: [],
        catalog() {
            const custom = this.stored && {
                id: this.stored.manifest.id, name: this.stored.manifest.name, tagline: this.stored.manifest.summary,
                available: true, editable: true, hasPortrait: Boolean(this.portrait), saves: this.saves,
            };
            return {
                draftModel: this.model, characters: custom ? [builtin, custom] : [builtin], problems: 0,
                session: { running: Boolean(this.entered), active: this.entered, last: this.entered },
                worlds: [
                    { id: 'desktop', name: '桌面闲聊', kind: 'desktop', summary: '在桌面聊天', characters: ['*'], entryIssues: { jingjing: null, 'oc-lin': null }, canEnter: true, checks: [], settings: [] },
                    { id: 'probably-stolen', name: '深空当铺', kind: 'game-companion', summary: '陪玩', characters: ['jingjing'], entryIssues: { jingjing: null, 'oc-lin': '不兼容' }, canEnter: true, checks: [], settings: [] },
                ],
            };
        },
        response(path, body) {
            switch (path) {
                case '/api/catalog': return this.catalog();
                case '/api/heartbeat': return { ok: true };
                case '/api/mods': return { mods: [], studio: [], problems: [], folder: '' };
                case '/api/characters/draft':
                    this.lastDraft = body;
                    return { ok: true, manifest: manifest(body.name || (body.kind === 'import' ? '旧卡' : '新角色')),
                        ...(body.kind === 'import' && { pendingId: 'fixture-pending', portrait: this.portrait }) };
                case '/api/characters/save':
                    this.lastSave = body;
                    this.stored = { ok: true, manifest: body.manifest, revision: String(Number(this.stored?.revision ?? 0) + 1), tuning: body.tuning };
                    return { ...this.stored, id: this.stored.manifest.id };
                case '/api/characters/instances': {
                    const save = { ...body, id: 'save-' + (this.saves.length + 1) };
                    this.saves.push(save);
                    return { ok: true, save };
                }
                case '/api/characters/open': return { ...this.stored, portrait: this.portrait };
                case '/api/enter': this.entered = body; return { ok: true, message: '已进入' };
                default: throw new Error(`Unexpected fixture request: ${path}`);
            }
        },
    };
}

async function openFixture(t, width = 920) {
    const fixture = createFixture();
    const browser = await chromium.launch({ executablePath: findBrowser(), headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 760 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, []));
    await page.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        assert.equal(url.origin, ORIGIN);
        const file = PAGE_FILES[url.pathname];
        if (file) {
            const content = await readFile(new URL(file[0], import.meta.url), 'utf8');
            return route.fulfill({ contentType: file[1], body: content.replace('__SESSION_TOKEN__', TOKEN) });
        }
        if (url.pathname.startsWith('/portrait/') && fixture.portrait) {
            return route.fulfill({ contentType: 'image/png', body: Buffer.from(fixture.portrait.split(',')[1], 'base64') });
        }
        assert.equal(request.headers()['x-launcher-token'], TOKEN);
        const json = fixture.response(url.pathname, request.postDataJSON());
        return route.fulfill({ json });
    });
    await page.goto(ORIGIN);
    await page.getByRole('button', { name: '开始 · 选角色' }).click();
    await page.locator('#newCharBtn').focus();
    await page.keyboard.press('Enter');
    await page.locator('#edSeeds').waitFor({ state: 'visible' });
    return { page, fixture };
}

test('only the declared fields enter the public card', () => {
    assert.deepEqual(publicCardFields(manifest('阿林')), {
        name: '阿林', occupation: '修理师', summary: '修理旧物的朋友',
    });
});

test('keyboard creation, separate instance seed, save selection and desktop entry', { timeout: 60000 }, async t => {
    const { page, fixture } = await openFixture(t);
    assert.equal(await page.locator('#edDescribe').isDisabled(), true);
    await page.locator('#edStartName').fill('阿林');
    await page.getByRole('button', { name: /理性学者/ }).click();
    const name = page.getByRole('textbox', { name: '名字', exact: true });
    await name.fill('小林');
    await page.getByRole('textbox', { name: '说话方式' }).fill('先把雨声听完。');
    await page.getByRole('textbox', { name: '性格', exact: true }).fill('自己写的性格');
    const scores = page.locator('#edPoints input');
    for (const [index, value] of [12, 0, 0, 0].entries()) await scores.nth(index).fill(String(value));
    assert.equal(await page.locator('#edSave').isEnabled(), true);
    assert.equal(await page.getByRole('textbox', { name: '说话方式' }).inputValue(), '先把雨声听完。');
    assert.match(await page.locator('#edSuggestions').textContent(), /新线索的好奇 12/);
    assert.equal(await page.getByRole('textbox', { name: '性格', exact: true }).inputValue(), '自己写的性格');
    assert.equal(await page.getByRole('textbox', { name: '说话方式' }).inputValue(), '先把雨声听完。');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    assert.equal(await name.inputValue(), '小林');
    assert.deepEqual(await scores.evaluateAll(items => items.map(item => item.valueAsNumber)), [12, 0, 0, 0]);
    assert.match(await page.locator('#edCard').getAttribute('aria-label'), /^小林，/);
    await page.locator('#edSave').click();
    await page.locator('#edDesktop').waitFor({ state: 'visible' });
    assert.equal(fixture.lastSave.create, true);
    assert.equal(fixture.lastSave.manifest.profile.name, '小林');
    assert.deepEqual(fixture.lastSave.manifest.profile.interests, ['收藏旧书']);
    assert.deepEqual(fixture.saves[0].seed.points, [12, 0, 0, 0]);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#charGrid .selected').getAttribute('data-pick'), 'oc-lin');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.pick), 'oc-lin');
    await page.locator('#editCharBtn').click();
    await name.waitFor({ state: 'visible' });
    assert.deepEqual(await scores.evaluateAll(items => items.map(item => item.valueAsNumber)), [12, 0, 0, 0]);
    await page.getByRole('textbox', { name: '说话方式' }).fill('改过的新口吻');
    await page.locator('#edSave').click();
    await page.locator('#edDesktop').click();
    await page.locator('#home.active').waitFor();
    assert.equal(fixture.lastSave.create, false);
    assert.equal(fixture.lastSave.revision, '1');
    assert.equal(fixture.lastSave.manifest.profile.speechStyle, '改过的新口吻');
    assert.deepEqual(fixture.entered, { characterId: 'oc-lin', worldId: 'desktop', saveId: 'save-1' });
    await page.locator('#startBtn').click();
    await page.locator('#toWorldsBtn').click();
    await page.getByText('新建独立存档', { exact: true }).click();
    await page.locator('#lifeName').fill('同一个角色，新的开始');
    await page.locator('#lifeSeed').selectOption('adventurer');
    await page.locator('#lifeCreate').click();
    await page.waitForFunction(() => document.getElementById('lifeSelect').value === 'save-2');
    await page.locator('#lifeSelect').selectOption('save-1');
    await page.locator('#enterBtn').click();
    await page.locator('#home.active').waitFor();
    assert.equal(fixture.entered.saveId, 'save-1');
});

test('two independent weight groups control the roll and zero groups keep the current draft', { timeout: 60000 }, async t => {
    const { page, fixture } = await openFixture(t, 360);
    await page.getByText('调整随机权重', { exact: true }).click();
    for (const label of ['逍遥旅者', '理性学者', '热情伙伴', '狂野冒险家']) await page.getByLabel(label + '权重').fill('0');
    await page.getByRole('button', { name: /随机起步/ }).click();
    assert.match(await page.locator('#edWeightNotice').innerText(), /至少设置一个正权重/);
    assert.equal(fixture.lastDraft, null);
    await page.getByLabel('热情伙伴权重').fill('1');
    await page.getByLabel('均衡权重').fill('0');
    await page.getByLabel('偏重一项权重').fill('0');
    await page.getByRole('button', { name: /随机起步/ }).click();
    await page.locator('#edCard').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#edPresetName').innerText(), '热情伙伴');
    assert.ok(Number(await page.getByLabel('亲和点数').inputValue()) >= 9);
    await page.getByRole('textbox', { name: '背景经历' }).fill('我写的背景');
    await page.getByRole('button', { name: '重新随机' }).click();
    assert.equal(await page.getByRole('textbox', { name: '背景经历' }).inputValue(), '我写的背景');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.getByText('调整随机权重', { exact: true }).click();
    await page.getByLabel('高度集中权重').fill('0');
    const before = await page.locator('#edPoints input').evaluateAll(items => items.map(item => item.value));
    await page.getByRole('button', { name: '重新随机' }).click();
    assert.match(await page.locator('#edWeightNotice').innerText(), /集中程度/);
    assert.deepEqual(await page.locator('#edPoints input').evaluateAll(items => items.map(item => item.value)), before);
});

test('imported portraits are redrawn into a real public PNG and the portrait handle is saved', { timeout: 60000 }, async t => {
    const { page, fixture } = await openFixture(t);
    fixture.portrait = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 3;
        const context = canvas.getContext('2d');
        context.fillStyle = 'rgb(231, 13, 75)';
        context.fillRect(0, 0, 3, 3);
        return canvas.toDataURL('image/png');
    });
    const original = Buffer.from(fixture.portrait.split(',')[1], 'base64');
    await page.locator('#edFile').setInputFiles({ name: 'portrait.png', mimeType: 'image/png', buffer: original });
    await page.locator('#edCard').waitFor({ state: 'visible' });
    assert.deepEqual(fixture.lastDraft, { kind: 'import', cardBase64: original.toString('base64') });
    const card = page.locator('#edCard');
    const pixels = await card.evaluate(canvas => Array.from(canvas.getContext('2d').getImageData(320, 119, 1, 1).data));
    assert.deepEqual(pixels, [231, 13, 75, 255]);
    const initial = await card.evaluate(canvas => canvas.toDataURL());
    await page.getByRole('textbox', { name: '背景经历' }).fill('不会出图的另一行背景');
    assert.equal(await card.evaluate(canvas => canvas.toDataURL()), initial);
    await page.getByRole('textbox', { name: '公开简介' }).fill('来自公开简介。');
    assert.notEqual(await card.evaluate(canvas => canvas.toDataURL()), initial);
    const waiting = page.waitForEvent('download');
    await page.getByRole('button', { name: '导出名片 PNG' }).click();
    const download = await waiting;
    assert.equal(download.suggestedFilename(), '旧卡-公开名片.png');
    const bytes = await readFile(await download.path());
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(16), 640);
    const samePixels = await card.evaluate(async (canvas, base64) => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + base64;
        await image.decode();
        const copy = document.createElement('canvas');
        copy.width = image.naturalWidth;
        copy.height = image.naturalHeight;
        const context = copy.getContext('2d');
        context.drawImage(image, 0, 0);
        const exported = context.getImageData(0, 0, copy.width, copy.height).data;
        const preview = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        return exported.length === preview.length && exported.every((value, index) => Math.abs(value - preview[index]) <= 1);
    }, bytes.toString('base64'));
    assert.equal(samePixels, true);
    const chunkTypes = [];
    for (let offset = 8; offset < bytes.length; offset += bytes.readUInt32BE(offset) + 12) chunkTypes.push(bytes.toString('ascii', offset + 4, offset + 8));
    assert.ok(chunkTypes.includes('IDAT'));
    assert.ok(!chunkTypes.some(type => ['iTXt', 'tEXt', 'zTXt', 'eXIf'].includes(type)));
    await page.locator('#edSave').click();
    await page.locator('#edDesktop').waitFor({ state: 'visible' });
    assert.equal(fixture.lastSave.pendingId, 'fixture-pending');
    assert.equal(fixture.lastSave.manifest.profile.background, '不会出图的另一行背景');
});

test('configured description and JSON import use Studio draft routes', { timeout: 60000 }, async t => {
    const { page, fixture } = await openFixture(t);
    fixture.model = 'fixture-model';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const description = '一位用小故事解释机械难题的修理师。';
    await page.locator('#edDescription').fill(description);
    await page.locator('#edDescribe').click();
    await page.locator('#edForm').waitFor({ state: 'visible' });
    assert.deepEqual(fixture.lastDraft, { kind: 'description', description });
    page.once('dialog', dialog => dialog.accept());
    await page.keyboard.press('Escape');
    await page.locator('#newCharBtn').click();
    const card = Buffer.from(JSON.stringify({ name: 'JSON 角色' }));
    await page.locator('#edFile').setInputFiles({ name: 'card.json', mimeType: 'application/json', buffer: card });
    await page.locator('#edForm').waitFor({ state: 'visible' });
    assert.deepEqual(fixture.lastDraft, { kind: 'import', cardBase64: card.toString('base64') });
});
