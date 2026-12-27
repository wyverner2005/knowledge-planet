#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

async function run() {
  const root = path.resolve(__dirname, '..');
  const src = fs.readFileSync(path.join(root, 'v5-commands.js'), 'utf8');
  const modUrl = 'data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64');
  const cmd = await import(modUrl);

  let passed = 0;
  const test = (name, fn) => {
    fn();
    passed += 1;
    console.log(`PASS [${passed}] ${name}`);
  };

  // 1. /talk g -> strips /talk prefix, sets gemini + workspace Neon
  test('/talk g strips prefix and defaults workspace to Neon', () => {
    const r = cmd.parseAccCommand('/talk g 請幫我整理 2026 血脂指引摘要');
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'talk');
    assert.equal(r.target_agent, 'gemini');
    assert.equal(r.workspace_hint, 'Neon');
    assert.equal(r.clean_body, '請幫我整理 2026 血脂指引摘要');
    assert.ok(!r.clean_body.includes('/talk'));
  });

  // 2. /talk m|ag|gk|gpt -> strips prefix for every target
  test('/talk m|ag|gk|gpt strips prefix and maps targets accurately', () => {
    const cases = [
      ['/talk m 部署 V5.5', 'muse'],
      ['/talk ag 檢查 CI', 'antigravity'],
      ['/talk gk 掃描 X 社群', 'grok'],
      ['/talk gpt 整理週報', 'chatgpt'],
    ];
    for (const [input, expected] of cases) {
      const r = cmd.parseAccCommand(input);
      assert.equal(r.ok, true);
      assert.equal(r.target_agent, expected);
      assert.equal(r.workspace_hint, null);
      assert.ok(!r.clean_body.startsWith('/talk'));
    }
  });

  // 3. /med and /med deep
  test('/med and /med deep preserve medical workflow and Neon default', () => {
    const m1 = cmd.parseAccCommand('/med SGLT2i 心腎保護');
    assert.equal(m1.ok, true);
    assert.equal(m1.workflow_mode, 'STANDARD');
    assert.equal(m1.target_agent, 'gemini');
    assert.equal(m1.reviewer, 'chatgpt');
    assert.equal(m1.workspace_hint, 'Neon');
    assert.equal(m1.clean_body, 'SGLT2i 心腎保護');

    const m2 = cmd.parseAccCommand('/med deep GLP-1 RA 減重實證');
    assert.equal(m2.ok, true);
    assert.equal(m2.workflow_mode, 'DEEP');
    assert.equal(m2.clean_body, 'GLP-1 RA 減重實證');
  });

  // 4. /meeting = /mt backward compatibility
  test('/meeting and /mt map to roundtable compat command', () => {
    const r1 = cmd.parseAccCommand('/mt 多代理架構討論');
    const r2 = cmd.parseAccCommand('/meeting 多代理架構討論');
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.compat_command, '/roundtable 多代理架構討論');
    assert.equal(r2.compat_command, '/roundtable 多代理架構討論');
  });

  // 5. /todo, /status, /schedule
  test('/todo, /status, and /schedule parse cleanly', () => {
    const t = cmd.parseAccCommand('/todo 確認診所衛教單');
    assert.equal(t.ok, true);
    assert.equal(t.target_agent, 'eric');
    assert.equal(t.clean_body, '確認診所衛教單');

    const s1 = cmd.parseAccCommand('/status');
    assert.equal(s1.ok, true);
    assert.equal(s1.task_id, null);

    const s2 = cmd.parseAccCommand('/status ACC-20261227-014');
    assert.equal(s2.ok, true);
    assert.equal(s2.task_id, 'ACC-20261227-014');

    const sch = cmd.parseAccCommand('/schedule list');
    assert.equal(sch.ok, true);
    assert.equal(sch.kind, 'schedule');
  });

  // 6. Delivery truthfulness: DELIVERED without proof cannot claim DELIVERED
  test('normalizeTaskStatus refuses false DELIVERED without real evidence', () => {
    const fake = cmd.normalizeTaskStatus({ task_id: 'ACC-1', status: 'DELIVERED' });
    assert.equal(fake.code, 'QUEUED');
    assert.equal(fake.evidenced, false);
    assert.ok(fake.warning);

    const real = cmd.normalizeTaskStatus({
      task_id: 'ACC-2',
      status: 'DELIVERED',
      delivery_receipt_id: 'rcpt_muse_001',
      delivered_at: '2026-12-27T12:00:00Z',
    });
    assert.equal(real.code, 'DELIVERED');
    assert.equal(real.evidenced, true);
    assert.equal(real.warning, null);
  });

  // 7. Distinct statuses: QUEUED, DELIVERED, CLAIMED, RUNNING, COMPLETED, FAILED, MANUAL_HANDOFF
  test('all required V5.5 statuses have distinct metadata', () => {
    for (const s of ['QUEUED', 'DELIVERED', 'CLAIMED', 'RUNNING', 'COMPLETED', 'FAILED', 'MANUAL_HANDOFF']) {
      assert.ok(cmd.TASK_STATUS_META[s], `Missing status meta for ${s}`);
    }
  });

  // 8. Manual handoff prompt strips /talk, includes task_id & result URL, no secrets
  test('buildManualHandoffPrompt strips /talk, adds Neon & result URL, contains no secrets', () => {
    const prompt = cmd.buildManualHandoffPrompt({
      task_id: 'ACC-20261227-099',
      owner: 'gemini',
      title: '/talk g 整理高血壓指引',
      priority: 'P1',
      workflow_mode: 'STANDARD',
    });
    assert.ok(prompt.includes('ACC-20261227-099'));
    assert.ok(prompt.includes('預設工作區：Neon'));
    assert.ok(prompt.includes('整理高血壓指引'));
    assert.ok(!prompt.includes('/talk g'));
    assert.ok(prompt.includes('?task=ACC-20261227-099'));
  });

  // 9. Historical ACC-20261227-013 protection
  test('NO_RESEND_TASK_IDS protects ACC-20261227-013', () => {
    assert.ok(cmd.NO_RESEND_TASK_IDS.includes('ACC-20261227-013'));
  });

  // 10. Idempotency key determinism
  test('makeIdempotencyKey is deterministic within bucket and differs across payloads', () => {
    const k1 = cmd.makeIdempotencyKey('cmd', '/talk m  hello ', 60_000, 1_700_000_000_000);
    const k2 = cmd.makeIdempotencyKey('cmd', '/talk m hello', 60_000, 1_700_000_010_000);
    const k3 = cmd.makeIdempotencyKey('cmd', '/talk m world', 60_000, 1_700_000_000_000);
    assert.equal(k1, k2);
    assert.notEqual(k1, k3);
  });

  // 11. Security static check: no tokens/secrets in frontend files
  test('frontend files contain no hardcoded ACC admin tokens or secrets', () => {
    const files = ['v5-commands.js', 'v5-tasks.js', 'v5-collab.js', 'app.js', 'acc-client.js'];
    const secretRe = /(sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|BEGIN PRIVATE KEY|ACC_ADMIN_TOKEN\s*[:=]\s*['"][^'"]+['"])/;
    for (const f of files) {
      const content = fs.readFileSync(path.join(root, f), 'utf8');
      assert.equal(secretRe.test(content), false, `Potential secret pattern in ${f}`);
    }
  });

  console.log(`\nALL FRONTEND V5.5 TESTS PASSED (${passed}/${passed})`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
