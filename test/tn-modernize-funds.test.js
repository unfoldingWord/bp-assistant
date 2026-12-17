// tn-modernize: an OpenRouter run pauses when the money runs out and carries on
// after the top-up, sending the same request again (auto top-up adds $22 at $3).
'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');

process.env.OPENROUTER_API_KEY = 'test-key';
delete process.env.OPENROUTER_RETENTION_KEY;
process.env.TN_MODERNIZE_FUNDS_POLL_S = '0';
const models = require('../scripts/tn-modernize/models');

const json = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
let calls, balance, logs;
const credits = () => json(200, { data: { total_credits: 100, total_usage: 100 - balance } });
const key = () => json(200, { data: { limit: 220, limit_remaining: 150, budgets: [{ remaining_usd: 200 }] } });
const reply = json(200, { choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }], usage: { cost: 0.01 } });

beforeEach(() => {
  calls = []; logs = [];
  models._io.sleep = async () => { balance += 25; }; // each wait, the top-up lands
  models._io.log = (m) => logs.push(m);
});

test('402 pauses, waits for the top-up, then resends the same request', async () => {
  balance = 0.5;
  let sent = 0;
  models._io.fetch = async (url) => {
    calls.push(url);
    if (url.endsWith('/credits')) return credits();
    if (url.endsWith('/key')) return key();
    sent++;
    return sent === 1 ? json(402, { error: { message: 'Insufficient credits' } }) : reply;
  };
  const r = await models.openrouter({ model: 'deepseek/deepseek-v4-pro', system: 's', prompt: 'p' });
  assert.equal(r.text, '{"ok":true}');
  assert.equal(sent, 2, 'the request is sent again after the top-up');
  assert.ok(logs.some((m) => m.includes('PAUSED')) && logs.some((m) => m.includes('back')));
});

test('a key limit error is treated as out of money, not a bad request', () => {
  assert.ok(models.isFundsError(403, '{"error":{"message":"Key limit exceeded"}}'));
  assert.ok(models.isFundsError(402, ''));
  assert.ok(!models.isFundsError(400, '{"error":"bad model"}'));
  assert.ok(!models.isFundsError(429, '{"error":"rate limited"}'));
});

test('waitForFunds returns at once when every limit has money', async () => {
  balance = 10;
  models._io.fetch = async (url) => (url.endsWith('/credits') ? credits() : key());
  const f = await models.waitForFunds('test-key');
  assert.equal(f.usd, 10);
  assert.deepEqual(logs, []);
});

test('the smallest of credit, key limit and budget decides', async () => {
  balance = 50;
  models._io.fetch = async (url) => (url.endsWith('/credits') ? credits() : json(200, { data: { limit_remaining: 0.2, budgets: [] } }));
  models._io.sleep = async () => { throw new Error('stop'); };
  await assert.rejects(models.waitForFunds('test-key'), /stop/);
  assert.ok(logs[0].includes('"key":0.2'));
});

test('gives up after the wait limit with a clear message', async () => {
  process.env.TN_MODERNIZE_FUNDS_WAIT_H = '0';
  balance = 0;
  models._io.fetch = async (url) => (url.endsWith('/credits') ? credits() : key());
  models._io.sleep = async () => {};
  await assert.rejects(models.waitForFunds('test-key'), /funds still below \$1/);
  delete process.env.TN_MODERNIZE_FUNDS_WAIT_H;
});

test('the rewrite key wins over an exported review key', () => {
  process.env.OPENROUTER_RETENTION_KEY = 'rewrite-key';
  try { assert.strictEqual(models.orKey(), 'rewrite-key'); } finally { delete process.env.OPENROUTER_RETENTION_KEY; }
});
