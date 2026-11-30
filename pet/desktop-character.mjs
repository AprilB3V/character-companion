import { createHmac } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { loadCharacterCore } from './launcher/character-core.mjs';

export async function loadDesktopCharacter() {
    const id = process.env.CL_COMPANION_CHARACTER_ID;
    const packDir = process.env.CL_COMPANION_PACK;
    const token = process.env.CHARACTERLIFE_API_TOKEN;
    if (!packDir || !id || !process.env.CL_COMPANION_TEMPLATE_ID || !token || token.length < 8) {
        throw new Error('Missing desktop character binding or local API token.');
    }
    const core = await loadCharacterCore();
    const pack = core.loadCharacterPack(packDir);
    if (pack.manifest.id !== id || basename(pack.dir) !== id || id === 'jingjing'
        || pack.template.id !== process.env.CL_COMPANION_TEMPLATE_ID) {
        throw new Error('The selected character does not match its pack.');
    }
    const home = resolve(process.env.CHARACTER_COMPANION_HOME
        || join(process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '.', 'AppData', 'Local'), 'CharacterCompanion'));
    const dataDir = join(home, 'data', 'characters', id);
    await mkdir(dataDir, { recursive: true });
    if (relative(await realpath(home), await realpath(dataDir)) !== join('data', 'characters', id)) {
        throw new Error('The character data directory points outside its assigned location.');
    }
    const binding = { characterId: id, templateId: pack.template.id, version: pack.template.version };
    const bindingKey = [id, pack.template.id, pack.template.version, pack.template.contentHash].join('/');
    // A relay left on an old port can never send one character's words into another character's kernel.
    const relayToken = createHmac('sha256', token).update('desktop-relay/' + bindingKey).digest('hex');
    return { core, pack, binding, bindingKey, dataDir, relayToken };
}

function prepareDatabase(core, dbPath, template) {
    const database = new core.CharacterDatabase(dbPath);
    try {
        const persistence = new core.CharacterPersistence(database);
        const invalid = persistence.listInstances().some(instance => instance.templateId !== template.id
            || instance.templateVersion > template.version
            || (instance.templateVersion === template.version && instance.templateHash !== template.contentHash));
        const existing = persistence.getTemplate(template.id, template.version);
        if (invalid || (existing && existing.contentHash !== template.contentHash)) {
            throw new Error('The saved character and the selected pack are incompatible. Restore the pack or raise its version.');
        }
        core.upgradeInstancesToTemplate(persistence, template, new core.SystemClock());
    } finally {
        database.close();
    }
}

function demoProvider(pack, model) {
    const reply = pack.manifest.voice.proactive.idle_check_in[0];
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
    const { core, pack, dataDir, relayToken } = await loadDesktopCharacter();
    const demo = modelStatus.mode === 'demo';
    const dbPath = demo ? ':memory:' : join(dataDir, 'characterlife.db');
    if (!demo) prepareDatabase(core, dbPath, pack.template);
    const provider = demo ? demoProvider(pack, modelStatus.model) : new core.DeepSeekProvider({
        apiKey: process.env.DEEPSEEK_API_KEY,
        baseUrl: process.env.DEEPSEEK_BASE_URL?.trim() || undefined,
        model: modelStatus.model,
    });
    const runtime = core.assembleRuntime({
        dbPath, template: pack.template, worldId: 'desktop', provider,
        conversation: { memoryCapture: 'relaxed', memoryLimit: 8, memoryBudgetChars: 1800, maxTokens: 0 },
        budget: { memoryLimit: 8, memoryBudgetChars: 1800 },
        modelSettingsPath: null, thinkProvider: null, webSearch: null, social: false, conduct: false,
    });
    const platformUserId = 'desktop-player';
    const api = core.createApiServer({
        runtime, host: '127.0.0.1', port: Number(process.env.CHARACTERLIFE_PORT ?? 8787),
        credentials: [{ token: relayToken, platformUserId }, { token: process.env.CHARACTERLIFE_API_TOKEN, platformUserId }],
        modelId: core.packModelId(pack.manifest),
    });
    try {
        const address = await api.listen();
        console.log(`Desktop character ${pack.manifest.id}@${pack.template.version} ready at ${address.url}.`);
    } catch (error) {
        runtime.close();
        throw error;
    }
    const stop = () => { void api.close().finally(() => { runtime.close(); process.exit(0); }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
}
