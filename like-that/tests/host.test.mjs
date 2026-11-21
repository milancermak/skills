import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import Ajv from 'ajv';
import { CodexHost } from '../src/host.mjs';
import { discoveryPrompt } from '../src/handoff.mjs';

const ajv = new Ajv({ strict: false, validateFormats: false });
const names = {
  initialize: 'InitializeParams', 'thread/read': 'ThreadReadParams', 'thread/turns/list': 'ThreadTurnsListParams',
  'mcpServerStatus/list': 'ListMcpServerStatusParams', 'mcpServer/tool/call': 'McpServerToolCallParams',
  'turn/start': 'TurnStartParams', 'turn/steer': 'TurnSteerParams',
};
const validators = new Map(await Promise.all(Object.entries(names).map(async ([method, name]) => [method, ajv.compile(JSON.parse(await readFile(new URL(`./contracts/codex-0.167.1/${name}.json`, import.meta.url), 'utf8')))])));
const discoveryValidators = new Map(await Promise.all(['initialize', 'mcpServerStatus/list', 'turn/start', 'turn/steer'].map(async method => [method, ajv.compile(JSON.parse(await readFile(new URL(`./contracts/codex-0.169.0-alpha.11.1/${names[method]}.json`, import.meta.url), 'utf8')))])));
const toolResponse = ajv.compile(JSON.parse(await readFile(new URL('./contracts/codex-0.167.1/McpServerToolCallResponse.json', import.meta.url), 'utf8')));
const imageEvidence = { content: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }], structuredContent: { batchId: 'batch-1', regions: [{ x: .2, y: .1, width: .3, height: .2, text: 'Keep this spacing' }] } };

async function fixture(t, { status = 'idle', tools = true, respond, discoveryContract = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'like-that-host-'));
  const socketPath = join(dir, 'host.sock');
  const requests = [];
  const contractErrors = [];
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', ws => ws.on('message', bytes => {
    const msg = JSON.parse(bytes.toString());
    requests.push(msg);
    const validate = (discoveryContract && discoveryValidators.get(msg.method)) || validators.get(msg.method);
    if (validate && !validate(msg.params)) contractErrors.push({ method: msg.method, errors: validate.errors });
    if (!Object.hasOwn(msg, 'id')) return;
    let result;
    if (respond) result = respond(msg);
    if (result === undefined) {
      if (msg.method === 'initialize') result = { userAgent: 'codex/0.167.1', codexHome: '/local/codex', platformFamily: 'unix', platformOs: 'macos' };
      else if (msg.method === 'thread/read') result = { thread: { id: 'bound-chat', cwd: '/local/project', status: { type: status }, canAcceptDirectInput: true } };
      else if (msg.method === 'mcpServerStatus/list') result = { data: tools ? [{ name: 'like_that', authStatus: 'unsupported', resourceTemplates: [], resources: [], tools: { get_feedback: { name: 'get_feedback', inputSchema: { type: 'object' } } }, serverCapabilities: { tools: {} } }] : [], nextCursor: null };
      else if (msg.method === 'thread/turns/list') result = { data: [{ id: 'active-turn', status: 'inProgress' }], nextCursor: null };
      else if (msg.method === 'turn/steer') result = { turnId: 'active-turn' };
      else if (msg.method === 'turn/start') result = { turn: { id: 'new-turn', status: 'inProgress' } };
      else if (msg.method === 'mcpServer/tool/call') result = imageEvidence;
      else if (msg.method === 'config/mcpServer/reload') result = {};
      else result = {};
    }
    if (result === null) return;
    ws.send(JSON.stringify({ id: msg.id, result }));
  }));
  server.listen(socketPath);
  await once(server, 'listening');
  const host = new CodexHost({ socketPath, threadId: 'bound-chat', requestTimeoutMs: 1000 });
  t.after(async () => {
    host.close();
    for (const ws of wss.clients) ws.terminate();
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(contractErrors, [], 'outgoing messages match the official Codex schemas');
  });
  return { host, requests };
}

test('persisted history on a different controller never triggers refresh, resume, or delivery', async t => {
  const { host, requests } = await fixture(t, { status: 'notLoaded' });
  await assert.rejects(host.inspect(), { code: 'HOST_CHAT_NOT_LOADED' });
  await assert.rejects(host.reload(), { code: 'HOST_CHAT_NOT_LOADED' });
  await assert.rejects(host.deliver({ sessionId: 's', batchId: 'b' }), { code: 'HOST_CHAT_NOT_LOADED' });
  assert.ok(requests.every(item => ['initialize', 'initialized', 'thread/read'].includes(item.method)));
});

test('idle delivery targets the exact bound chat with local images and does not claim agent receipt', async t => {
  const { host, requests } = await fixture(t);
  const result = await host.deliver({ batchId: 'batch-1', sessionId: 'session-1', intent: 'start', imagePaths: ['/local/evidence.png'] });
  assert.deepEqual(result, { state: 'accepted', route: 'idle', turnId: 'new-turn', batchId: 'batch-1' });
  const sent = requests.find(item => item.method === 'turn/start');
  assert.equal(sent.params.threadId, 'bound-chat');
  assert.equal(sent.params.clientUserMessageId, 'batch-1');
  assert.deepEqual(sent.params.input[1], { type: 'localImage', path: '/local/evidence.png', detail: 'original' });
  assert.match(sent.params.input[0].text, /In parallel with building this frozen feedback batch/);
  assert.match(sent.params.input[0].text, /at least 7 unreviewed examples/);
  assert.match(sent.params.input[0].text, /brief and full source catalogue/);
  assert.match(sent.params.input[0].text, /below 7 with actual, distinct designs/);
  assert.match(sent.params.input[0].text, /Delegate discovery/);
  assert.match(sent.params.input[0].text, /without waiting for new reviews/);
  assert.match(sent.params.input[0].text, /do not apply later unsent feedback to this frozen batch/);
  assert.equal(requests.some(item => ['thread/start', 'thread/resume'].includes(item.method)), false);
});

test('active delivery uses the official expected-turn precondition and never starts another turn', async t => {
  const { host, requests } = await fixture(t, { status: 'active' });
  const result = await host.deliver({ batchId: 'batch-2', sessionId: 'session-1' });
  assert.equal(result.route, 'active');
  const sent = requests.find(item => item.method === 'turn/steer');
  assert.equal(sent.params.expectedTurnId, 'active-turn');
  assert.equal(sent.params.threadId, 'bound-chat');
  assert.equal(requests.some(item => item.method === 'turn/start'), false);
});

test('discovery uses its stable request ID on the same official active and idle transports', async t => {
  for (const status of ['active', 'idle']) {
    const { host, requests } = await fixture(t, { status, discoveryContract: true });
    const discovery = { id: 'discovery-1', brief: 'A focused image review workspace', platform: 'web', requestedCount: 7 };
    const result = await host.deliver({ purpose: 'discovery', requestId: discovery.id, discovery, sessionId: 'session-1' });
    assert.equal(result.requestId, discovery.id);
    assert.equal(result.batchId, undefined);
    assert.equal(result.route, status);
    const sent = requests.find(item => item.method === (status === 'active' ? 'turn/steer' : 'turn/start'));
    assert.equal(sent.params.clientUserMessageId, discovery.id);
    assert.equal(sent.params.threadId, 'bound-chat');
    assert.equal(sent.params.input.length, 1);
    assert.match(sent.params.input[0].text, /Import 7 actual new, distinct/);
    assert.match(sent.params.input[0].text, /catalogue source URLs/);
    assert.match(sent.params.input[0].text, /own UI, fixtures, generated examples/);
    assert.match(sent.params.input[0].text, /not a feedback batch/);
    assert.equal(requests.some(item => ['thread/start', 'thread/resume'].includes(item.method)), false);
  }
});

test('discovery prompt honors retained request counts and defaults missing counts to seven', () => {
  const session = { id: 'session-1', brief: 'A review workspace' };
  assert.match(discoveryPrompt(session, { id: 'discovery-1', requestedCount: 3 }), /Import 3 actual new/);
  assert.match(discoveryPrompt(session, { id: 'discovery-2' }), /Import 7 actual new/);
});

test('MCP refresh is queued without asserting tool visibility or image inspection', async t => {
  const { host, requests } = await fixture(t);
  assert.equal((await host.reload()).queued, true);
  assert.equal((await host.inspect()).imageInspectionVerified, false);
  assert.ok(requests.some(item => item.method === 'config/mcpServer/reload'));
});

test('missing MCP tools prevent delivery and retained images pass through a callable tool unchanged', async t => {
  const missing = await fixture(t, { tools: false });
  await assert.rejects(missing.host.deliver({ batchId: 'b', sessionId: 's' }), { code: 'HOST_MCP_NOT_REGISTERED' });
  assert.equal(missing.requests.some(item => item.method.startsWith('turn/')), false);
  const available = await fixture(t);
  const evidence = await available.host.callTool('get_feedback', { sessionId: 's' });
  assert.equal(toolResponse(evidence), true);
  assert.deepEqual(evidence, imageEvidence);
});

test('a delivery timeout remains unconfirmed and never switches transports or creates a chat', async t => {
  const { host, requests } = await fixture(t, { respond: msg => msg.method === 'turn/start' ? null : undefined });
  host.requestTimeoutMs = 40;
  await assert.rejects(host.deliver({ batchId: 'b', sessionId: 's' }), { code: 'HOST_TIMEOUT' });
  assert.equal(requests.filter(item => item.method === 'turn/start').length, 1);
  assert.equal(requests.some(item => ['thread/start', 'thread/resume'].includes(item.method)), false);
});
