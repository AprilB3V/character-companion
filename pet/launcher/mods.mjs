// Mod manager view: a list with on/off switches, a detail panel, and drag-and-drop installation with a preview.
const MAX_BYTES = 40 * 1024 * 1024;
const WARNINGS = { mature: '成人内容', violence: '暴力', horror: '恐怖', romance: '恋爱', 'self-harm-topics': '自伤话题' };
const STUDIO_ID = '__studio__';

export function createModManager({ api, el, notice, $, onChanged, showView, goCharacters }) {
    const state = { data: null, filter: 'all', selected: null, busy: false, stageId: null };
    const dialog = $('modDialog');

    // ---- data ----
    async function load() {
        const data = await api('/api/mods');
        if (!Array.isArray(data.mods)) { notice($('modNotice'), 'bad', data.message ?? '读取模组失败。'); return; }
        state.data = data;
        render();
        updateBadge();
    }

    function updateBadge() {
        const count = state.data?.problems.length ?? 0;
        $('modsBadge').hidden = !count;
        $('modsBadge').textContent = String(count);
        $('modsBadge').title = count ? `${count} 个模组需要处理` : '';
    }

    function rows() {
        const { mods, studio, problems } = state.data;
        const items = [
            ...mods.map(mod => ({ kind: 'mod', key: mod.id, mod })),
            ...(studio.length ? [{ kind: 'studio', key: STUDIO_ID }] : []),
            ...problems.map(problem => ({ kind: 'problem', key: 'problem:' + problem.key, problem })),
        ];
        return items.filter(item => state.filter === 'all'
            || (state.filter === 'on' && (item.kind === 'studio' || item.kind === 'mod' && item.mod.enabled))
            || (state.filter === 'off' && item.kind === 'mod' && !item.mod.enabled)
            || (state.filter === 'problem' && item.kind === 'problem'));
    }

    // ---- rendering ----
    function contentLine(mod) {
        const parts = [];
        if (mod.characters.length) parts.push('角色 ' + mod.characters.length);
        if (mod.worlds.length) parts.push('世界 ' + mod.worlds.length);
        return [mod.authors.join('、') || '未署名作者', ...parts].join(' · ');
    }

    function switchFor(mod) {
        if (mod.locked) return el('span', { class: 'mod-switch locked', role: 'img', 'aria-label': '官方模组，始终启用', title: '官方模组随伴侣提供，始终启用' });
        return el('button', {
            type: 'button', class: 'mod-switch', role: 'switch', 'aria-checked': String(mod.enabled),
            'aria-label': (mod.enabled ? '停用 ' : '启用 ') + mod.name, title: mod.enabled ? '点一下停用' : '点一下启用',
            disabled: state.busy,
            onclick: event => { event.stopPropagation(); toggle(mod); },
        });
    }

    function rowFor(item) {
        const selected = state.selected === item.key;
        const common = { 'data-mod': item.key, 'aria-pressed': String(selected), onclick: () => select(item.key) };
        if (item.kind === 'studio') {
            return el('li', {}, el('div', { ...common, role: 'button', tabindex: '0', class: `mod-row${selected ? ' selected' : ''}`, onkeydown: activate },
                el('span', { class: 'mod-switch locked', role: 'img', 'aria-label': '始终启用' }),
                el('span', { class: 'mod-main' }, el('span', { class: 'mod-name' }, '角色工作室 · 我的角色'),
                    el('span', { class: 'mod-meta' }, `你自己建的角色 ${state.data.studio.length} 个`))));
        }
        if (item.kind === 'problem') {
            const { problem } = item;
            return el('li', {}, el('div', { ...common, role: 'button', tabindex: '0', class: `mod-row problem${selected ? ' selected' : ''}`, onkeydown: activate },
                el('span', { class: 'mod-lock', 'aria-hidden': 'true' }, '⚠'),
                el('span', { class: 'mod-main' }, el('span', { class: 'mod-name' }, problem.name),
                    el('span', { class: 'mod-meta problem-reason' }, '没有加载：' + problem.reason))));
        }
        const { mod } = item;
        return el('li', {}, el('div', { ...common, role: 'button', tabindex: '0', class: `mod-row${selected ? ' selected' : ''}${mod.enabled ? '' : ' off'}`, onkeydown: activate },
            switchFor(mod),
            el('span', { class: 'mod-main' },
                el('span', { class: 'mod-name' }, mod.name, el('span', { class: 'ver' }, mod.version)),
                el('span', { class: 'mod-meta' }, contentLine(mod))),
            mod.inUse ? el('span', { class: 'mtag running' }, '运行中') : mod.locked ? el('span', { class: 'mtag official' }, '官方') : null));
    }

    function activate(event) {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.currentTarget.click(); }
    }

    function renderFilters() {
        const { mods, studio, problems } = state.data;
        const counts = { all: mods.length + (studio.length ? 1 : 0) + problems.length,
            on: mods.filter(mod => mod.enabled).length + (studio.length ? 1 : 0), off: mods.filter(mod => !mod.enabled).length, problem: problems.length };
        const labels = { all: '全部', on: '已启用', off: '已停用', problem: '需要处理' };
        $('modFilters').replaceChildren(...Object.keys(labels).filter(key => key !== 'problem' || counts.problem).map(key => el('button', {
            type: 'button', class: key === 'problem' ? 'bad' : '', 'aria-pressed': String(state.filter === key),
            onclick: () => { state.filter = key; render(); },
        }, labels[key], el('span', { class: 'count' }, String(counts[key])))));
    }

    function render() {
        if (!state.data) return;
        renderFilters();
        const items = rows();
        if (!items.some(item => item.key === state.selected)) state.selected = items[0]?.key ?? null;
        $('modList').replaceChildren(...(items.length ? items.map(rowFor)
            : [el('li', { class: 'mod-empty' }, state.filter === 'off' ? '没有停用的模组。' : '这里还空着。把模组拖进窗口试试。')]));
        renderDetail();
    }

    function contentItems(mod) {
        return [
            ...mod.characters.map(c => el('span', { class: 'item char' }, '角色 · ' + c.name, c.saves ? el('small', {}, `${c.saves} 个人生`) : null)),
            ...mod.worlds.map(w => el('span', { class: 'item world' }, '世界 · ' + w.name)),
        ];
    }

    function renderDetail() {
        const box = $('modDetail');
        const key = state.selected;
        if (!key) { fill(box, el('p', { class: 'mod-empty' }, '选一个模组看详情。')); return; }
        if (key === STUDIO_ID) {
            fill(box, el('h3', {}, '角色工作室 · 我的角色'), el('p', { class: 'id' }, 'characters/'),
                el('p', { class: 'summary' }, '你在「新建角色」里做的角色都放在这里。它们始终启用，编辑和删除在角色列表里进行。'),
                el('h4', {}, '包含'), el('div', { class: 'mod-content' }, state.data.studio.map(c => el('span', { class: 'item char' }, '角色 · ' + c.name))),
                el('div', { class: 'mod-actions' }, el('button', { type: 'button', class: 'btn', onclick: goCharacters }, '去角色列表')));
            return;
        }
        if (key.startsWith('problem:')) {
            const problem = state.data.problems.find(item => 'problem:' + item.key === key);
            fill(box, el('h3', {}, problem.name), el('p', { class: 'id' }, problem.folder ?? ''),
                el('div', { class: 'notice bad' }, '这个模组没有加载：' + problem.reason + '。'),
                el('p', { class: 'summary' }, problem.official
                    ? '官方模组的文件和发行记录对不上。重新安装伴侣可以修复。'
                    : problem.installed
                        ? '把这个模组的新副本拖进窗口重新安装，或者卸载它。'
                        : '直接放进模组文件夹的东西不会自动加载。点「改为正式安装」，确认后就能用了；原文件夹会移到备份目录。'),
                el('details', {}, el('summary', {}, '技术细节'), el('pre', {}, problem.messages.join('\n'))),
                el('div', { class: 'mod-actions' },
                    !problem.installed && !problem.official && problem.folder ? el('button', { type: 'button', class: 'btn primary', onclick: () => upload({ adopt: problem.name }) }, '改为正式安装…') : null,
                    el('button', { type: 'button', class: 'btn', onclick: openFolder }, '打开模组文件夹'),
                    problem.installed && !problem.official ? el('button', { type: 'button', class: 'btn danger', onclick: () => confirmUninstall({ id: problem.name, name: problem.name, characters: [] }) }, '卸载…') : null));
            return;
        }
        const mod = state.data.mods.find(item => item.id === key);
        const tags = [
            mod.locked ? el('span', { class: 'mtag official' }, '官方 · 随伴侣提供') : el('span', { class: 'mtag unreviewed', title: '来自本地文件，CL 没有审查过内容' }, '本地安装 · 未经审查'),
            mod.inUse ? el('span', { class: 'mtag running' }, '正在使用') : null,
            mod.enabled ? null : el('span', { class: 'mtag warn' }, '已停用'),
            ...mod.contentWarnings.map(id => el('span', { class: 'mtag warn' }, WARNINGS[id] ?? id)),
        ];
        const saves = mod.characters.reduce((sum, c) => sum + c.saves, 0);
        fill(box, 
            el('h3', {}, mod.name), el('p', { class: 'id' }, mod.id + ' · ' + mod.version),
            el('div', { class: 'tags' }, tags),
            mod.summary ? el('p', { class: 'summary' }, mod.summary) : null,
            el('dl', {},
                el('dt', {}, '作者'), el('dd', {}, mod.authors.join('、') || '未署名'),
                el('dt', {}, '许可'), el('dd', {}, mod.license ?? '未声明'),
                mod.dependencies.length ? [el('dt', {}, '依赖'), el('dd', {}, mod.dependencies.join('、'))] : null),
            el('h4', {}, '包含'),
            el('div', { class: 'mod-content' }, contentItems(mod).length ? contentItems(mod) : el('span', {}, '（没有角色或世界）')),
            !mod.enabled && saves ? el('p', { class: 'sub' }, `停用期间这 ${saves} 个人生不出现在菜单里，存档都还在。`) : null,
            el('div', { class: 'mod-actions' },
                mod.locked ? null : el('button', { type: 'button', class: mod.enabled ? 'btn' : 'btn primary', disabled: state.busy, onclick: () => toggle(mod) }, mod.enabled ? '停用' : '启用'),
                mod.enabled && mod.characters.length ? el('button', { type: 'button', class: 'btn', onclick: goCharacters }, '去选角色 →') : null,
                mod.locked ? null : el('button', { type: 'button', class: 'btn danger', disabled: state.busy, onclick: () => confirmUninstall(mod) }, '卸载…')));
    }

    // replaceChildren would print "null" for skipped optional parts.
    function fill(box, ...nodes) {
        box.replaceChildren(...nodes.flat().filter(node => node != null && node !== false));
    }

    function select(key) {
        state.selected = key;
        for (const row of $('modList').querySelectorAll('[data-mod]')) {
            const on = row.dataset.mod === key;
            row.classList.toggle('selected', on);
            row.setAttribute('aria-pressed', String(on));
        }
        renderDetail();
    }

    // ---- actions ----
    async function withBusy(work) {
        if (state.busy) return;
        state.busy = true;
        render();
        try { return await work(); } finally { state.busy = false; await load(); await onChanged(); }
    }

    async function toggle(mod) {
        await withBusy(async () => {
            const result = await api('/api/mods/enable', { id: mod.id, enabled: !mod.enabled });
            notice($('modNotice'), result.ok ? 'ok' : 'bad', result.message);
        });
    }

    async function openFolder() {
        const result = await api('/api/mods/open-folder', {});
        if (!result.ok) notice($('modNotice'), 'bad', result.message);
    }

    function openDialog(title, body, actions) {
        dialog.replaceChildren(
            el('div', { class: 'dlg-head' }, el('h3', {}, title)),
            el('div', { class: 'dlg-body' }, body),
            el('div', { class: 'dlg-foot' }, actions));
        if (!dialog.open) dialog.showModal();
        dialog.querySelector('.dlg-foot .primary, .dlg-foot .danger, .dlg-foot button')?.focus();
    }

    function closeDialog() {
        if (dialog.open) dialog.close();
    }

    function confirmUninstall(mod) {
        const saves = mod.characters.reduce((sum, c) => sum + c.saves, 0);
        openDialog(`卸载「${mod.name}」？`, [
            el('p', {}, '模组文件会移到伴侣数据目录下的 archive\\mods 备份文件夹，不会直接删除。'),
            saves ? el('p', {}, `它的角色有 ${saves} 个人生存档。存档会保留；重新安装同一个模组后可以继续。`) : null,
        ], [
            el('button', { type: 'button', class: 'btn', onclick: closeDialog }, '取消'),
            el('button', { type: 'button', class: 'btn danger', onclick: async () => {
                closeDialog();
                await withBusy(async () => {
                    const result = await api('/api/mods/uninstall', { id: mod.id });
                    notice($('modNotice'), result.ok ? 'ok' : 'bad', result.message);
                });
            } }, '卸载'),
        ]);
    }

    // ---- install ----
    function readBase64(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
        });
    }

    async function upload(payload) {
        openDialog('正在检查模组', el('p', { class: 'change' }, '读一读里面装了什么', el('span', { class: 'dots' })), []);
        const result = await api('/api/mods/stage', payload);
        if (!result.ok && !result.issues) {
            openDialog('装不上这个模组', el('p', {}, result.message ?? '读取失败。'), [el('button', { type: 'button', class: 'btn', onclick: closeDialog }, '知道了')]);
            return;
        }
        showPreview(result);
    }

    function showPreview(preview) {
        if (!preview.ok) {
            const reasons = [...new Set(preview.issues.map(issue => issue.reason))];
            openDialog(preview.name ? `装不上「${preview.name}」` : '装不上这个模组', [
                el('ul', { class: 'reasons' }, reasons.map(reason => el('li', {}, reason))),
                el('details', {}, el('summary', {}, '技术细节'), el('pre', {}, preview.issues.map(issue => issue.path + ': ' + issue.message).join('\n'))),
            ], [el('button', { type: 'button', class: 'btn', onclick: closeDialog }, '知道了')]);
            return;
        }
        state.stageId = preview.stageId;
        const change = preview.change === 'upgrade' ? `从 ${preview.from} 更新到 ${preview.version}`
            : preview.change === 'same' ? `已经装了 ${preview.version}，将重新安装` : `新模组 · ${preview.version}`;
        const fake = { characters: preview.characters.map(c => ({ ...c, saves: 0 })), worlds: preview.worlds };
        openDialog(preview.change === 'upgrade' ? `更新「${preview.name}」？` : `安装「${preview.name}」？`, [
            el('p', { class: 'change' }, change),
            preview.summary ? el('p', {}, preview.summary) : null,
            el('p', { class: 'sub', style: 'font-size:14px;margin:0' }, '作者：' + (preview.authors.join('、') || '未署名') + ' · 许可：' + (preview.license ?? '未声明')),
            el('div', { class: 'mod-content' }, contentItems(fake)),
            preview.contentWarnings.length ? el('div', { class: 'notice warn' }, '内容提示：' + preview.contentWarnings.map(id => WARNINGS[id] ?? id).join('、')) : null,
            preview.clashes.length ? el('div', { class: 'notice warn' }, `已有同名角色：${preview.clashes.join('、')}。两个都会保留，新建人生时需要选用哪一个。`) : null,
            el('div', { class: 'notice' }, '这个模组来自本地文件，CL 没有审查过它的内容。内容模组只含角色和世界数据，不会在你的电脑上运行程序。'),
        ], [
            el('button', { type: 'button', class: 'btn', onclick: async () => { closeDialog(); await api('/api/mods/cancel', { stageId: state.stageId }); state.stageId = null; } }, '取消'),
            el('button', { type: 'button', class: 'btn primary', onclick: install }, preview.change === 'upgrade' ? '更新' : '安装'),
        ]);
    }

    async function install() {
        const stageId = state.stageId;
        state.stageId = null;
        closeDialog();
        await withBusy(async () => {
            const result = await api('/api/mods/install', { stageId });
            notice($('modNotice'), result.ok ? 'ok' : 'bad', result.message);
            if (result.ok) { state.filter = 'all'; state.selected = result.id; }
        });
    }

    async function fromFiles(files) {
        const list = Array.from(files);
        if (!list.length) return;
        const total = list.reduce((sum, file) => sum + file.size, 0);
        if (total > MAX_BYTES) { notice($('modNotice'), 'bad', '模组太大（上限 40 MiB）。'); return; }
        if (list.length === 1 && /\.zip$/i.test(list[0].name) && !list[0].webkitRelativePath) {
            await upload({ zip: { name: list[0].name, data: await readBase64(list[0]) } });
            return;
        }
        const payload = [];
        for (const file of list) payload.push({ path: file.relativePath || file.webkitRelativePath || file.name, data: await readBase64(file) });
        await upload({ files: payload });
    }

    // Folders dropped from Explorer arrive as entries; walk them and keep paths relative to the drop.
    async function collect(entry, prefix, out) {
        if (entry.isFile) {
            const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
            Object.defineProperty(file, 'relativePath', { value: prefix + entry.name });
            out.push(file);
            return;
        }
        if (!entry.isDirectory) return;
        const reader = entry.createReader();
        for (;;) {
            const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
            if (!batch.length) break;
            for (const child of batch) await collect(child, prefix + entry.name + '/', out);
        }
    }

    async function fromDrop(dataTransfer) {
        const entries = Array.from(dataTransfer.items ?? []).map(item => item.webkitGetAsEntry?.()).filter(Boolean);
        if (!entries.length) return fromFiles(dataTransfer.files);
        const files = [];
        try {
            for (const entry of entries) await collect(entry, '', files);
        } catch {
            notice($('modNotice'), 'bad', '读取拖入的文件失败，请改用「选择文件夹」。');
            return;
        }
        await fromFiles(files);
    }

    // ---- drag and drop anywhere in the window ----
    let depth = 0;
    const hasFiles = event => Array.from(event.dataTransfer?.types ?? []).includes('Files');
    document.addEventListener('dragenter', event => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        depth++;
        $('modDropOverlay').classList.add('show');
    });
    document.addEventListener('dragover', event => { if (hasFiles(event)) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } });
    document.addEventListener('dragleave', event => {
        if (!hasFiles(event)) return;
        depth = Math.max(0, depth - 1);
        if (!depth) $('modDropOverlay').classList.remove('show');
    });
    document.addEventListener('drop', async event => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        depth = 0;
        $('modDropOverlay').classList.remove('show');
        if (state.busy || dialog.open || $('busy').classList.contains('show')) return;
        // Anything dropped on the launcher is treated as a mod; the editor's own file input handles portraits and cards.
        if (event.target.closest?.('input[type=file]')) return;
        await open();
        await fromDrop(event.dataTransfer);
    });

    $('modPickFolder').addEventListener('click', () => $('modFolderInput').click());
    $('modPickZip').addEventListener('click', () => $('modZipInput').click());
    $('modFolderInput').addEventListener('change', async event => { await fromFiles(event.target.files); event.target.value = ''; });
    $('modZipInput').addEventListener('change', async event => { await fromFiles(event.target.files); event.target.value = ''; });
    $('modOpenFolder').addEventListener('click', openFolder);
    dialog.addEventListener('cancel', () => { if (state.stageId) { void api('/api/mods/cancel', { stageId: state.stageId }); state.stageId = null; } });

    async function open() {
        if (!$('mods').classList.contains('active')) {
            notice($('modNotice'), '', '');
            showView('mods');
        }
        await load();
    }

    return { open, load, render, dialogOpen: () => dialog.open };
}
