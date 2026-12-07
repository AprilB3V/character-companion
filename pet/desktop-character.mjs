import { createHmac, randomBytes } from 'node:crypto';
import { lstatSync, writeFileSync, renameSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from './launcher/catalog.mjs';
import { loadCharacterCore, loadOwnerConsole } from './launcher/character-core.mjs';
import { loadSave } from './launcher/instance-saves.mjs';
import { seedDescription } from './launcher/personality-points.mjs';
import { startMemoryBridge } from './memory-bridge.mjs';
import { inspectNamedLifeOwner, verifyNamedLifeDatabase } from './named-life-owner.mjs';

// Both desktop and shop sessions inherit the identity used by the original desktop save.
export function desktopOwnerSubject(saveId) {
    return { namespace: 'companion.named-life', platform: 'sillytavern', worldId: 'desktop',
        platformUserId: saveId ? 'desktop-player/' + saveId : 'desktop-player' };
}

export async function loadDesktopCharacter() {
    const id = process.env.CL_COMPANION_CHARACTER_ID;
    const packDir = process.env.CL_COMPANION_PACK;
    const token = process.env.CHARACTERLIFE_API_TOKEN;
    if (!packDir || !id || !process.env.CL_COMPANION_TEMPLATE_ID || !token || token.length < 8) {
        throw new Error('Missing desktop character binding or local API token.');
    }
    const core = await loadCharacterCore();
    const pack = core.loadCharacterPack(packDir);
    const official = id === 'jingjing' ? (await loadCatalog(fileURLToPath(new URL('../', import.meta.url)))).characters.find(item => item.pluginId === 'cl.jingjing') : null;
    if (pack.manifest.id !== id || pack.template.id !== process.env.CL_COMPANION_TEMPLATE_ID
        || (id === 'jingjing' && (!official || await realpath(pack.dir) !== await realpath(official.packDir)))) {
        throw new Error('The selected character does not match its pack.');
    }
    const home = resolve(process.env.CHARACTER_COMPANION_HOME
        || join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '.', 'AppData', 'Local'), 'CharacterCompanion'));
    const { dir: dataDir, save } = await loadSave(home, id, process.env.CL_COMPANION_SAVE_ID);
    const entry = process.env.CL_COMPANION_ENTRY;
    if (entry && (!['desktop', 'probably-stolen'].includes(entry) || (entry === 'probably-stolen' && id !== 'jingjing') || !save)) {
        throw new Error('所选人生与入口不匹配。');
    }
    const binding = { characterId: id, templateId: pack.template.id, version: pack.template.version, ...(save && { saveId: save.id }), ...(entry && { entry }) };
    const bindingKey = [id, pack.template.id, pack.template.version, pack.template.contentHash, ...(save ? [save.id] : []), ...(entry ? [entry] : [])].join('/');
    // A relay left on an old port can never send one character's words into another character's kernel.
    const relayToken = createHmac('sha256', token).update('desktop-relay/' + bindingKey).digest('hex');
    const readerToken = entry === 'probably-stolen' ? createHmac('sha256', token).update('shop-reader/' + bindingKey).digest('hex') : null;
    return { core, pack, binding, bindingKey, home, dataDir, relayToken, readerToken, seed: save?.seed };
}

export function desktopSavePreparation(core, dbPath, template, binding, guard) {
    const generic = binding.saveId && binding.characterId !== 'jingjing';
    const subject = desktopOwnerSubject(binding.saveId);
    let expectedFileId;
    let existingOwner = null;
    if (generic) {
        const file = lstatSync(dbPath, { bigint: true, throwIfNoEntry: false });
        expectedFileId = file ? core.saveFileIdFromStat(file) : null;
        if (file && (!expectedFileId || file.size === 0n)) throw new Error('此人生数据库无法确认归属，请恢复原存档。');
        if (file && !guard) {
            const { instanceId, marker } = core.inspectSaveOwner(dbPath, subject);
            if (!instanceId || marker !== null) throw new Error('此人生缺少可确认的原实例，请恢复原存档。');
            existingOwner = instanceId;
        }
    }
    function prepareDatabase(database, identity) {
        const persistence = new core.CharacterPersistence(database);
        if (generic && !guard) {
            const { instanceId, marker } = core.inspectSaveOwner(database, subject);
            if (instanceId !== existingOwner || marker !== null) throw new Error('所选人生与活动存档不符，请恢复原存档。');
        }
        if (guard) {
            verifyNamedLifeDatabase(guard, database);
            const owners = persistence.listInstances();
            if (!binding.entry && owners.some(row => {
                const level = persistence.latestSnapshot(row.id)?.state ?? persistence.loadState(row.id);
                return level?.runtime?.extensions?.['companion.named-life.v1'];
            })) throw new Error('此人生已启用两个入口，请从启动菜单选择人生和世界。');
        }
        const invalid = persistence.listInstances().some(instance => instance.templateId !== template.id
            || instance.templateVersion > template.version
            || (generic && persistence.getTemplate(instance.templateId, instance.templateVersion)?.contentHash !== instance.templateHash)
            || (instance.templateVersion === template.version && instance.templateHash !== template.contentHash));
        const existing = persistence.getTemplate(template.id, template.version);
        if (invalid || (existing && existing.contentHash !== template.contentHash)) {
            throw new Error('The saved character and the selected pack are incompatible. Restore the pack or raise its version.');
        }
        core.upgradeInstancesToTemplate(persistence, template, new core.SystemClock());
        if (generic && !existingOwner && !guard) identity.resolveOrCreate(subject.platform, subject.platformUserId);
    }
    return { expectedFileId, prepareDatabase };
}

function demoProvider(pack, model) {
    const reply = pack.manifest.voice.proactive.idle_check_in[0] ?? '已收到。';
    return {
        name: 'demo',
        model,
        async complete() {
            return { provider: 'demo', model, text: JSON.stringify({ reply, proposals: [], memoryWrites: [] }),
                usage: { promptTokens: 0, completionTokens: 0 }, latencyMs: 0 };
        },
    };
}

export async function startDesktopKernel(modelStatus) {
    const { core, pack, dataDir, relayToken, readerToken, seed, binding } = await loadDesktopCharacter();
    const demo = modelStatus.mode === 'demo';
    const subject = desktopOwnerSubject(binding.saveId);
    const guard = binding.saveId ? inspectNamedLifeOwner(dataDir, binding, core, subject) : null;
    if (guard?.enrolled && (demo || !binding.entry)) {
        throw new Error('此人生已有权威存档，请从正常启动菜单进入持久模式。');
    }
    const dbPath = demo ? ':memory:' : join(dataDir, 'characterlife.db');
    const provider = demo ? demoProvider(pack, modelStatus.model) : undefined;
    let api;
    const runtime = core.assembleRuntime({
        configureInstance: () => ({
            sync() {},
            consolePlugin: () => ({
                id: 'companion', title: binding.entry === 'probably-stolen' ? '当铺现场' : '桌面设置',
                panels: () => [{ id: 'companion-host', title: '当前人生', sections: [
                    { kind: 'fields', title: '宿主与入口', items: [
                        { label: '角色', value: pack.template.profile.name },
                        { label: '人生', value: binding.saveId || '原始档' },
                        { label: '入口', value: binding.entry === 'probably-stolen' ? '深空当铺' : '桌面闲聊' },
                        { label: '初始人格', value: seed ? seedDescription(seed) : '模板默认' },
                    ] }, ...(api?.ownerSections?.() ?? []),
                ] }],
                act() { throw new Error('请在启动器或当局游戏中调整授权。'); },
            }),
        }),
        dbPath, template: pack.template, worldId: subject.worldId, provider,
        ...(!demo && desktopSavePreparation(core, dbPath, pack.template, binding, guard)),
        ...(seed && { referenceData: () => '【本次人生的初始人格倾向】' + seedDescription(seed) + '。这是出发时的偏好，当下的选择还要结合已经发生的经历。' }),
        // Learn the owner's length, line rhythm and punctuation like the OneBot entry; JINGJING_CONVERSATION_STYLE=false turns it off.
        conversationStyle: process.env.JINGJING_CONVERSATION_STYLE?.trim().toLowerCase() !== 'false',
        conversation: { memoryCapture: 'relaxed', memoryLimit: 8, memoryBudgetChars: 1800, maxTokens: 0 },
        budget: { memoryLimit: 8, memoryBudgetChars: 1800 },
        modelSettingsPath: demo ? null : join(dataDir, 'model-settings.json'), thinkProvider: null,
        thinkWithChat: !demo && !!binding.entry && (binding.entry === 'probably-stolen' || guard?.fresh || guard?.enrolled),
        // Web search follows Core's env (CHARACTERLIFE_WEB_SEARCH, on by default); the offline demo never searches.
        webSearch: demo ? null : undefined, social: false, conduct: false,
    });
    const { platformUserId } = subject;
    const bridgeEnabled = !demo && binding.entry === 'desktop' && binding.characterId !== 'jingjing';
    const bridgeToken = bridgeEnabled ? randomBytes(32).toString('hex') : null;
    const owners = binding.saveId ? runtime.persistence.listInstances() : [];
    const enrolled = owners.some(row => {
        const level = runtime.persistence.latestSnapshot(row.id)?.state ?? runtime.persistence.loadState(row.id);
        return level?.runtime?.extensions?.['companion.named-life.v1'];
    });
    if (enrolled && !binding.entry) {
        await runtime.close();
        throw new Error('请从启动菜单选择此人生的世界。');
    }
    // Previously created, unenrolled desktop lives keep their original service.
    if (binding.entry && (binding.entry === 'probably-stolen' || guard?.enrolled || enrolled || !owners.length)) {
        try {
            const { createNamedLifeHost } = await import('./named-life-host.mjs');
            api = createNamedLifeHost({ core, runtime, pack, binding, relayToken, readerToken, bridgeToken, guard: demo ? null : guard, seedText: seed ? seedDescription(seed) : '',
                port: Number(process.env.CHARACTERLIFE_PORT ?? 8787) });
        } catch (error) {
            await runtime.close();
            throw error;
        }
    } else api = core.createApiServer({
        runtime, host: '127.0.0.1', port: Number(process.env.CHARACTERLIFE_PORT ?? 8787),
        credentials: [{ token: relayToken, platformUserId }, { token: process.env.CHARACTERLIFE_API_TOKEN, platformUserId }],
        modelId: core.packModelId(pack.manifest),
    });
    let ownerConsole;
    const selfUrls = [];
    try {
        if (process.env.CHARACTERLIFE_CONSOLE_TOKEN) {
            const { createConsoleServer } = await loadOwnerConsole();
            ownerConsole = createConsoleServer({ runtime, token: process.env.CHARACTERLIFE_CONSOLE_TOKEN,
                port: Number(process.env.CHARACTERLIFE_CONSOLE_PORT || 8788),
                label: (binding.entry === 'probably-stolen' ? '当铺' : '桌面') + ' · ' + pack.template.profile.name + ' · ' + (binding.saveId || '原始档') });
            selfUrls.push((await ownerConsole.listen()).url);
        }
        const address = await api.listen();
        selfUrls.push(address.url);
        if (bridgeToken && api.bridgeIdentity) {
            const file = join(dataDir, 'dsh-binding.json');
            const temp = file + '.' + bridgeToken.slice(0, 12) + '.tmp';
            writeFileSync(temp, JSON.stringify({ ...api.bridgeIdentity, port: Number(new URL(address.url).port), token: bridgeToken }), { mode: 0o600, flag: 'wx' });
            renameSync(temp, file);
        }
        console.log(`Desktop character ${pack.manifest.id}@${pack.template.version} ready at ${address.url}.`);
    } catch (error) {
        await ownerConsole?.close();
        await api.close().catch(() => {});
        runtime.close();
        throw error;
    }
    const memoryBridge = binding.characterId === 'jingjing' && binding.entry !== 'probably-stolen'
        ? startMemoryBridge({ runtime, subject, selfUrls }) : null;
    const stop = () => {
        void Promise.all([memoryBridge?.then(stopBridge => stopBridge()), api.close(), ownerConsole?.close()]).finally(async () => {
            await runtime.close();
            process.exit(0);
        });
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    await memoryBridge;
}
