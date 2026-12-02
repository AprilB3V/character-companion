import { createHmac, randomBytes } from 'node:crypto';
import { lstatSync, writeFileSync, renameSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { jingjingPackDirectory, loadCharacterCore } from './launcher/character-core.mjs';
import { loadSave } from './launcher/instance-saves.mjs';
import { seedDescription } from './launcher/personality-points.mjs';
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
    if (pack.manifest.id !== id || basename(pack.dir) !== id || pack.template.id !== process.env.CL_COMPANION_TEMPLATE_ID
        || (id === 'jingjing' && await realpath(pack.dir) !== await realpath(jingjingPackDirectory()))) {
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
    const provider = demo ? demoProvider(pack, modelStatus.model) : new core.DeepSeekProvider({
        apiKey: process.env.DEEPSEEK_API_KEY,
        baseUrl: process.env.DEEPSEEK_BASE_URL?.trim() || undefined,
        model: modelStatus.model,
    });
    const runtime = core.assembleRuntime({
        dbPath, template: pack.template, worldId: subject.worldId, provider,
        ...(!demo && desktopSavePreparation(core, dbPath, pack.template, binding, guard)),
        ...(seed && { referenceData: () => '【本次人生的初始人格倾向】' + seedDescription(seed) + '。这是出发时的偏好，当下的选择还要结合已经发生的经历。' }),
        conversation: { memoryCapture: 'relaxed', memoryLimit: 8, memoryBudgetChars: 1800, maxTokens: 0 },
        budget: { memoryLimit: 8, memoryBudgetChars: 1800 },
        modelSettingsPath: null, thinkProvider: null, webSearch: null, social: false, conduct: false,
    });
    const { platformUserId } = subject;
    let api;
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
    try {
        const address = await api.listen();
        if (bridgeToken && api.bridgeIdentity) {
            const file = join(dataDir, 'dsh-binding.json');
            const temp = file + '.' + bridgeToken.slice(0, 12) + '.tmp';
            writeFileSync(temp, JSON.stringify({ ...api.bridgeIdentity, port: Number(new URL(address.url).port), token: bridgeToken }), { mode: 0o600, flag: 'wx' });
            renameSync(temp, file);
        }
        console.log(`Desktop character ${pack.manifest.id}@${pack.template.version} ready at ${address.url}.`);
    } catch (error) {
        runtime.close();
        throw error;
    }
    const stop = () => { void api.close().finally(() => { runtime.close(); process.exit(0); }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
}
