import { createHash, randomUUID } from 'node:crypto';
import {
    copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
    realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadCharacterCore } from './character-core.mjs';
import { validateTuning } from './personality-points.mjs';

const MANIFEST = 'character.json';
const EDITOR_DIR = '.launcher-editor';
const MAX_CARD_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const RESERVED_TEMPLATES = new Set(['jingjing', 'char_jingjing']);
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

function failure(status, message) {
    return Object.assign(new Error(message), { status });
}

function usableId(id) {
    return typeof id === 'string' && id.length <= 48 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) &&
        !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(id) && id !== 'jingjing';
}

function checkId(id) {
    if (id === 'jingjing') throw failure(409, '鲸鲸是内置角色，请使用另一个角色编号。');
    if (!usableId(id)) throw failure(422, '角色编号需要使用小写字母、数字或单个短横线，最长 48 位。');
}

function digest(value) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function manifestKey(manifest) {
    const { $schema, ...fields } = manifest;
    return digest(fields);
}

function checkedTuning(value) {
    try {
        return validateTuning(value);
    } catch (error) {
        throw failure(422, error.message);
    }
}

function checkedManifest(core, manifest) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw failure(422, '缺少角色设定。');
    if (Buffer.byteLength(JSON.stringify(manifest)) > MAX_MANIFEST_BYTES) throw failure(413, '角色设定超过 256 KiB。');
    const issues = core.validatePackManifest(manifest);
    if (issues.length) throw packError({ issues });
}

function packError(error) {
    if (error.status) return error;
    if (error.issues?.length) {
        const fields = [...new Set(error.issues.map(issue => issue.path))].slice(0, 6).join('、');
        return failure(422, `角色包校验失败，请检查 ${fields}。`);
    }
    return failure(500, '无法访问角色库文件，请检查本地目录及文件权限。');
}

function folder(path) {
    mkdirSync(path, { recursive: true });
    if (!lstatSync(path).isDirectory()) throw failure(422, '角色库目录无效。');
}

function declaredFiles(manifest) {
    return [
        ...(manifest.assets?.portrait ? [manifest.assets.portrait] : []),
        ...Object.values(manifest.assets?.expressions ?? {}), ...(manifest.knowledge ?? []),
    ];
}

function within(dir, path) {
    return path.startsWith(dir + sep);
}

function packFile(dir, relative) {
    const path = resolve(dir, relative);
    if (!within(dir, path) || relative.includes(':') || !existsSync(path)) throw failure(422, '角色包引用的图片或知识文件不存在。');
    const actual = realpathSync(path);
    if (!within(realpathSync(dir), actual)) throw failure(422, '角色包引用了目录以外的文件。');
    const file = statSync(actual);
    if (!file.isFile() || file.size > MAX_CARD_BYTES) throw failure(422, '角色包附件需要是 8 MiB 以内的普通文件。');
    return actual;
}

function loadPack(core, root, id, dir) {
    checkId(id);
    dir ??= join(root, id);
    if (dirname(resolve(dir)) !== root) throw failure(422, '角色包不在可编辑目录。');
    if (!existsSync(dir)) throw failure(404, '这个角色已不存在。');
    if (!lstatSync(dir).isDirectory()) throw failure(422, '角色包需要独立的本地目录。');
    const file = join(dir, MANIFEST);
    if (!existsSync(file)) throw failure(404, '没有找到这个角色的设定。');
    if (!lstatSync(file).isFile()) throw failure(422, '角色设定需要是普通文件。');
    const pack = core.loadCharacterPack(dir);
    if (pack.manifest.id !== id) throw failure(422, '角色编号与目录名称不一致。');
    if (RESERVED_TEMPLATES.has(pack.template.id)) throw failure(409, '这个内核身份已由内置鲸鲸使用。');
    for (const relative of declaredFiles(pack.manifest)) packFile(dir, relative);
    return pack;
}

function packEntries(root) {
    if (!existsSync(root)) return [];
    return readdirSync(root, { withFileTypes: true })
        .filter(entry => !entry.name.startsWith('.') && (entry.isSymbolicLink() ||
            (entry.isDirectory() && existsSync(join(root, entry.name, MANIFEST)))))
        .sort((a, b) => a.name.localeCompare(b.name));
}

function catalog(core, root, entries) {
    const characters = [];
    const problems = [];
    for (const entry of entries) {
        try {
            const pack = loadPack(core, root, entry.name);
            const { id, name, summary, version } = pack.manifest;
            characters.push({
                id, name, tagline: summary, kernelCharacterId: pack.template.id, version, packDir: pack.dir,
                portraitPath: pack.files.portrait ?? null, available: true, editable: true, memoryScope: 'instance',
            });
        } catch (error) {
            problems.push({ file: join(root, entry.name, MANIFEST), errors: [packError(error).message] });
        }
    }
    return { characters, problems };
}

function portraitUrl(pack) {
    if (!pack.files.portrait) return null;
    const type = IMAGE_TYPES[extname(pack.files.portrait).toLowerCase()];
    return `data:${type};base64,${readFileSync(pack.files.portrait).toString('base64')}`;
}

function editorFile(root, id) {
    return join(root, EDITOR_DIR, `${id}.json`);
}

function readTuning(root, id, key) {
    const file = editorFile(root, id);
    if (!existsSync(file)) return null;
    if (!lstatSync(dirname(file)).isDirectory() || !lstatSync(file).isFile() || statSync(file).size > 16 * 1024) return null;
    try {
        const { versions } = JSON.parse(readFileSync(file, 'utf8'));
        const raw = Object.hasOwn(versions, key) ? versions[key] : null;
        return raw == null ? null : validateTuning(raw);
    } catch {
        // A missing or damaged optional editor note does not invalidate the kernel pack.
        return null;
    }
}

function editState(root, pack) {
    const key = manifestKey(pack.manifest);
    const tuning = readTuning(root, pack.manifest.id, key);
    return { key, tuning, revision: digest([key, tuning]) };
}

function writeTuning(root, id, work, previous, key, tuning) {
    if (!tuning && !previous?.tuning && !existsSync(editorFile(root, id))) return;
    // Keep both sides readable across the atomic manifest rename, including after a process crash.
    const versions = previous ? { [previous.key]: previous.tuning } : {};
    versions[key] = tuning;
    const tmp = join(work, 'editor.json');
    writeFileSync(tmp, JSON.stringify({ latest: key, versions }), { flag: 'wx' });
    renameSync(tmp, editorFile(root, id));
}

function withWriteLock(root, operation) {
    folder(root);
    const editor = join(root, EDITOR_DIR);
    folder(editor);
    const file = join(editor, 'writes.sqlite');
    if (existsSync(file) && !lstatSync(file).isFile()) throw failure(422, '角色库的编辑状态文件无效。');
    // SQLite's OS-level writer lock also serializes separate launcher processes and releases on exit.
    const lock = new DatabaseSync(file);
    try {
        lock.exec('PRAGMA busy_timeout = 3000');
        lock.exec('BEGIN IMMEDIATE');
        return operation(editor);
    } catch (error) {
        if (error.errcode === 5) throw failure(409, '另一个启动器正在保存角色，请稍后重试。');
        throw error;
    } finally {
        lock.close();
    }
}

function stageExisting(work, pack, next) {
    const stage = join(work, pack.manifest.id);
    folder(stage);
    copyFileSync(join(pack.dir, MANIFEST), join(stage, MANIFEST));
    const files = new Set([...declaredFiles(pack.manifest), ...declaredFiles(next)]);
    for (const relative of files) {
        const source = packFile(pack.dir, relative);
        const target = resolve(stage, relative);
        if (target === join(stage, MANIFEST)) continue;
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(source, target);
    }
}

function decodeCard(value) {
    if (typeof value !== 'string' || !value.length) throw failure(422, '请先选择要导入的酒馆角色卡。');
    if (value.length > Math.ceil(MAX_CARD_BYTES / 3) * 4) throw failure(413, '酒馆卡最大为 8 MiB。');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw failure(422, '角色卡文件编码无效，请重新选择文件。');
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length > MAX_CARD_BYTES) throw failure(413, '酒馆卡最大为 8 MiB。');
    if (bytes.toString('base64').replace(/=+$/, '') !== value.replace(/=+$/, '')) throw failure(422, '角色卡文件不完整。');
    return bytes;
}

async function coreForLibrary() {
    try {
        return await loadCharacterCore();
    } catch {
        throw failure(503, '当前安装缺少角色工作室，请更新 CharacterLife 内核。');
    }
}

export function createCharacterLibrary({ directory, resolveEditable, getProvider = async () => null }) {
    const root = resolve(directory);
    const pending = new Map();

    function allocateId(core, base, preferredId) {
        let id = preferredId ?? base;
        let suffix = 1;
        const reserved = new Set([...pending.values()].map(draft => draft.id));
        reserved.delete(preferredId);
        const { characters } = catalog(core, root, packEntries(root));
        const templates = new Set(characters.map(character => character.kernelCharacterId));
        while (!usableId(id) || lstatSync(join(root, id), { throwIfNoEntry: false }) ||
            reserved.has(id) || templates.has(core.packTemplateId({ id }))) {
            const tail = `-${++suffix}`;
            id = base.slice(0, 48 - tail.length).replace(/-+$/, '') + tail;
        }
        return id;
    }

    async function list() {
        const entries = packEntries(root);
        if (!entries.length) return { characters: [], problems: [] };
        const core = await coreForLibrary();
        return catalog(core, root, entries);
    }

    async function draft(body = {}) {
        const core = await coreForLibrary();
        let result;
        if (body.kind === 'blank') {
            const name = body.name ?? '';
            if (typeof name !== 'string' || name.length > 80) throw failure(422, '角色名字最多 80 个字。');
            result = core.blankPack(name, 'zh-CN');
        } else if (body.kind === 'description') {
            const description = typeof body.description === 'string' ? body.description.trim() : '';
            if (description.length < 10 || description.length > 4000) throw failure(422, '请用 10 到 4000 个字描述角色。');
            let provider;
            try {
                provider = await getProvider();
            } catch {
                throw failure(503, '暂时无法读取模型设置，请检查配置后重试。');
            }
            if (!provider) throw failure(503, '请先在模型设置中配置模型，再用一句话起草。');
            try {
                result = await core.draftFromDescription(provider, description, { language: 'zh-CN' });
            } catch {
                throw failure(502, '模型未能生成角色草稿，请检查模型设置后重试。');
            }
            if (manifestKey(result.manifest) === manifestKey(core.blankPack('', 'zh-CN').manifest)) {
                throw failure(502, '模型返回了空白人设。可以重新起草，或在描述里补充名字和性格。');
            }
        } else if (body.kind === 'import') {
            const bytes = decodeCard(body.cardBase64);
            try {
                result = core.importCharacterCard(bytes);
            } catch {
                throw failure(422, '没有读到有效的酒馆角色数据，请选择酒馆 PNG 或 JSON 卡。');
            }
            if (result.card.creatorNotes) {
                // Studio also stores the original notes in knowledge/card.md. The public card starts with a neutral summary.
                result.manifest.summary = core.blankPack(result.manifest.name, result.manifest.language).manifest.summary;
                result.notes.push('作者备注已保存在角色包内。可以另写一段用于名片的公开简介。');
            }
        } else {
            throw failure(422, '请选择空白、描述或导入角色卡。');
        }

        const now = Date.now();
        for (const [token, draft] of pending) if (now - draft.at > 24 * 60 * 60_000) pending.delete(token);
        const baseId = result.manifest.id;
        const id = allocateId(core, baseId);
        result.manifest.id = id;
        const pendingId = randomUUID();
        pending.set(pendingId, { id, baseId, at: now, files: result.files });
        const png = result.files?.['portrait.png'];
        return {
            ok: true, manifest: result.manifest, notes: result.notes ?? [], pendingId,
            portrait: png ? `data:image/png;base64,${Buffer.from(png).toString('base64')}` : null,
        };
    }

    async function open({ id } = {}) {
        const core = await coreForLibrary();
        const pack = loadPack(core, root, id, resolveEditable ? await resolveEditable(id) : undefined);
        const { revision, tuning } = editState(root, pack);
        return { ok: true, manifest: pack.manifest, revision, portrait: portraitUrl(pack), ...(tuning && { tuning }) };
    }

    async function save(body = {}) {
        const core = await coreForLibrary();
        const { manifest, create, pendingId } = body;
        if (typeof create !== 'boolean') throw failure(422, '请明确是新建角色还是编辑已有角色。');
        checkId(manifest?.id);
        checkedManifest(core, manifest);
        const requestedId = manifest.id;
        const issued = pendingId ? pending.get(pendingId) : null;
        if (pendingId && (!create || issued?.id !== requestedId)) {
            throw failure(409, '草稿已保存、已失效或角色编号已变。');
        }
        const requestedTuning = body.tuning == null ? body.tuning : checkedTuning(body.tuning);
        const selectedDir = !create && resolveEditable ? await resolveEditable(requestedId) : undefined;
        return withWriteLock(root, editor => {
            const current = create ? null : loadPack(core, root, requestedId, selectedDir);
            const previous = current ? editState(root, current) : null;
            if (!create && previous.revision !== body.revision) throw failure(409, '角色已被修改，请重新打开后再保存。');
            const templateId = core.packTemplateId(manifest);
            if (templateId !== (current?.template.id ?? core.packTemplateId({ id: requestedId }))) {
                throw failure(409, '角色的内核身份不能更改。');
            }
            // Another launcher can claim the suggested identity between draft and save.
            const id = create ? allocateId(core, issued?.baseId ?? requestedId, requestedId) : requestedId;
            let next = manifest;
            if (id !== requestedId) {
                if (!issued) throw failure(409, '这个角色编号或内核身份已经使用。');
                next = { ...manifest, id };
                if (manifest.templateId !== undefined) next.templateId = core.packTemplateId({ id });
            }
            const dir = current?.dir ?? join(root, id);
            const tuning = requestedTuning === undefined ? previous?.tuning ?? null : requestedTuning;
            const work = mkdtempSync(join(editor, 'save-'));
            try {
                if (current) stageExisting(work, current, next);
                const saved = core.saveCharacterPack(work, next, issued?.files ?? {});
                const key = manifestKey(saved.manifest);
                writeTuning(root, id, work, previous, key, tuning);
                if (create) renameSync(saved.dir, dir);
                else if (key !== previous.key) renameSync(join(saved.dir, MANIFEST), join(dir, MANIFEST));
                if (issued) pending.delete(pendingId);
                else if (create) {
                    // Older clients did not send a token for text drafts.
                    for (const [token, draft] of pending) if (!draft.files && draft.id === id) pending.delete(token);
                }
                return { ok: true, id, manifest: saved.manifest, revision: digest([key, tuning]), ...(tuning && { tuning }) };
            } finally {
                try {
                    rmSync(work, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 });
                } catch {
                    // Staging is private. A temporarily locked copy must not turn a committed save into a failure.
                }
            }
        });
    }

    const exposed = {};
    for (const [name, method] of Object.entries({ list, draft, open, save })) {
        exposed[name] = async (...args) => {
            try {
                if (name !== 'list' && (!args[0] || typeof args[0] !== 'object' || Array.isArray(args[0]))) {
                    throw failure(422, '请提供有效的角色编辑请求。');
                }
                return await method(...args);
            } catch (error) {
                throw packError(error);
            }
        };
    }
    return exposed;
}
