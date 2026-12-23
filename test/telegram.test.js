import test from 'node:test';
import assert from 'node:assert/strict';
import { startTelegramWorker } from '../src/telegram.js';

for (const ok of [true, false]) {
  test(ok ? 'marks accepted alert delivered' : 'reschedules Telegram failure', async () => {
    let next;
    const q = {
      dueAlerts: async () => [{ event_id: 'order', body: 'test' }],
      claimAlert: async () => 1,
      finishAlert: async (_id, _lease, value) => { next = value; },
    };
    const stop = startTelegramWorker({ telegramToken: 'test', telegramChat: '-1' }, q, { warn() {} }, async (_url, options) => {
      assert.deepEqual(JSON.parse(options.body), { chat_id: '-1', text: 'test' });
      return { ok, json: async () => ({ ok }) };
    });
    await stop();
    assert.ok(ok ? next === -1 : next > Date.now());
  });
}
