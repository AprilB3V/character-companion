import { actionSentence, capabilityText } from './trade-context.mjs';

export const isCapabilityQuestion = text => /能(?:不?能|否)?(?:.{0,10})(?:买卖|自动交易|自己交易|再买|交易吗)|(?:有手|没手|有没有手|交易能力|交易权限|交易开关|读取器.{0,6}连接)|(?:开关|权限).{0,16}(?:交易|买卖)|在当铺.{0,8}能做什么/u.test(text);

export function checkedCapability(reply, mode) {
    const fact = capabilityText(mode);
    if (reply === fact) return reply;
    const mentionsOrder = /(?:我|咱|你|玩家).{0,10}(?:买了|卖了|买入了|卖出了)|(?:让我|叫我|告诉我|聊天.{0,3})(?:直接|就能|即可|可以)(?:下单|买|卖)/u.test(reply);
    if (mentionsOrder) return fact;
    const expected = {
        auto: /(?:内柜台|谈判桌).{0,80}(?:自动|判断)|(?:自动|判断).{0,80}(?:内柜台|谈判桌)/su,
        off: /(?:关了|关闭|没开|未开|关着|关掉).{0,16}(?:交易|开关)|(?:自动|开关).{0,14}(?:关了|关闭|没开|未开|关着|关掉)/u,
        unbound: /(?:没|未|没有).{0,8}(?:绑定|关联)/u,
        disconnected: /(?:没|未|断|失|过期|无法).{0,12}(?:连接|连上|现场|读取|读档)|(?:连接|读取器|快照).{0,12}(?:断|过期|失效|没连)/u,
        desktop: /桌面/u, noModel: /模型/u, unverified: /(?:未|没|无法|尚).{0,8}(?:确认|识别)/u,
    };
    const contradicts = mode === 'auto'
        ? /(?:不能|没法|无法|还没|未开启).{0,4}(?:自动交易|自动买卖)|没(?:有)?手/u.test(reply)
        : /(?:我(?:会|能|可以)|仍能|照常|能够)(?:直接|自动)(?:买|卖|交易|成交)|交易.{0,8}(?:已开启|开着)/u.test(reply);
    return expected[mode]?.test(reply) && !contradicts && (mode === 'auto' || !claimsTradeCapability(reply)) ? reply : fact;
}

const NO_EVIDENCE = '这笔我手上没记录，谁经手的、最后成没成，我说不准。';
const CLAIM = /(?:是我(?:买|卖|收|操作|付|拿|经手)|我(?:自己|亲自|自动)?(?:下的单|经手|付的款|收的货|拿下|收下|出手)|(?:我|帮你|替你).{0,20}(?:买下|买了|买入|卖了|卖出|卖掉|成交了|下单了|转了单|转单了|付款了|转账了|支付了)|(?:买|卖|收|操作|经手)的就是我)/u;
const HISTORY = /谁.{0,14}(?:买|卖|下单|成交|经手)|(?:买|卖|成交|下单).{0,16}(?:谁|理由|原因|你吗|你做的)|(?:为什么|为啥|怎么会|刚才|刚刚|上次|上回|之前|有没有|是你|你自己).{0,16}(?:买|卖|成交|下单)|你(?:买|卖)了|(?:这笔|这单).{0,12}(?:你|成功|完成|状态|理由|进度)|(?:你|谁)经手的/u;
const ATTRIBUTION = /(?:谁|你|我|咱|鲸鲸)(?:自己|亲自|刚才|刚刚)?(?:收|卖|买|经手)(?:下|走|了|完)?的|(?:收|出手|经手).{0,8}(?:谁|你吗|你么)|(?:为啥|为什么).{0,12}(?:收|拿下)|(?:谁|哪位).{0,12}(?:收|付|拿下)/u;
export const isTradeHistory = text => {
    if (/^(?:我|我们|玩家|店主)(?:刚|刚才|已经)?(?:给你|替你|帮你)?(?:买了|卖了|收了)/u.test(text)
        && !/[?？]|谁|为什么|对吗|记得吗/u.test(text)) return false;
    return HISTORY.test(text) || ATTRIBUTION.test(text);
};

const TRADE_OPERATION = /(?:买卖|交易|收购|接单|下单|出手|操作游戏|柜台.{0,4}(?:买|卖))/u;
const CAPABILITY_INQUIRY = /能否|会不会|能不能|还[能会]|可以|允许|权限|授权|开关|连接|绑定/u;
const BALANCE = /账[上面本户]|余额|现金|金币|资金|(?:现在|这局|手头|一共|还[剩有]).{0,12}(?:多少钱|几块钱)/u;
const INVENTORY = /库存|库里|货架|包里/u;
const ASKS_VALUE = /多少|几[件个种张块枚]|还[剩有]|看看|看[到见]|查[查看]|[?？]|呢/u;
const GENERAL_TASK = /(?:写|做|设计|拟|制作|解释|翻译).{0,20}(?:模板|表格|范文|例句|术语)|(?:模板|范文).{0,6}(?:怎么|如何)/u;
const FOLLOW_UP = /^(?:那|所以|然后)?(?:现在|刚才|刚刚|后来|当时)?(?:那[个笔单]|这[个笔单]|还剩多少|还有多少|为什么)?(?:呢|吗|么)[啊？?。！! ]*$/u;

export function claimsTradeCapability(reply) {
    return /(?:我|这[里边]|系统|自动交易).{0,8}(?:还会|可以|能够|照常|会继续|能替你|会替你|已开启|开着).{0,12}(?:接单|下单|买卖|买入|卖出|出手|交易)|(?:照常|仍能|还能)(?:自动)?(?:接单|下单|交易)|自动交易.{0,6}(?:已开启|开着|生效)/u.test(reply);
}

/** A short follow-up can refer only to a question in this same conversation. */
export function tradeQuestion(text, turns) {
    const previousText = FOLLOW_UP.test(text) && turns.findLast(turn => !FOLLOW_UP.test(turn.text))?.text;
    const subject = previousText ? previousText + '\n' + text : text;
    if (GENERAL_TASK.test(subject)) return { topic: null, subject: text };
    if (isTradeHistory(subject)) return { topic: 'history', subject };
    if (isCapabilityQuestion(subject) || (TRADE_OPERATION.test(subject) && CAPABILITY_INQUIRY.test(subject))) return { topic: 'capability', subject };
    if ((BALANCE.test(subject) || INVENTORY.test(subject)) && /(?:旧账|当时|上次|上回|昨天|之前)/u.test(subject)
        && !/(?:现在|当前|这局|还有|还剩)/u.test(subject)) {
        return { topic: 'recollection', subject };
    }
    if (INVENTORY.test(subject) && ASKS_VALUE.test(subject)) return { topic: 'inventory', subject };
    if (BALANCE.test(subject) && ASKS_VALUE.test(subject)) return { topic: 'balance', subject };
    if (/收了什么|读档现场|当前报价|这笔报价/u.test(subject)) return { topic: 'scene', subject };
    return { topic: null, subject: text };
}

export function balanceReply(scene, entry, question, items) {
    const current = scene ? '游戏里刚看到的现金是 ' + scene.cash + '。'
        : entry === 'desktop' ? '我在桌面这边看不到这局现在有多少钱。' : '这局现在的账我看不到。';
    if (!scene && /从哪|来源|刚才|旧账|上[次回]/u.test(question)) {
        const notes = items.filter(row => row.kind === 'marker' && /旧账|历史读数|历史观察/u.test(row.text));
        const values = new Set(notes.flatMap(row => [...row.text.matchAll(/(?:现金|余额)[\s：:为是]*(\d+(?:\.\d+)?)/gu)].map(match => match[1])));
        if (values.size === 1) return current + '你之前带回来的旧账上写的是 ' + [...values][0] + '，那是当时的数。';
    }
    // Keep the other half of a mixed recall/balance question tied to its own visible source.
    const kind = /标记|留下|留了/u.test(question) ? 'marker' : /约定|约好|答应/u.test(question) ? 'promise' : null;
    const world = /桌面/u.test(question) ? 'desktop' : /当铺/u.test(question) ? 'probably-stolen' : null;
    const candidates = items.filter(row => row.kind === kind && (!world || row.sourceWorld === world));
    const item = candidates.length === 1 ? candidates[0] : null;
    if (!item) return current;
    const source = item.sourceWorld === 'desktop' ? '桌面' : '当铺';
    return current + '你在' + source + (kind === 'marker' ? '留的话' : '跟我约的') + '是「' + item.text + '」。';
}

export function selectActions(records, text) {
    const unique = new Map(records.map(record => [record.eventId || record.commandId, record]));
    const rows = [...unique.values()];
    const named = rows.filter(row => row.itemName && text.includes(row.itemName));
    // Resolve a pronoun only when the question contains no outstanding item name.
    // In particular "刚才那本书" must not resolve to the only known command for a lamp.
    const remainder = text.replace(/\d+(?:元|块钱|块)?|请问|告诉我|上一笔|最近|最后|刚才|刚刚|之前|上回|上次|那天|今天|昨天|当时|这笔|那笔|这单|那单|这次|那次|东西|商品|货物|交易|成交|价格|操作|经手|理由|原因|为什么|为啥|怎么|什么|有没有|是不是|自己|自动|已经|成功|完成|状态|进度|买入|卖出|收下|拿下|下单|[谁你我它的这那笔单货个件是有没了多少钱买卖收吗呢么啊呀就做过把给替帮还想要]|[\s\p{P}]/gu, '');
    let relevant = named.length ? named : isTradeHistory(text) && remainder ? [] : rows;
    const prices = new Set(text.match(/\d+/gu) ?? []);
    if (prices.size) relevant = relevant.filter(row => prices.has(String(row.price)));
    if (!named.length && /上一笔|最后一[笔单]|最近一[笔单]/u.test(text)) {
        relevant = relevant.filter(row => row.status === 'succeeded').slice(-1);
    }
    return relevant.slice(-12);
}

function compact(text) { return text.replace(/[\s，,。！？!?：:「」“”"、]/gu, ''); }

// Match the named object on both sides. A shared item name is evidence of a mention only.
function tradeItemNames(text) {
    const names = new Set();
    for (const clause of text.split(/[。！？!?；;，,：:\n]/u)) {
        const phrase = clause.trim().replace(/^.*(?:我说过|我说|听说|记得|提到过|提到)/u, '');
        const fronted = phrase.match(/^(.{1,40}?)(?:到底|究竟)?是(?:谁|你|我|玩家|店主|鲸鲸).{0,16}(?:买|卖|收|售)/u);
        const direct = phrase.match(/(?:买下|买入|买走|购入|收下|卖出|卖掉|售出|买|卖)(?:了|过)?(.{1,40}?)(?:[吗么呢吧])?$/u);
        const name = (fronted ?? direct)?.[1].trim().replace(/^(?:这|那|一)[件个只本把张支盏]/u, '');
        if (name && /^[\p{L}\p{N}][\p{L}\p{N} -]{0,39}$/u.test(name)
            && !/^(?:的|来的|出去的|这笔|那笔|东西|货物|商品|什么|它)$/u.test(name)) names.add(name);
    }
    return names;
}

export function playerTradeMention(question, markers) {
    const names = [...tradeItemNames(question)];
    if (names.length === 1 && markers.some(marker => tradeItemNames(marker).has(names[0]))) {
        return '你之前跟我提到过这件货，但我手上没有成交记录，没法确认谁买的、成没成。';
    }
    return null;
}

// Permit common, unambiguous paraphrases as well as the full verified statements.
// A purchase reason can enter an accepted claim only by matching the recorded decision.
function verifiedPhrases(row, question, soleReference) {
    const verb = row.action === 'buy' ? '买' : '卖';
    const phrases = [actionSentence(row)];
    if (row.status !== 'succeeded' || row.actor !== 'self') return phrases;
    const names = [row.itemName];
    if (question.includes(row.itemName)) names.push('这笔', '这单', '它');
    for (const name of names) {
        const claims = [`${name}是我${verb}的`, `是我${verb}的${name}`, `我${verb}了${name}`, `我自动${verb}了${name}`];
        if (question.includes(row.itemName) || soleReference) claims.push(`是我${verb}的`, `对，是我${verb}的`);
        for (const claim of claims) {
            phrases.push(claim, claim + '，成交价' + row.price);
            if (row.decisionMode === 'model' && row.note) phrases.push(claim + '，因为' + row.note, claim + '，当时的理由是' + row.note, claim + '。当时的判断是：' + row.note);
        }
    }
    return phrases;
}

export function checkedTradeReply(reply, question, rows, unavailable) {
    const historical = isTradeHistory(question);
    const prose = reply.replace(/[「“"][^「」“”"]*[」”"]/gu, '');
    const assertion = prose.split(/[。！？!?；，,\n]/u).some(part =>
        (CLAIM.test(part) || ATTRIBUTION.test(part) || /(?:你|玩家|店主|他|我|咱).{0,12}(?:买了|卖了|收了|买入了|卖出了|下单了)|(?:我|咱).{0,8}(?:拿下了|搞定了|经手了)|已经成交|成交了|买好了|卖掉了/u.test(part))
        && !/(?:我没有|我没|不能|无法|没法|并未|假设|如果|要是)/u.test(part));
    const lines = rows.map(actionSentence);
    const soleReference = historical && rows.length === 1 && /这笔|那笔|这单|那单|刚才|上一笔|刚刚/u.test(question);
    const target = soleReference ? rows : rows.filter(row => question.includes(row.itemName));
    const ambiguous = target.some(a => target.some(b => a.itemName === b.itemName && actionSentence(a) !== actionSentence(b)));
    const normalized = compact(reply);
    if (!target.length && rows.length > 1 && /这笔|那笔|这单|那单/u.test(question) && historical) {
        return '能对上的记录有好几笔。你指哪件货、哪个价格？';
    }
    if (ambiguous && historical) {
        if (lines.every(line => normalized.includes(compact(line))) && !lines.reduce((rest, line) => rest.replace(compact(line), ''), normalized)) return reply;
        return lines.join('\n');
    }
    if (rows.some(row => verifiedPhrases(row, question, soleReference).some(phrase => compact(phrase) === normalized))) return reply;
    if (historical || assertion || lines.some(line => reply.includes(line))) {
        const remaining = lines.reduce((rest, line) => rest.replaceAll(compact(line), ''), normalized);
        if (!remaining || /^(?:我)?(?:不清楚|不知道|无法确认|没有能确认这笔经手人和结果的记录)$/u.test(remaining)) return reply;
        if (target.length) return [...new Set(target.map(actionSentence))].join('\n');
        if (historical) return NO_EVIDENCE;
        return unavailable;
    }
    return reply;
}
