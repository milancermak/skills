import test from 'node:test';
import assert from 'node:assert/strict';
import { agentIdentity, draftHandoff, discoveryPrompt, feedbackPrompt } from '../src/handoff.mjs';

test('agent identity distinguishes launching harness from model and unbound sessions', () => {
  assert.deepEqual(agentIdentity({}), { harness: null, surface: null, name: 'your agent', continueLabel: 'Continue in your agent' });
  assert.deepEqual(agentIdentity({ binding: { threadId: 'legacy-chat' } }), { harness: 'codex', surface: 'desktop', name: 'Codex', continueLabel: 'Continue in Codex' });
  assert.deepEqual(agentIdentity({ binding: { harness: 'antigravity', surface: 'desktop' } }), { harness: 'antigravity', surface: 'desktop', name: 'Antigravity', continueLabel: 'Continue in Antigravity' });
  assert.deepEqual(agentIdentity({ binding: { harness: 'antigravity', surface: 'ide' } }), { harness: 'antigravity', surface: 'ide', name: 'Antigravity', continueLabel: 'Continue in Antigravity' });
  assert.equal(agentIdentity({ binding: { harness: 'claude-code', threadId: 'removed' } }).harness, null);
  assert.equal(agentIdentity({ binding: { harness: 'unrecognized', threadId: 'unknown-chat' } }).harness, null);
  assert.equal(agentIdentity({ binding: { harness: 'codex', surface: 'desktop', threadId: 'chat', model: 'gemini' } }).name, 'Codex');
});

test('Codex Desktop preserves its exact-chat draft candidate and keeps runtime proof separate', () => {
  const batch = { id: 'batch-1', intent: 'start' };
  const legacy = { id: 'session-1', binding: { threadId: 'exact-chat', draftHandoff: true } };
  const candidate = draftHandoff(legacy, batch);
  assert.equal(candidate.runtimeVerified, false);
  const url = new URL(candidate.url);
  assert.equal(url.protocol, 'codex:');
  assert.equal(decodeURIComponent(url.pathname), '/exact-chat');
  assert.match(url.searchParams.get('prompt'), /this Codex chat/);
  assert.match(new URL(draftHandoff(legacy, { ...batch, iteration: 9 }).url).searchParams.get('prompt'), /Build prototype iteration 9/);
  assert.equal(draftHandoff({ ...legacy, binding: { ...legacy.binding, draftHandoffVerified: true } }, batch).runtimeVerified, true);
  for (const harness of ['antigravity', 'claude-code', 'unrecognized']) {
    assert.equal(draftHandoff({ ...legacy, binding: { ...legacy.binding, harness, draftHandoffVerified: true } }, batch), null);
  }
  assert.equal(draftHandoff({ ...legacy, binding: { ...legacy.binding, harness: 'codex', surface: 'cli', draftHandoffVerified: true } }, batch), null);
  assert.equal(draftHandoff({ id: 'unbound' }, batch), null);
  assert.doesNotMatch(discoveryPrompt({ id: 'session-2', binding: { harness: 'antigravity', surface: 'desktop' } }, { id: 'request-1' }), /Codex|codex:/);
});

test('Antigravity uses MCP App prompt delivery instead of OS deeplinks', () => {
  const session = { id: 'session-agy', binding: { harness: 'antigravity', surface: 'desktop' } };
  const batch = { id: 'frozen-batch', intent: 'start', iteration: 1 };
  assert.equal(draftHandoff(session, batch), null);
  const prompt = feedbackPrompt(session, batch);
  assert.match(prompt, /this Antigravity chat/);
  assert.match(prompt, /immutable batch frozen-batch, session session-agy/);
  assert.match(prompt, /Build prototype iteration 1/);
  assert.doesNotMatch(prompt, /codex:|vscode:/);
});
