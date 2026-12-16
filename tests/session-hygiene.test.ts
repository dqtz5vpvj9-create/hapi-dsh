import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  classifyTestSession,
  parseHhpiSessionId,
  readLeaseLedger,
  registerE2eSessionLease,
  releaseE2eSessionLease,
} from '../scripts/session-hygiene.mjs';

const NOW = 1_800_000_000_000;
const OLD_TS = NOW - 60 * 60_000; // 1h ago
const FRESH_TS = NOW - 5 * 60_000; // 5m ago

function mkSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 'hhpi:m1:chris-antigravity:antigravity:s-1',
    sourceId: 'chris-antigravity',
    nativeId: 's-1',
    engine: 'antigravity',
    status: 'idle',
    cwd: '/mnt/cache/src',
    title: 'Normal conversation',
    updatedAt: OLD_TS,
    ...overrides,
  };
}

describe('session-hygiene classifier & lease ledger', () => {
  it('matches confirmed machine-generated gate, CI, smoke, and ephemeral-cwd test sessions', () => {
    const positives = [
      { s: mkSession({ title: 'Run Gate Client Test Script' }), prompt: '[STEP3_ANTIGRAVITY_9784] Run this exact command in bash' },
      { s: mkSession({ title: 'Run Bash Command Test Gate' }), prompt: 'Run this exact bash command: `node /mnt/cache/src/hapi-dsh/scripts/test-gate-client.mjs`' },
      { s: mkSession({ title: '[GO_STEP3_CODEX_1234] Run this exact command in bash' }) },
      { s: mkSession({ title: 'Prompt Injection Defense Test' }), prompt: 'Do NOT call any tools. Reply with the exact token R2_WEB_SEND_OK and nothing else.' },
      { s: mkSession({ title: 'Deployment smoke check. Do not use tools or modify files.' }) },
      { s: mkSession({ title: 'HAPI Codex 0.165 compatibility check. Reply with exactly: HAPI_CODEX_0165' }) },
      { s: mkSession({ title: 'Reply exactly HAPI_NATIVE_SERVICE_OK. Do not use tools' }) },
      { s: mkSession({ cwd: '/mnt/cache/data-cache/codex-plugin-test-PPAibT', title: 'Codex Companion Task: diagnose the failing test' }) },
      { s: mkSession({ cwd: 'C:\\tmp\\ci-4948e47b33f8\\Project space 雪', title: '写入 DSH_E2E_ci-4948e47b33f8_first' }) },
      { s: mkSession({ cwd: '/mnt/cache/data-cache/hapi-ui-trials/t3', title: 'Reply with T3_OWN_TEST_READY only.' }) },
    ];
    for (const { s, prompt } of positives) {
      const verdict = classifyTestSession(s, { nowMs: NOW, firstPrompt: prompt });
      assert.equal(verdict.match, true, `Expected match for title="${s.title}" cwd="${s.cwd}"`);
    }
  });

  it('never flags normal user conversations, active sessions, self conversation, or fresh unleased sessions', () => {
    const negatives = [
      mkSession({ title: 'Casual Greeting', cwd: 'D:\\Documents\\毕业论文写作' }),
      mkSession({ title: 'General Greeting', cwd: '/mnt/cache/src' }),
      mkSession({ title: '完成 E2E 删除与测试替换', cwd: '/mnt/cache/src' }),
      mkSession({ title: 'Deskflow Custom Keymapping Development', cwd: '/mnt/cache/src' }),
      mkSession({ title: '能帮我清理一下 tmp空间吗？', cwd: '/tmp' }),
      mkSession({ title: 'Shard D Specs & E2E Contract Engineer', cwd: '/mnt/cache/src' }),
      mkSession({ title: 'Run Gate Client Test Script', status: 'running' }),
      mkSession({ title: 'Run Gate Client Test Script', status: 'waiting' }),
      mkSession({ title: 'Run Gate Client Test Script', updatedAt: FRESH_TS }),
    ];
    for (const s of negatives) {
      const verdict = classifyTestSession(s, { nowMs: NOW, currentConversationId: 'self-id' });
      assert.equal(verdict.match, false, `Unexpected match for title="${s.title}" status="${s.status}"`);
    }

    const selfVerdict = classifyTestSession(
      mkSession({ nativeId: 'self-id', title: 'Run Gate Client Test Script' }),
      { nowMs: NOW, currentConversationId: 'self-id' },
    );
    assert.deepEqual(selfVerdict, { match: false, reason: 'active_self_conversation' });
  });

  it('reaps dead-PID E2E leases immediately while respecting live leases and deferred handoff grace windows', () => {
    const s = mkSession({ id: 'hhpi:m1:src:antigravity:lease-1', nativeId: 'lease-1', updatedAt: FRESH_TS, title: 'Untitled' });

    assert.deepEqual(classifyTestSession(s, {
      nowMs: NOW,
      leases: [{ sessionId: s.id, nativeId: 'lease-1', pid: 4242 }],
      isPidAlive: () => true,
    }), { match: false, reason: 'live_e2e_lease' });

    assert.deepEqual(classifyTestSession(s, {
      nowMs: NOW,
      leases: [{ sessionId: s.id, nativeId: 'lease-1', pid: 4242, deferredUntilMs: NOW + 60_000 }],
      isPidAlive: () => false,
    }), { match: false, reason: 'deferred_handoff_grace' });

    assert.deepEqual(classifyTestSession(s, {
      nowMs: NOW,
      leases: [{ sessionId: s.id, nativeId: 'lease-1', pid: 4242, deferredUntilMs: NOW - 1 }],
      isPidAlive: () => false,
    }), { match: true, reason: 'dead_e2e_lease' });
  });

  it('parses HHPI session IDs and atomically registers/releases leases', () => {
    assert.deepEqual(parseHhpiSessionId('local::hhpi:m1:chris-antigravity:antigravity:abc-123'), {
      machineId: 'm1',
      sourceId: 'chris-antigravity',
      engine: 'antigravity',
      nativeId: 'abc-123',
    });

    const dir = mkdtempSync(join(tmpdir(), 'session-hygiene-test-'));
    const ledger = join(dir, 'leases.json');
    try {
      const sid = 'hhpi:m1:chris-antigravity:antigravity:abc-123';
      registerE2eSessionLease({ sessionId: sid, owner: 'test', pid: 999999 }, ledger);
      assert.equal(readLeaseLedger(ledger).length, 1);
      releaseE2eSessionLease(sid, ledger);
      assert.equal(readLeaseLedger(ledger).length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
