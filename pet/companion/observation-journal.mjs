import { dayKey } from './model.mjs';

const $ = id => document.getElementById(id);
const CATEGORIES = {
    coding: '编程', browsing: '浏览', video: '视频', gaming: '游戏', meeting: '会议',
    chat: '聊天', office: '办公', other: '其他', private: '隐私窗口', skipped: '已跳过',
};

function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
}

export function createObservationJournal({ call, isActive, shell }) {
    let revision = 0;
    let pendingDelete = null;
    let lastRender = '';
    let deleting = false;
    const day = $('observeDay');
    const dialog = $('observeDelete');
    const log = $('observeLog');
    const dream = $('observeDream');
    const tags = $('observeTags');
    const counts = $('observeCounts');
    const notice = $('observeNotice');
    day.max = day.value = dayKey(Date.now());
    day.onchange = () => {
        revision++;
        lastRender = '';
        log.replaceChildren();
        $('clearObserveDay').disabled = true;
        if (day.validity.valid && day.value) refresh();
    };
    $('observeOpen').hidden = !shell;
    $('observeOpen').onclick = () => shell?.send('observeOpen');

    function askDelete(params, question, detail) {
        if (!isActive() || deleting || dialog.open) return;
        pendingDelete = new URLSearchParams(params);
        $('deleteQuestion').textContent = question;
        $('deleteDetail').textContent = detail;
        dialog.showModal();
    }

    function removeButton(id, name) {
        const button = element('button', 'observe-remove', '删除');
        button.type = 'button';
        button.setAttribute('aria-label', '删除' + name);
        button.onclick = () => askDelete({ id }, '删除' + name + '？', '删除后无法恢复。');
        return button;
    }

    function renderList(list, entries, dreaming) {
        const emptyText = dreaming ? '还没有留下的梦。' : '这天还没有观察记录。';
        const sorted = [...entries].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
        list.replaceChildren(...sorted.map(item => {
            const row = document.createElement('li');
            const date = new Date(item.at);
            const stamp = (dreaming ? dayKey(date) + ' ' : '') + date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
            const name = dreaming ? '这条梦境' : '这条观察';
            row.append(removeButton(item.id, name));
            const details = [stamp, CATEGORIES[item.category]];
            if (item.requested) details.push('主动看');
            if (!item.skipped) {
                details.push(item.app);
                if (typeof item.sentToModel === 'boolean') details.push(item.sentToModel ? '已发给模型' : '仅在本机');
            }
            row.append(element('span', 'stamp', details.filter(Boolean).join(' · ')));
            row.append(item.skipped ? '跳过：' + item.skipped : item.summary);
            if (!item.skipped && item.utterance) row.append(element('span', 'remark', '她说：“' + item.utterance + '”'));
            return row;
        }));
        if (!sorted.length) list.append(element('li', 'empty', emptyText));
    }

    function renderTags(interests) {
        tags.replaceChildren(...interests.map(({ tag, weight }) => {
            const name = Object.hasOwn(CATEGORIES, tag) ? CATEGORIES[tag] : tag;
            const chip = element('span', 'chip', name);
            chip.title = '兴趣权重 ' + Number(weight).toFixed(1);
            chip.append(removeButton('interest:' + tag, '标签“' + name + '”'));
            return chip;
        }));
        if (!interests.length) tags.append(element('p', 'empty', '还没有兴趣标签。'));
    }

    function reset() {
        revision++;
        lastRender = '';
        day.disabled = true;
        $('clearObserveDay').disabled = $('clearObserveAll').disabled = true;
        pendingDelete = null;
        if (dialog.open) dialog.close();
        counts.hidden = true;
        for (const node of [log, dream, tags]) node.replaceChildren();
    }

    async function refresh() {
        if (!isActive() || !day.validity.valid || !day.value) return;
        const request = ++revision;
        day.max = dayKey(Date.now());
        try {
            const [daily, dreams, interests] = await Promise.all([
                call('/api/observe/log?day=' + encodeURIComponent(day.value)),
                call('/api/observe/dream'),
                call('/api/observe/interests'),
            ]);
            if (revision !== request || !isActive()) return;
            counts.hidden = !interests.counts;
            if (interests.counts) counts.textContent = '今天看图 ' + interests.counts.images + ' 次 / 思考 ' + interests.counts.thinks + ' 次';
            const snapshot = JSON.stringify([day.value, daily.entries, dreams.entries, interests.interests]);
            if (lastRender !== snapshot) {
                renderList(log, daily.entries, false);
                renderList(dream, dreams.entries, true);
                renderTags(interests.interests);
                lastRender = snapshot;
            }
            notice.hidden = true;
            day.disabled = false;
            $('clearObserveDay').disabled = !daily.entries.length;
            $('clearObserveAll').disabled = false;
        } catch (error) {
            if (revision !== request || !isActive()) return;
            reset();
            day.disabled = false;
            notice.textContent = error.status === 404 ? '这个入口尚未启用屏幕观察。' : '观察记录暂时打不开。';
            notice.hidden = false;
        }
    }

    $('clearObserveDay').onclick = () => askDelete({ day: day.value }, '清空当天的观察？', day.value + ' 的观察记录将被删除。');
    $('clearObserveAll').onclick = () => askDelete({ all: '1' }, '清空全部观察？', '所有日期的观察记录、梦境和兴趣标签都将被删除。');
    $('deleteCancel').onclick = () => dialog.close();
    dialog.onclose = () => { pendingDelete = null; };
    $('deleteConfirm').onclick = async () => {
        if (!isActive() || !pendingDelete || deleting) return;
        const query = pendingDelete.toString();
        deleting = true;
        dialog.close();
        try {
            await call('/api/observe/log?' + query, undefined, 'DELETE');
            await refresh();
        } catch {
            if (isActive()) {
                notice.textContent = '删除失败，请再试一次。';
                notice.hidden = false;
            }
        } finally {
            deleting = false;
        }
    };
    return { refresh, reset };
}
