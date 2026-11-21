import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import sharp from 'sharp';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApplication } from '../src/application.mjs';
import { Store } from '../src/store.mjs';

async function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'like-that-application-'));
  let inspectCalls = 0;
  let hostFactoryCalls = 0;
  const hostFactory = () => { hostFactoryCalls++; return ({
    async inspect() {
      inspectCalls++;
      throw Object.assign(new Error('This endpoint can read history but does not control this live chat.'), {
        code: 'HOST_CHAT_NOT_LOADED', recovery: 'Connect to the supported endpoint that already controls the selected chat.',
      });
    },
    async close() {},
  }); };
  let app = createApplication({ dataDir, port: 0, hostFactory });
  let origin = await app.listen();
  const clients = new Set();
  t.after(async () => {
    for (const client of clients) await client.close();
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const bytes = await sharp({ create: { width: 160, height: 100, channels: 4, background: '#e4c58d' } }).png().toBuffer();
  const imagePath = join(dataDir, 'reference.png');
  writeFileSync(imagePath, bytes);
  return {
    get app() { return app; }, get origin() { return origin; }, get inspectCalls() { return inspectCalls; }, get hostFactoryCalls() { return hostFactoryCalls; },
    bytes, imagePath, dataDir,
    async restart() { await app.close(); app = createApplication({ dataDir, port: 0, hostFactory }); origin = await app.listen(); },
    async http(path, { token = app.ownerToken, method = 'GET', body, headers = {} } = {}) {
      const response = await fetch(`${origin}${path}`, {
        method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const contentType = response.headers.get('content-type') ?? '';
      return { status: response.status, headers: response.headers, value: contentType.includes('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer()) };
    },
    async client(token = app.ownerToken, name = 'like-that-actual-http-tests') {
      const client = new Client({ name, version: '0.1.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
      clients.add(client);
      await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}`, Origin: origin } } }));
      return client;
    },
  };
}

async function createSession(f, { bound = false } = {}) {
  const response = await f.http('/api/sessions', {
    method: 'POST', body: { brief: 'A quiet reading library with realistic books', platform: 'web', ...(bound ? { binding: { threadId: 'fixture-selected-chat' } } : {}) },
  });
  assert.equal(response.status, 201);
  return response.value;
}

async function importReference(f, session) {
  const token = f.app.tokenFor(session.id);
  const upload = await fetch(`${f.origin}/api/media?session=${session.id}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: f.origin, 'Content-Type': 'image/png' }, body: f.bytes });
  assert.equal(upload.status, 201);
  const media = await upload.json();
  const references = await f.http(`/api/sessions/${session.id}/references`, { token, method: 'POST', body: { mediaId: media.id, sourcePage: 'https://example.com/reading-library', credit: 'Example library', rights: 'local evaluation', title: 'Reading library' } });
  assert.equal(references.status, 201);
  return { token, media, reference: references.value[0] };
}

test('HTTP permits local review access while rejecting foreign origins, rebound hosts and legacy cross-session tokens', async (t) => {
  const f = await fixture(t);
  assert.equal(f.app.origin, f.origin);
  const first = await createSession(f);
  const second = await createSession(f);
  const { token, media } = await importReference(f, first);
  assert.equal((await f.http(`/api/sessions/${first.id}`, { token: null })).status, 200);
  assert.equal((await f.http(`/api/sessions/${first.id}`, { token, headers: { Origin: 'https://untrusted.example' } })).status, 403);
  const rebound = await new Promise((resolve, reject) => {
    const req = request(`${f.origin}/health`, { headers: { Host: 'rebound.example' } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
    req.on('error', reject); req.end();
  });
  assert.equal(rebound, 403);
  assert.equal((await f.http(`/api/sessions/${second.id}`, { token })).status, 403);
  assert.equal((await f.http(`/api/sessions/${second.id}/discovery`, { token, method: 'POST', body: { reason: 'initial', remainingCount: 0 } })).status, 403);
  assert.equal((await f.http('/api/sessions', { token })).status, 403);
  assert.equal((await f.http(`/media/${media.id}`, { token: f.app.tokenFor(second.id) })).status, 403);
  assert.equal((await f.http(`/api/sessions/${second.id}/references`, { token: f.app.tokenFor(second.id), method: 'POST', body: { mediaId: media.id } })).status, 403);
  assert.equal((await f.http(`/api/sessions/${first.id}`, { token, method: 'PATCH', body: { binding: { threadId: 'other-chat' } } })).status, 403);
  const restrictedMcp = await f.http('/mcp', { token, method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
  assert.equal(restrictedMcp.status, 403);
  assert.equal((await f.http('/api/shutdown', { token, method: 'POST', body: {} })).status, 403);
  assert.equal((await f.http('/health', { token: null })).status, 200);
  const privateImport = await f.http(`/api/import-url?session=${first.id}`, { token, method: 'POST', body: { url: 'https://127.0.0.1/private.png' } });
  assert.equal(privateImport.status, 400);
  assert.equal(privateImport.value.error.code, 'MEDIA_URL_PRIVATE');
});

test('session export is unavailable over HTTP and MCP', async (t) => {
  const f = await fixture(t);
  const session = await createSession(f);
  assert.equal((await f.http(`/api/sessions/${session.id}/export`, { token: null })).status, 404);
  const client = await f.client();
  const catalog = await client.listTools();
  assert.equal(catalog.tools.some(tool => tool.name === 'export_session'), false);
  await assert.rejects(client.callTool({ name: 'export_session', arguments: { sessionId: session.id } }), /not found/);
});

test('local browser review opens, imports and saves without credentials across reload and service restart', async (t) => {
  const f = await fixture(t);
  const session = await createSession(f);
  const other = await createSession(f);
  const sessionUrl = new URL(f.app.urlFor(session.id));
  assert.equal(sessionUrl.hash, '');
  assert.equal(sessionUrl.searchParams.get('session'), session.id);
  assert.equal((await f.http(`/api/sessions/${session.id}`, { token: null })).status, 200);
  assert.equal((await f.http(`/api/host?session=${session.id}`, { token: null })).status, 200);
  assert.equal((await f.http(`/api/registry?session=${session.id}`, { token: null })).status, 200);

  const missingSession = await fetch(`${f.origin}/api/media`, {
    method: 'POST', headers: { Origin: f.origin, 'Content-Type': 'image/png' }, body: f.bytes,
  });
  assert.equal(missingSession.status, 400);
  await missingSession.arrayBuffer();
  const uploaded = await fetch(`${f.origin}/api/media?session=${session.id}`, {
    method: 'POST', headers: { Origin: f.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'image/png' }, body: f.bytes,
  });
  assert.equal(uploaded.status, 201);
  const media = await uploaded.json();
  const added = await f.http(`/api/sessions/${session.id}/references`, {
    token: null, method: 'POST', body: { mediaId: media.id, title: 'Local reference', rights: 'user-supplied' },
  });
  assert.equal(added.status, 201);
  const reference = added.value[0];
  const notes = '  Keep this exact local feedback.  ';
  const saved = await f.http(`/api/sessions/${session.id}/reviews`, {
    token: null, method: 'PUT', body: { targetId: reference.id, notes, baseVersion: 0 },
  });
  assert.equal(saved.status, 200);
  const reload = await f.http(`/api/sessions/${session.id}`, { token: null });
  assert.equal(reload.value.reviews[0].notes, notes);
  const image = await f.http(`/media/${media.id}?session=${session.id}`, { token: null });
  assert.equal(image.status, 200);
  assert.deepEqual(image.value, f.bytes);
  assert.equal((await f.http(`/media/${media.id}?session=${other.id}`, { token: null })).status, 403);
  assert.equal((await f.http(`/media/${media.id}`, { token: null })).status, 400);

  await f.restart();
  const resumed = await f.http(`/api/sessions/${session.id}`, { token: null });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.value.reviews[0].notes, notes);
  assert.equal(resumed.value.references[0].id, reference.id);
});

test('anonymous browser access cannot control the agent or read through another browser origin', async (t) => {
  const f = await fixture(t);
  const session = await createSession(f);
  const { media } = await importReference(f, session);
  for (const [path, method, body] of [
    ['/api/sessions', 'GET', undefined],
    ['/api/sessions', 'POST', { brief: 'Cannot create' }],
    ['/mcp', 'POST', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }],
    ['/api/shutdown', 'POST', {}],
    [`/api/sessions/${session.id}`, 'PATCH', { binding: { threadId: 'other-chat' } }],
  ]) {
    assert.equal((await f.http(path, { token: null, method, body })).status, 403, `${method} ${path}`);
  }
  for (const site of ['cross-site', 'same-site']) {
    for (const path of [`/api/sessions/${session.id}`, `/media/${media.id}?session=${session.id}`]) {
      const rejected = await fetch(`${f.origin}${path}`, { headers: { 'Sec-Fetch-Site': site } });
      assert.equal(rejected.status, 403, `${site} ${path}`);
      await rejected.arrayBuffer();
    }
  }
  for (const origin of ['https://untrusted.example', 'null']) {
    assert.equal((await f.http(`/api/sessions/${session.id}`, { token: null, headers: { Origin: origin } })).status, 403);
  }
  const noOrigin = await fetch(`${f.origin}/api/sessions/${session.id}/reviews`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ notes: 'Cannot mutate without origin' }),
  });
  assert.equal(noOrigin.status, 403);
  await noOrigin.arrayBuffer();
  const launch = await fetch(f.origin, { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
  assert.equal(launch.status, 200);
  await launch.arrayBuffer();
});

test('HTTP upload preserves exact image bytes and editable ratings, notes and normalized regions through reload', async (t) => {
  const f = await fixture(t);
  const session = await createSession(f);
  const { token, media, reference } = await importReference(f, session);
  const notes = '  Keep the title hierarchy.\n  Make room for longer book names.  ';
  const regions = [{ id: 'region_cover', rect: { x: .125, y: .2, width: .4, height: .5 }, rating: 'love', text: '  Keep the covers.  ' }];
  const saved = await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, targetType: 'reference', rating: 'dislike', notes, regions, baseVersion: 0 } });
  assert.equal(saved.status, 200);
  const archived = await f.http(`/media/${media.id}`, { token });
  assert.equal(archived.status, 200);
  assert.deepEqual(archived.value, f.bytes);
  assert.equal(archived.headers.get('referrer-policy'), 'no-referrer');
  await f.restart();
  const resumed = await f.http(`/api/sessions/${session.id}`, { token });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.value.reviews[0].notes, notes);
  assert.equal(resumed.value.reviews[0].rating, 'dislike');
  assert.deepEqual(resumed.value.reviews[0].regions[0].rect, regions[0].rect);
  assert.equal(resumed.value.reviews[0].regions[0].rating, 'love');
  assert.equal(resumed.value.references[0].dimensions.width, 160);
  const conflict = await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Stale edit', baseVersion: 0 } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.value.error.code, 'REVIEW_CONFLICT');
  assert.deepEqual((await f.http(`/media/${media.id}`, { token })).value, f.bytes);
});

test('rotated photos and animations use a stable review image while retaining original bytes', async (t) => {
  const f = await fixture(t);
  const session = await createSession(f);
  const token = f.app.tokenFor(session.id);
  const jpeg = await sharp({ create: { width: 160, height: 100, channels: 3, background: '#a57a49' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const frames = Buffer.alloc(20 * 40 * 3, 255);
  frames.fill(0, 0, 20 * 20 * 3);
  const gif = await sharp(frames, { raw: { width: 20, height: 40, channels: 3, pageHeight: 20 } }).gif({ delay: [100, 100], loop: 0 }).toBuffer();
  assert.equal((await sharp(gif).metadata()).pages, 2);
  for (const [original, width, height] of [[jpeg, 100, 160], [gif, 20, 20]]) {
    const uploaded = await fetch(`${f.origin}/api/media?session=${session.id}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: f.origin }, body: original });
    assert.equal(uploaded.status, 201);
    const media = await uploaded.json();
    assert.equal(media.mimeType, 'image/png');
    assert.equal(media.width, width);
    assert.equal(media.height, height);
    assert.ok(media.originalMediaId);
    const frozen = await f.http(`/media/${media.id}`, { token });
    const info = await sharp(frozen.value).metadata();
    assert.equal(info.width, width);
    assert.equal(info.height, height);
    assert.equal(info.pages ?? 1, 1);
    assert.equal(info.orientation ?? 1, 1);
    const archived = await f.http(`/media/${media.originalMediaId}`, { token });
    assert.deepEqual(archived.value, original);
  }
});

test('blocked host retains immutable Start batch, stable Retry ID and later feedback across service restart', async (t) => {
  const f = await fixture(t);
  const session = await createSession(f, { bound: true });
  const { token, reference } = await importReference(f, session);
  await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Initial direction' } });
  const start = await f.http(`/api/sessions/${session.id}/batches`, { token, method: 'POST', body: { intent: 'start' } });
  assert.equal(start.status, 201);
  assert.equal(start.value.state, 'submitted');
  assert.equal(start.value.receipt, null);
  assert.equal(start.value.delivery.state, 'failed');
  assert.equal(start.value.delivery.error.code, 'HOST_CHAT_NOT_LOADED');
  assert.match(start.value.delivery.error.recovery, /already controls/);
  await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Later edit remains pending', baseVersion: 1 } });
  const retry = await f.http(`/api/sessions/${session.id}/batches/${start.value.id}/retry`, { token, method: 'POST', body: {} });
  assert.equal(retry.status, 200);
  assert.equal(retry.value.id, start.value.id);
  assert.equal(retry.value.reviews[0].notes, 'Initial direction');
  await f.restart();
  const resumed = await f.http(`/api/sessions/${session.id}`, { token });
  assert.equal(resumed.value.batches.length, 1);
  assert.equal(resumed.value.batches[0].id, start.value.id);
  assert.equal(resumed.value.batches[0].delivery.error.code, 'HOST_CHAT_NOT_LOADED');
  assert.equal(resumed.value.batches[0].reviews[0].notes, 'Initial direction');
  assert.equal(resumed.value.reviews[0].notes, 'Later edit remains pending');
  assert.equal(resumed.value.pendingCount, 1);
  assert.equal(resumed.value.connection.ready, false);
  assert.equal(resumed.value.connection.imagesVerified, false);
  assert.equal(resumed.value.connection.error.code, 'HOST_CHAT_NOT_LOADED');
  assert.ok(f.inspectCalls >= 3);
});

test('Explicit discard removes its draft without deleting earlier submitted evidence', async (t) => {
  const f = await fixture(t);
  const session = await createSession(f);
  const { token, reference } = await importReference(f, session);
  await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Retained submitted opinion' } });
  const batch = await f.http(`/api/sessions/${session.id}/batches`, { token, method: 'POST', body: { intent: 'start' } });
  const implicit = await f.http(`/api/sessions/${session.id}/reviews/${reference.id}`, { token, method: 'DELETE' });
  assert.equal(implicit.status, 409);
  const discard = await f.http(`/api/sessions/${session.id}/reviews/${reference.id}?explicit=true`, { token, method: 'DELETE' });
  assert.equal(discard.status, 200);
  const resumed = await f.http(`/api/sessions/${session.id}`, { token });
  assert.equal(resumed.value.reviews.length, 0);
  assert.equal(resumed.value.pendingCount, 0);
  assert.equal(resumed.value.batches[0].id, batch.value.id);
  assert.equal(resumed.value.batches[0].reviews[0].notes, 'Retained submitted opinion');
});

test('direct submission freezes the latest round and returns the verified exact-chat draft without host delivery', async t => {
  const f = await fixture(t);
  const session = await createSession(f);
  await f.http(`/api/sessions/${session.id}`, { method: 'PATCH', body: { binding: { threadId: 'fixture-exact-chat', draftHandoff: true } } });
  const { token, reference } = await importReference(f, session);
  await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'First round', completed: true } });
  const unavailable = await f.http(`/api/sessions/${session.id}/batches`, { token, method: 'POST', body: { intent: 'start', delivery: 'draft' } });
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.value.error.code, 'HANDOFF_UNAVAILABLE');
  assert.equal(f.app.store.getSession(session.id).batches.length, 0);
  await f.http(`/api/sessions/${session.id}`, { method: 'PATCH', body: { binding: { threadId: 'fixture-exact-chat', draftHandoff: true, draftHandoffVerified: true } } });
  const inspections = f.inspectCalls;
  const first = await f.http(`/api/sessions/${session.id}/batches`, { token, method: 'POST', body: { intent: 'start', delivery: 'draft' } });
  assert.equal(first.status, 201);
  assert.equal(f.inspectCalls, inspections);
  assert.equal(first.value.state, 'submitted');
  assert.equal(first.value.receipt, null);
  assert.equal(first.value.appliedRevisionId, null);
  const firstLink = new URL(first.value.handoff.url);
  assert.equal(firstLink.hostname, 'threads');
  assert.equal(decodeURIComponent(firstLink.pathname), '/fixture-exact-chat');
  assert.match(firstLink.searchParams.get('prompt'), new RegExp(first.value.id));
  assert.match(firstLink.searchParams.get('prompt'), new RegExp(session.id));
  await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Second round', completed: true, baseVersion: 1 } });
  const second = await f.http(`/api/sessions/${session.id}/batches`, { token, method: 'POST', body: { intent: 'refine', delivery: 'draft' } });
  assert.equal(second.status, 201);
  assert.equal(second.value.reviews[0].notes, 'Second round');
  assert.match(new URL(second.value.handoff.url).searchParams.get('prompt'), new RegExp(second.value.id));
  assert.ok(!new URL(second.value.handoff.url).searchParams.get('prompt').includes(first.value.id));
  await f.restart();
  const retained = f.app.store.getSession(session.id);
  assert.equal(retained.batches[0].reviews[0].notes, 'First round');
  assert.equal(retained.batches[1].reviews[0].notes, 'Second round');
  assert.equal(retained.batches[0].appliedRevisionId, null);
  assert.equal(retained.batches[1].appliedRevisionId, null);
});

test('opt-in draft handoff keeps its exact chat, session and stable batch without claiming receipt', async (t) => {
  const f = await fixture(t);
  const session = await createSession(f);
  const bound = await f.http(`/api/sessions/${session.id}`, { method: 'PATCH', body: { binding: { threadId: 'fixture-exact-chat', draftHandoff: true } } });
  assert.equal(bound.status, 200);
  const { token, reference } = await importReference(f, session);
  await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Submitted design feedback' } });
  const start = await f.http(`/api/sessions/${session.id}/batches`, { token, method: 'POST', body: { intent: 'start' } });
  assert.equal(start.status, 201);
  const link = new URL(start.value.handoff.url);
  assert.equal(link.protocol, 'codex:');
  assert.equal(link.hostname, 'threads');
  assert.equal(decodeURIComponent(link.pathname), '/fixture-exact-chat');
  assert.ok(link.searchParams.get('prompt').includes(start.value.id));
  assert.ok(link.searchParams.get('prompt').includes(session.id));
  assert.match(link.searchParams.get('prompt'), /In parallel with building this frozen feedback batch/);
  assert.match(link.searchParams.get('prompt'), /at least 7 unreviewed examples/);
  assert.match(link.searchParams.get('prompt'), /brief and full source catalogue/);
  assert.match(link.searchParams.get('prompt'), /below 7 with actual, distinct designs/);
  assert.match(link.searchParams.get('prompt'), /Delegate discovery/);
  assert.match(link.searchParams.get('prompt'), /without waiting for new reviews/);
  assert.match(link.searchParams.get('prompt'), /do not apply later unsent feedback to this frozen batch/);
  assert.equal(start.value.handoff.mode, 'draft');
  assert.equal(start.value.handoff.runtimeVerified, false);
  assert.equal(start.value.receipt, null);
  assert.equal(start.value.state, 'submitted');
  assert.equal(start.value.delivery.state, 'failed');
  await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Later pending edit', baseVersion: 1 } });
  const retry = await f.http(`/api/sessions/${session.id}/batches/${start.value.id}/retry`, { token, method: 'POST', body: {} });
  assert.equal(retry.value.id, start.value.id);
  assert.equal(retry.value.handoff.url, start.value.handoff.url);
  assert.equal(retry.value.receipt, null);
  const view = await f.http(`/api/sessions/${session.id}`, { token });
  assert.equal(view.value.batches.length, 1);
  assert.equal(view.value.batches[0].reviews[0].notes, 'Submitted design feedback');
  assert.equal(view.value.reviews[0].notes, 'Later pending edit');
  assert.equal(view.value.pendingCount, 1);
  assert.equal(view.value.revisions.length, 0);
});

test('discovery stays separate from feedback, deduplicates and preserves a stable retry/draft across restart', async t => {
  const f = await fixture(t);
  const session = await createSession(f);
  await f.http(`/api/sessions/${session.id}`, { method: 'PATCH', body: { binding: { threadId: 'fixture-exact-chat', draftHandoff: true } } });
  const token = f.app.tokenFor(session.id);
  const created = await f.http(`/api/sessions/${session.id}/discovery`, { token, method: 'POST', body: { reason: 'initial', remainingCount: 0, brief: 'Forged brief', catalogue: { sources: [] } } });
  assert.equal(created.status, 201);
  const request = created.value.requests[0];
  assert.equal(request.state, 'pending');
  assert.equal(request.requestedCount, 7);
  assert.equal(request.brief, session.brief);
  assert.equal(request.catalogue.sourceCount, 53);
  assert.equal(request.catalogue.sources.length, 53);
  assert.ok(request.catalogue.sources.every(source => source.url && source.browseUrl));
  assert.equal(JSON.stringify(request.catalogue).includes('sample_media_url'), false);
  assert.equal(request.delivery.error.code, 'HOST_CHAT_NOT_LOADED');
  const link = new URL(request.handoff.url);
  assert.equal(decodeURIComponent(link.pathname), '/fixture-exact-chat');
  assert.match(link.searchParams.get('prompt'), /Import 7 actual new, distinct/);
  assert.match(link.searchParams.get('prompt'), new RegExp(request.id));
  assert.equal(request.handoff.runtimeVerified, false);
  const calls = f.inspectCalls;
  const duplicate = await f.http(`/api/sessions/${session.id}/discovery`, { token, method: 'POST', body: { reason: 'refill', remainingCount: 2 } });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.value.requests.length, 1);
  assert.equal(duplicate.value.requests[0].id, request.id);
  assert.equal(f.inspectCalls, calls);
  await f.http(`/api/sessions/${session.id}`, { method: 'PATCH', body: { brief: 'A later brief' } });
  const retried = await f.http(`/api/sessions/${session.id}/discovery/${request.id}/retry`, { token, method: 'POST', body: {} });
  assert.equal(retried.status, 200);
  assert.equal(retried.value.id, request.id);
  assert.equal(retried.value.handoff.url, request.handoff.url);
  await f.restart();
  const resumed = await f.http(`/api/sessions/${session.id}`, { token });
  assert.equal(resumed.value.discovery.requests[0].id, request.id);
  assert.equal(resumed.value.discovery.requests[0].delivery.error.code, 'HOST_CHAT_NOT_LOADED');
  assert.equal(resumed.value.discovery.requests[0].brief, session.brief);
  assert.equal(resumed.value.batches.length, 0);
  assert.equal(resumed.value.pendingCount, 0);
  assert.equal(resumed.value.reviews.length, 0);
  assert.equal(resumed.value.connection.idleDeliveryVerified, false);
});

test('unchanged MCP inputs expose discovery and fulfil imports from current and old store writers', async t => {
  const f = await fixture(t);
  const session = await createSession(f);
  const token = f.app.tokenFor(session.id);
  const client = await f.client();
  const catalog = await client.listTools();
  const modelTools = catalog.tools.filter(tool => !tool._meta?.ui?.visibility?.every(v => v === 'app'));
  assert.equal(modelTools.length, 11);
  const waiting = client.callTool({ name: 'wait_for_action', arguments: { sessionId: session.id, afterSequence: 0, timeoutSeconds: 2 } });
  await new Promise(resolve => setTimeout(resolve, 50));
  const created = await f.http(`/api/sessions/${session.id}/discovery`, { token, method: 'POST', body: { reason: 'initial', remainingCount: 0 } });
  const requestId = created.value.requests[0].id;
  const checkpoint = await waiting;
  assert.equal(checkpoint.isError, undefined);
  assert.equal(checkpoint.structuredContent.discoveryRequests[0].id, requestId);
  assert.deepEqual(checkpoint.structuredContent.batches, []);
  assert.equal(checkpoint.structuredContent.timedOut, false);
  const view = await client.callTool({ name: 'get_session', arguments: { sessionId: session.id } });
  assert.equal(view.structuredContent.sourceCatalogue.sourceCount, 53);
  assert.equal(view.structuredContent.session.discovery.requests[0].id, requestId);
  const added = await client.callTool({ name: 'add_references', arguments: { sessionId: session.id, items: [{ localPath: f.imagePath, sourcePage: 'https://example.com/reference', credit: 'Local validation fixture', rights: 'created for validation' }] } });
  assert.equal(added.isError, undefined);
  assert.equal(f.app.store.getSession(session.id).discovery.requests[0].referenceIds.length, 1);
  const oldWriter = new Store(f.dataDir);
  try {
    for (let i = 0; i < 6; i++) {
      const bytes = await sharp({ create: { width: 100 + i, height: 80, channels: 4, background: '#d8e0ec' } }).png().toBuffer();
      const media = oldWriter.putMedia(bytes, { mimeType: 'image/png', width: 100 + i, height: 80 });
      oldWriter.addReference(session.id, { mediaId: media.id, sourcePage: `https://example.com/fixture-${i}`, credit: 'Local validation fixture' });
    }
  } finally { oldWriter.close(); }
  assert.equal(f.app.store.getSession(session.id).discovery.requests[0].state, 'pending');
  const synced = await f.http(`/api/sessions/${session.id}`, { token });
  assert.equal(synced.value.discovery.requests[0].state, 'fulfilled');
  assert.equal(synced.value.discovery.requests[0].referenceIds.length, 7);
  assert.deepEqual(synced.value.batches, []);
  assert.deepEqual(synced.value.reviews, []);
  const timeout = await client.callTool({ name: 'wait_for_action', arguments: { sessionId: session.id, afterSequence: 0, timeoutSeconds: 0 } });
  assert.deepEqual(timeout.structuredContent.discoveryRequests, []);
  assert.equal(timeout.structuredContent.timedOut, true);
});

test('official MCP v2 client discovers tools, consumes inspectable image blocks and publishes batch-linked revisions', async (t) => {
  const f = await fixture(t);
  const client = await f.client();
  const catalog = await client.listTools();
  for (const name of ['create_session', 'add_references', 'get_feedback', 'wait_for_action', 'publish_preview', 'ack_feedback']) assert.ok(catalog.tools.some(tool => tool.name === name), `Missing ${name}`);
  // Exact tool contracts are validated by the official SDK consumer below.
  const created = await client.callTool({ name: 'create_session', arguments: { brief: 'A calm library', platform: 'web' } });
  assert.equal(created.isError, undefined);
  const session = created.structuredContent.session;
  assert.ok(session.id);
  assert.ok(created.structuredContent.url.includes(session.id));
  assert.equal(new URL(created.structuredContent.url).origin, f.origin);
  const added = await client.callTool({ name: 'add_references', arguments: { sessionId: session.id, items: [{ localPath: f.imagePath, sourcePage: 'https://example.com/reference', credit: 'Local fixture', rights: 'created for validation' }] } });
  assert.equal(added.isError, undefined);
  const reference = added.structuredContent.references[0];
  const token = f.app.tokenFor(session.id);
  await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Keep these covers', regions: [{ id: 'region_mcp', rect: { x: .1, y: .1, width: .5, height: .5 }, text: 'More contrast', rating: 'dislike' }] } });
  const batch = await f.http(`/api/sessions/${session.id}/batches`, { token, method: 'POST', body: { intent: 'start' } });
  const feedback = await client.callTool({ name: 'get_feedback', arguments: { sessionId: session.id, afterSequence: 0 } });
  assert.equal(feedback.isError, undefined);
  assert.equal(feedback.structuredContent.batches[0].id, batch.value.id);
  assert.equal(feedback.structuredContent.batches[0].reviews[0].notes, 'Keep these covers');
  const images = feedback.content.filter(block => block.type === 'image');
  assert.ok(images.length >= 1);
  assert.ok(images.every(block => block.mimeType === 'image/png'));
  const decoded = await sharp(Buffer.from(images[0].data, 'base64')).metadata();
  assert.equal(decoded.width, 160);
  assert.equal(decoded.height, 100);
  const checkpoint = await client.callTool({ name: 'wait_for_action', arguments: { sessionId: session.id, afterSequence: 0, timeoutSeconds: 0 } });
  assert.equal(checkpoint.structuredContent.batches[0].id, batch.value.id);
  const timeout = await client.callTool({ name: 'wait_for_action', arguments: { sessionId: session.id, afterSequence: 1, timeoutSeconds: 0 } });
  assert.equal(timeout.structuredContent.timedOut, true);
  const received = await client.callTool({ name: 'ack_feedback', arguments: { sessionId: session.id, batchId: batch.value.id, state: 'received' } });
  assert.equal(received.isError, undefined);
  assert.equal(f.app.store.listFeedback(session.id)[0].state, 'received');
  assert.equal(f.app.store.listFeedback(session.id)[0].appliedRevisionId, null);
  const sameOrigin = await client.callTool({ name: 'publish_preview', arguments: { sessionId: session.id, artifactId: 'unsafe', sourceRevision: 'dirty:unsafe', previewUrl: f.origin, screenshots: [{ localPath: f.imagePath }], appliedBatchIds: [batch.value.id] } });
  assert.equal(sameOrigin.isError, true);
  assert.equal(f.app.store.getSession(session.id).revisions.length, 0);
  const published = await client.callTool({ name: 'publish_preview', arguments: { sessionId: session.id, artifactId: 'fixture-library-v1', sourceRevision: 'dirty:fixture-v1', previewUrl: 'http://127.0.0.1:49001/', screenshots: [{ localPath: f.imagePath, route: '/library', viewport: { width: 160, height: 100 } }], appliedBatchIds: [batch.value.id] } });
  assert.equal(published.isError, undefined);
  const revision = published.structuredContent.revision;
  assert.ok(revision.id);
  assert.equal(f.app.store.listFeedback(session.id)[0].state, 'applied');
  assert.equal(f.app.store.listFeedback(session.id)[0].appliedRevisionId, revision.id);
  const invalid = await client.callTool({ name: 'ack_feedback', arguments: { sessionId: session.id, batchId: batch.value.id, state: 'applied' } });
  assert.equal(invalid.isError, true);
});


test('HTTP discovery accepts only session-owned Skip hints and exposes weak-fit context through existing tools', async t => {
  const f = await fixture(t);
  const session = await createSession(f);
  await f.http(`/api/sessions/${session.id}`, { method: 'PATCH', body: { binding: { threadId: 'fixture-exact-chat', draftHandoff: true } } });
  const { token, reference } = await importReference(f, session);
  await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Preserve this saved review' } });
  await f.http(`/api/sessions/${session.id}/batches`, { token, method: 'POST', body: { intent: 'start' } });
  const candidate = (await importReference(f, session)).reference;
  const other = await createSession(f);
  const foreign = (await importReference(f, other)).reference;
  const before = f.app.store.getSession(session.id);
  const response = await f.http(`/api/sessions/${session.id}/discovery`, { token, method: 'POST', body: { reason: 'refill', remainingCount: 1, skippedReferenceIds: [candidate.id, candidate.id] } });
  assert.equal(response.status, 201);
  const request = response.value.requests[0];
  assert.deepEqual(request.skippedReferenceIds, [candidate.id]);
  const prompt = new URL(request.handoff.url).searchParams.get('prompt');
  assert.match(prompt, /For this brief only/);
  assert.match(prompt, /weak relevance hint/);
  assert.match(prompt, /not explicit visual dislikes or enduring preferences/);
  assert.match(prompt, new RegExp(candidate.id));
  const extended = await f.http(`/api/sessions/${session.id}/discovery`, { token, method: 'POST', body: { reason: 'refill', skippedReferenceIds: [reference.id] } });
  assert.equal(extended.status, 200);
  assert.equal(extended.value.requests.length, 1);
  assert.equal(extended.value.requests[0].id, request.id);
  assert.deepEqual(extended.value.requests[0].skippedReferenceIds, [candidate.id, reference.id]);
  for (const skippedReferenceIds of [null, [foreign.id], ['reference_missing']]) {
    const rejected = await f.http(`/api/sessions/${session.id}/discovery`, { token, method: 'POST', body: { reason: 'refill', skippedReferenceIds } });
    assert.equal(rejected.status, 400);
  }
  const client = await f.client();
  const view = await client.callTool({ name: 'get_session', arguments: { sessionId: session.id } });
  assert.deepEqual(view.structuredContent.session.discovery.requests[0].skippedReferenceIds, [candidate.id, reference.id]);
  const after = f.app.store.getSession(session.id);
  assert.deepEqual(after.references, before.references);
  assert.deepEqual(after.reviews, before.reviews);
  assert.deepEqual(after.batches, before.batches);
  assert.equal(f.app.store.getSession(other.id).discovery, undefined);
});


test('Antigravity MCP App and native browser share one session without using Codex control', async t => {
  const f = await fixture(t);
  const client = await f.client(undefined, 'antigravity');
  const opened = await client.callTool({ name: 'open_like_that', arguments: { brief: 'Antigravity MCP App test', platform: 'web' } });
  assert.equal(opened.isError, undefined);
  const sessionId = opened.structuredContent.sessionId;
  assert.equal(opened.structuredContent.agent.harness, 'antigravity');
  assert.match(opened.structuredContent.url, /^http:\/\/127\.0\.0\.1:\d+\/\?session=/);

  const resource = await client.readResource({ uri: 'ui://like-that/app.html' });
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(resource.contents[0].text, /__LIKE_THAT_MCP_APP__/);
  assert.match(resource.contents[0].text, /__MCP_EXT_APPS__/);

  const session = f.app.store.getSession(sessionId);
  const { token, reference } = await importReference(f, session);
  const media = await client.callTool({ name: 'app_get_media', arguments: { sessionId, mediaId: reference.mediaId } });
  assert.equal(media.isError, undefined);
  assert.equal(media.structuredContent.mimeType, 'image/png');
  assert.ok(media.structuredContent.base64.length > 20);

  // User opens the session in their native browser and submits feedback via delivery: 'mcp'
  await f.http(`/api/sessions/${sessionId}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Submitted from native browser tab', completed: true } });
  const submitted = await f.http(`/api/sessions/${sessionId}/batches`, { token, method: 'POST', body: { intent: 'start', delivery: 'mcp' } });
  assert.equal(submitted.status, 201);
  assert.equal(submitted.value.delivery.state, 'pending');
  assert.equal(submitted.value.handoff, null);

  // Open MCP App builds the prompt and marks the browser-submitted batch relayed
  const promptRes = await client.callTool({ name: 'app_get_prompt', arguments: { sessionId, id: submitted.value.id, purpose: 'feedback' } });
  assert.match(promptRes.structuredContent.prompt, /this Antigravity chat/);
  assert.match(promptRes.structuredContent.prompt, new RegExp(submitted.value.id));
  const relayed = await client.callTool({ name: 'app_mark_relayed', arguments: { sessionId, id: submitted.value.id } });
  assert.equal(relayed.structuredContent.delivery.state, 'accepted');
  assert.equal(relayed.structuredContent.delivery.route, 'mcp-app');

  const feedback = await client.callTool({ name: 'get_feedback', arguments: { sessionId, batchId: submitted.value.id } });
  assert.equal(feedback.structuredContent.batches[0].reviews[0].notes, 'Submitted from native browser tab');
  const received = await client.callTool({ name: 'ack_feedback', arguments: { sessionId, batchId: submitted.value.id, state: 'received' } });
  assert.equal(received.structuredContent.batch.state, 'received');
  const published = await client.callTool({ name: 'publish_preview', arguments: { sessionId, artifactId: 'fixture-agy-preview', sourceRevision: 'fixture-source', screenshots: [{ localPath: f.imagePath, viewport: { width: 160, height: 100 } }], appliedBatchIds: [submitted.value.id] } });
  assert.equal(published.isError, undefined);
  assert.deepEqual(published.structuredContent.revision.appliedBatchIds, [submitted.value.id]);

  await client.close();
  await f.restart();
  const reader = await f.client(undefined, 'codex');
  const resumed = await reader.callTool({ name: 'get_session', arguments: { sessionId } });
  assert.equal(resumed.structuredContent.agent.harness, 'antigravity');
  assert.equal(resumed.structuredContent.session.batches[0].state, 'applied');
  assert.equal(f.hostFactoryCalls, 0);
});


test('MCP launch binding requires explicit harness and surface without mutating saved sessions', async t => {
  const f = await fixture(t);
  const client = await f.client(undefined, 'antigravity');
  const created = await client.callTool({ name: 'create_session', arguments: { brief: 'Unbound launcher fixture', platform: 'web' } });
  assert.equal(created.isError, undefined);
  const session = created.structuredContent.session;
  assert.deepEqual(created.structuredContent.agent, { harness: null, surface: null, name: 'your agent', continueLabel: 'Continue in your agent' });
  assert.equal(created.structuredContent.connection.error.code, 'HOST_NOT_BOUND');
  const sessionCount = f.app.store.db.prepare('SELECT count(*) AS count FROM sessions').get().count;
  for (const binding of [{ threadId: 'exact-chat' }, { threadId: 'exact-chat', harness: 'codex' }, { threadId: 'exact-chat', surface: 'desktop' }]) {
    for (const name of ['create_session', 'bind_session']) {
      const result = await client.callTool({ name, arguments: { ...(name === 'create_session' ? { brief: 'Rejected launcher fixture', platform: 'web' } : { sessionId: session.id }), binding } });
      assert.equal(result.isError, true);
      assert.equal(JSON.parse(result.content[0].text).error.code, 'LAUNCHER_IDENTITY_REQUIRED');
      assert.equal(f.app.store.db.prepare('SELECT count(*) AS count FROM sessions').get().count, sessionCount);
      assert.equal(f.app.store.getSession(session.id).binding, session.binding);
    }
  }
  const binding = { harness: 'antigravity', surface: 'desktop' };
  const bound = await client.callTool({ name: 'bind_session', arguments: { sessionId: session.id, binding } });
  assert.equal(bound.isError, undefined);
  assert.equal(bound.structuredContent.agent.name, 'Antigravity');
  assert.deepEqual(f.app.store.getSession(session.id).binding, binding);
  for (const invalid of [{ ...binding, surface: 'unknown' }, { ...binding, harness: 'claude-code' }]) {
    const result = await client.callTool({ name: 'bind_session', arguments: { sessionId: session.id, binding: invalid } });
    assert.equal(result.isError, true);
    assert.deepEqual(f.app.store.getSession(session.id).binding, binding);
  }
  assert.equal(f.hostFactoryCalls, 0);
});

test('unsupported persisted Codex surfaces cannot construct an automatic host or draft route', async t => {
  const f = await fixture(t);
  const client = await f.client();
  const sessions = [];
  for (const surface of ['vscode', 'unknown']) {
    const session = f.app.store.createSession({ brief: 'Unsupported surface fixture', platform: 'web', binding: { threadId: 'exact-codex-chat', harness: 'codex', surface, socketPath: '/unused-codex.sock', draftHandoff: true, draftHandoffVerified: true } });
    sessions.push(session);
    const view = await f.http(`/api/sessions/${session.id}`);
    assert.equal(view.value.agent.name, 'Codex');
    assert.equal(view.value.connection.error.code, 'HOST_DELIVERY_UNSUPPORTED');
    const { token, reference } = await importReference(f, session);
    await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Preserve unsupported-surface feedback' } });
    const submitted = await f.http(`/api/sessions/${session.id}/batches`, { token, method: 'POST', body: { intent: 'start' } });
    assert.equal(submitted.value.delivery.error.code, 'HOST_DELIVERY_UNSUPPORTED');
    assert.equal(submitted.value.handoff, null);
    const verification = await client.callTool({ name: 'verify_host', arguments: { sessionId: session.id, action: 'inspect' } });
    assert.equal(verification.isError, true);
    assert.equal(JSON.parse(verification.content[0].text).error.code, 'HOST_DELIVERY_UNSUPPORTED');
  }
  assert.equal(f.hostFactoryCalls, 0);
  await client.close();
  await f.restart();
  for (const session of sessions) {
    const resumed = await f.http(`/api/sessions/${session.id}`);
    assert.equal(resumed.value.connection.error.code, 'HOST_DELIVERY_UNSUPPORTED');
    assert.equal(resumed.value.batches[0].handoff, null);
  }
  assert.equal(f.hostFactoryCalls, 0);
  const cli = f.app.store.createSession({ brief: 'Supported Codex CLI fixture', platform: 'web', binding: { threadId: 'exact-cli-chat', harness: 'codex', surface: 'cli' } });
  assert.equal((await f.app.connection(cli.id)).error.code, 'HOST_CHAT_NOT_LOADED');
  assert.equal(f.hostFactoryCalls, 1);
});


test('browser Skip survives restart and the same image remains available to another session', async t => {
  const f = await fixture(t);const session = await createSession(f);
  const { token, media, reference } = await importReference(f, session);
  await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Draft to discard', completed: false } });
  const skipped = await f.http(`/api/sessions/${session.id}/references/${reference.id}/skip`, { token, method: 'POST', body: {} });
  assert.equal(skipped.status, 200);
  assert.deepEqual(skipped.value.skippedReferenceIds, [reference.id]);
  await f.restart();
  const resumed = await f.http(`/api/sessions/${session.id}`, { token });
  assert.deepEqual(resumed.value.skippedReferenceIds, [reference.id]);
  assert.deepEqual(resumed.value.reviews, []);
  assert.deepEqual(resumed.value.batches, []);
  const reimported = await f.http(`/api/sessions/${session.id}/references`, { method: 'POST', body: { mediaId: media.id } });
  assert.equal(reimported.status, 409);
  assert.equal(reimported.value.error.code, 'REFERENCE_SKIPPED');
  const other = await createSession(f);
  const allowed = await f.http(`/api/sessions/${other.id}/references`, { method: 'POST', body: { mediaId: media.id } });
  assert.equal(allowed.status, 201);
  assert.equal((await f.http(`/api/sessions/${other.id}/references/${reference.id}/skip`, { method: 'POST', body: {} })).status, 404);
});

test('selected completed feedback freezes without including another recoverable draft', async t => {
  const f = await fixture(t);const session = await createSession(f);
  const { reference, media } = await importReference(f, session);
  const next = f.app.store.addReference(session.id, { mediaId: media.id });
  const completed = f.app.store.saveReview(session.id, { targetId: reference.id, notes: 'Saved with Save and next', completed: true });
  const draft = f.app.store.saveReview(session.id, { targetId: next.id, notes: 'Still typing this', completed: false });
  const submitted = await f.http(`/api/sessions/${session.id}/batches`, { method: 'POST', body: { intent: 'start', reviewIds: [completed.id] } });
  assert.equal(submitted.status, 201);
  assert.deepEqual(submitted.value.reviews.map(review => review.id), [completed.id]);
  await f.restart();
  const resumed = f.app.store.getSession(session.id);
  assert.equal(resumed.reviews.find(review => review.id === draft.id).notes, 'Still typing this');
  assert.equal(resumed.batches[0].reviews.length, 1);
  const finished = f.app.store.saveReview(session.id, { targetId: next.id, notes: 'Still typing this', completed: true, baseVersion: draft.version });
  const second = await f.http(`/api/sessions/${session.id}/batches`, { method: 'POST', body: { intent: 'refine', reviewIds: [finished.id] } });
  assert.equal(second.status, 201);
  assert.deepEqual(second.value.reviews.map(review => review.id), [draft.id]);
  assert.equal(second.value.reviews[0].completed, true);
  assert.equal((await f.http(`/api/sessions/${session.id}/batches`, { method: 'POST', body: { reviewIds: ['review_foreign'] } })).status, 400);
});


test('published matching iterations resolve through HTTP and the installed MCP contract without applied batch IDs', async t => {
  const f = await fixture(t);
  const session = await createSession(f);
  const { token, reference } = await importReference(f, session);
  await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Round one', completed: true } });
  const first = await f.http(`/api/sessions/${session.id}/batches`, { token, method: 'POST', body: { intent: 'start' } });
  assert.equal(first.value.iteration, 1);
  assert.equal(first.value.iterationStatus, 'pending');
  const client = await f.client();
  const publication = await client.callTool({ name: 'publish_preview', arguments: { sessionId: session.id, artifactId: 'iteration-1', sourceRevision: 'dirty:1', screenshots: [{ localPath: f.imagePath }], appliedBatchIds: [] } });
  assert.equal(publication.isError, undefined);
  const revision = publication.structuredContent.revision;
  let view = await f.http(`/api/sessions/${session.id}`, { token });
  assert.equal(view.value.batches[0].iterationRevisionId, revision.id);
  assert.equal(view.value.batches[0].iterationStatus, 'ready');
  assert.equal(view.value.batches[0].appliedRevisionId, null);
  const evidence = await client.callTool({ name: 'get_feedback', arguments: { sessionId: session.id, batchId: first.value.id } });
  assert.equal(evidence.structuredContent.batches[0].iterationRevisionId, revision.id);
  await f.http(`/api/sessions/${session.id}/reviews`, { token, method: 'PUT', body: { targetId: reference.id, notes: 'Round two', completed: true, baseVersion: 1 } });
  const second = await f.http(`/api/sessions/${session.id}/batches`, { token, method: 'POST', body: { intent: 'refine' } });
  assert.equal(second.value.iteration, 2);
  view = await f.http(`/api/sessions/${session.id}`, { token });
  assert.equal(view.value.batches[1].iterationRevisionId, null);
  await client.close();
  await f.restart();
  view = await f.http(`/api/sessions/${session.id}`, { token });
  assert.equal(view.value.batches[0].iterationStatus, 'ready');
  assert.equal(view.value.batches[1].iterationStatus, 'pending');
});
