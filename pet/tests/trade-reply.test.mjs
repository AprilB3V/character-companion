import assert from 'node:assert/strict';
import test from 'node:test';
import { actionSentence, receiptAction, TradeJournal } from '../trade-context.mjs';
import { balanceReply, checkedTradeReply, selectActions } from '../trade-reply.mjs';

test('price and item select the verified command before the history limit', t => {
    const journal = new TradeJournal(':memory:');
    t.after(() => journal.close());
    for (let price = 1; price <= 15; price++) {
        const entry = { commandId: String(price), runId: '1:first', sessionId: 'reader', source: 'auto',
            decisionMode: 'model', action: 'buy', itemName: '台灯', itemId: 'lamp', price };
        journal.save('owner-a', { ...entry, status: 'pending' });
        journal.save('owner-a', { ...entry, status: 'succeeded', eventId: 'reader:' + price });
        const receipt = { ...entry, readerSession: 'reader', type: 'item_bought', eventId: 'ps-event:reader:' + price, amount: price };
        assert.equal(receiptAction(receipt, journal, 'owner-a').actor, 'self');
    }
    const question = '1元那笔台灯是谁买的？';
    const match = selectActions(journal.history('owner-a', '1:first', question), question);
    assert.deepEqual(match.map(row => row.price), [1]);
    for (const query of ['这笔是你买的吗？', '刚才是谁买的？', '上一笔谁买的？']) {
        assert.equal(checkedTradeReply('对，是我买的。', query, selectActions(match, query)), '对，是我买的。');
    }
    assert.deepEqual(journal.history('owner-b', '1:first', question), []);
    assert.deepEqual(journal.history('owner-a', '1:other', question), []);
    assert.equal(checkedTradeReply('谢谢，我很喜欢！', '我给你买了一束花。', match), '谢谢，我很喜欢！');
    const unknown = '这本书谁买的？';
    assert.doesNotMatch(checkedTradeReply(actionSentence(match[0]), unknown, selectActions(match, unknown)), /台灯|我自动/);
    for (const query of ['刚才那本书是谁买的？', '上一笔30元的书是谁买的？', '这笔30元是谁买的？']) {
        assert.deepEqual(selectActions(match, query), []);
        assert.notEqual(checkedTradeReply('是我买的。', query, []), '是我买的。');
    }
});
test('a visible old balance marker stays a player source and never supplies the current reading', () => {
    const query = '账上还有多少钱？你是从哪里知道的？';
    const old = { kind: 'marker', sourceWorld: 'desktop', text: '旧账摘录（读取器历史观察）：现金 380。' };
    assert.equal(balanceReply(null, 'desktop', query, [old]), '我在桌面这边看不到这局现在有多少钱。你之前带回来的旧账上写的是 380，那是当时的数。');
    assert.doesNotMatch(balanceReply(null, 'desktop', query, [old, { ...old, text: '旧账余额 408。' }]), /380|408/);
    assert.equal(balanceReply({ cash: 430 }, 'probably-stolen', query, [old]), '游戏里刚看到的现金是 430。');
});
