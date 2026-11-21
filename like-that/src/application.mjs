import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { Store } from './store.mjs';
import { CodexHost } from './host.mjs';
import { MAX_MEDIA, prepareReviewImage, importRemote } from './media.mjs';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createTools } from './tools.mjs';
import { agentIdentity, draftHandoff } from './handoff.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const failure = (code, message, recovery) => ({ code, message, recovery });
const safeEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function createApplication({ dataDir, port = 47321, hostFactory = options => new CodexHost(options) }) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const secretPath = join(dataDir, 'service-key');
  if (!existsSync(secretPath)) {
    try { writeFileSync(secretPath, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const ownerToken = readFileSync(secretPath, 'utf8').trim();
  const store = new Store(dataDir);
  const registry = JSON.parse(readFileSync(join(root, 'registry', 'sources.json'), 'utf8'));
  const sourceCatalogue = { checkedDate: registry.checked_date, sourceCount: registry.sources.length, sources: registry.sources.map(source => ({ name: source.name, url: source.url, browseUrl: source.browse_url ?? source.url, coverage: source.coverage, navigation: source.navigation, access: source.access })) };
  store.db.exec('CREATE TABLE IF NOT EXISTS runtime_delivery (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS runtime_proof (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  let origin = `http://127.0.0.1:${port}`;
  const hosts = new Map();
  const inFlight = new Map();
  const persisted = table => ({
    get(id) { const row = store.db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id); return row ? JSON.parse(row.data) : undefined; },
    set(id, value) { store.db.prepare(`INSERT INTO ${table} VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`).run(id, JSON.stringify(value)); }
  });
  const deliveries = persisted('runtime_delivery');
  const proofs = persisted('runtime_proof');
  const challenges = new Map();
  const proofKey = session => JSON.stringify(session.binding);
  function recordProof(sessionId, patch) {
    const key = proofKey(store.getSession(sessionId));
    proofs.set(key, { ...proofs.get(key), ...patch, at: new Date().toISOString() });
  }
  const tokenFor = id => `${id}.${createHmac('sha256', ownerToken).update(id).digest('base64url')}`;
  const urlFor = id => `${origin}/?session=${encodeURIComponent(id)}`;
  const hostFor = session => {
    const agent = agentIdentity(session);
    if (!session.binding?.threadId || agent.harness !== 'codex' || !['desktop', 'cli'].includes(agent.surface)) return null;
    const key = `${agent.surface}:${session.binding.socketPath ?? ''}:${session.binding.threadId}`;
    if (!hosts.has(key)) hosts.set(key, hostFactory(session.binding));
    return hosts.get(key);
  };
  function unavailableDelivery(session) {
    if (!session.binding?.threadId) return failure('HOST_NOT_BOUND', 'This session has no bound chat.', 'Invoke Like That from the intended agent chat and bind this session to it.');
    const agent = agentIdentity(session);
    return failure('HOST_DELIVERY_UNSUPPORTED', `Automatic delivery to ${agent.name} is unavailable.`, 'Use the verified draft handoff when available, or return to the agent chat that launched this saved session.');
  }
  async function connection(id) {
    const session = store.getSession(id);
    const host = hostFor(session);
    const state = { agent: agentIdentity(session), ready: false, connected: false, toolVisible: false, imagesVerified: false, activeDeliveryVerified: false, idleDeliveryVerified: false };
    if (!host) return { ...state, error: unavailableDelivery(session) };
    try {
      const inspection = await host.inspect();
      state.connected = true;
      const tools = await host.tools();
      state.toolVisible = Object.keys(tools.tools ?? {}).length > 0;
      const proof = proofs.get(proofKey(session)) ?? {};
      Object.assign(state, { imagesVerified: proof.imagesVerified === true, activeDeliveryVerified: proof.activeDeliveryVerified === true, idleDeliveryVerified: proof.idleDeliveryVerified === true });
      state.ready = state.connected && state.toolVisible && state.imagesVerified && state.activeDeliveryVerified && state.idleDeliveryVerified;
      return { ...state, working: inspection.status === 'active', inspection, error: state.ready ? null : failure(state.toolVisible ? 'HOST_EVIDENCE_UNVERIFIED' : 'MCP_TOOLS_UNAVAILABLE', state.toolVisible ? 'Agent image inspection and active/idle delivery have not all been verified in this chat.' : 'Like That tools are not registered in the bound chat.', state.toolVisible ? 'Complete the live host delivery proof before using this host for a design session.' : 'Install the local bundle in this host, refresh MCP configuration, and verify tool/image visibility in the bound chat.') };
    } catch (error) {
      return { ...state, error: failure(error.code ?? 'HOST_CONNECTION_FAILED', error.message, error.recovery ?? 'Connect to the supported endpoint that already controls this chat. A different daemon cannot safely take over this chat.') };
    }
  }
  async function deliver(sessionId, batchId, { purpose = 'feedback' } = {}) {
    if (inFlight.has(batchId)) return inFlight.get(batchId);
    const job = (async () => {
      const isDiscovery = purpose === 'discovery';
      if (isDiscovery) store.syncDiscovery(sessionId);
      const session = store.getSession(sessionId);
      const batch = (isDiscovery ? session.discovery?.requests ?? [] : session.batches).find(b => b.id === batchId);
      if (!batch) throw Object.assign(new Error(isDiscovery ? 'Discovery request not found.' : 'Batch not found.'), { status: 404 });
      const decorate = isDiscovery ? decorateDiscovery : decorateBatch;
      if ((isDiscovery ? batch.state === 'fulfilled' : batch.iterationRevisionId || ['received', 'applied'].includes(batch.state)) || deliveries.get(batchId)?.state === 'accepted') return decorate(batch, session);
      const host = hostFor(session);
      try {
        if (!host) { const error = unavailableDelivery(session); throw Object.assign(new Error(error.message), error); }
        await host.inspect();
        const advertised = await host.tools();
        if (!Object.keys(advertised.tools ?? {}).length) throw Object.assign(new Error('Like That tools are unavailable in the bound chat.'), { code: 'MCP_TOOLS_UNAVAILABLE', recovery: 'Install the bundle and verify live MCP tool and image visibility in this chat.' });
        const imagePaths = isDiscovery ? [] : [...new Set(batch.reviews.map(r => r.mediaId ?? r.target?.mediaId).filter(Boolean))].map(id => store.getMedia(id).path);
        const result = await host.deliver({ ...(isDiscovery ? { purpose, requestId: batchId, discovery: batch } : { batchId, intent: batch.intent }), sessionId, brief: session.brief, imagePaths });
        deliveries.set(batchId, { ...result, updatedAt: new Date().toISOString() });
      } catch (error) {
        deliveries.set(batchId, { state: 'failed', error: failure(error.code ?? 'HOST_DELIVERY_FAILED', error.message, error.recovery ?? `Reconnect the bound host and retry this retained ${isDiscovery ? 'discovery request' : 'batch'}.`), updatedAt: new Date().toISOString() });
      }
      return decorate(batch, session);
    })();
    inFlight.set(batchId, job);
    try { return await job; } finally { inFlight.delete(batchId); }
  }
  function decorateBatch(batch, session = store.getSession(batch.sessionId)) { return { ...batch, delivery: deliveries.get(batch.id) ?? { state: 'pending' }, handoff: draftHandoff(session, batch) }; }
  function decorateDiscovery(request, session = store.getSession(request.sessionId)) { return { ...request, delivery: deliveries.get(request.id) ?? { state: 'pending' }, handoff: draftHandoff(session, request, { purpose: 'discovery' }) }; }
  function syncDiscovery(id, session) {
    const discovery = store.syncDiscovery(id);
    const resolved = session ?? store.getSession(id);
    return { ...discovery, requests: discovery.requests.map(request => decorateDiscovery(request, resolved)) };
  }
  async function sessionView(id) {
    store.syncDiscovery(id);
    const session = store.getSession(id);
    const discovery = { ...(session.discovery ?? { requests: [] }), requests: (session.discovery?.requests ?? []).map(request => decorateDiscovery(request, session)) };
    return { ...session, agent: agentIdentity(session), batches: session.batches.map(batch => decorateBatch(batch, session)), discovery, sourceCatalogue, connection: await connection(id) };
  }
  async function importBytes(bytes, metadata, sessionId) {
    if (bytes.length > MAX_MEDIA) throw Object.assign(new Error('Image exceeds 20 MB.'), { status: 413 });
    const prepared = await prepareReviewImage(bytes);
    let originalMediaId;
    if (prepared.derived) {
      originalMediaId = store.putMedia(bytes, { ...metadata, ...prepared.originalMetadata }).id;
      if (sessionId) store.grantMedia(sessionId, originalMediaId);
    }
    const media = store.putMedia(prepared.bytes, { ...metadata, ...prepared.metadata, ...(originalMediaId ? { originalMediaId } : {}) });
    if (sessionId) store.grantMedia(sessionId, media.id);
    const { path, ...publicMedia } = media;
    return publicMedia;
  }
  function markRelayed(id, route = 'mcp-app') {
    const entry = { state: 'accepted', route, updatedAt: new Date().toISOString() };
    deliveries.set(id, entry);
    return entry;
  }
  const app = { store, dataDir, ownerToken, tokenFor, urlFor, agentIdentity, connection, deliver, importBytes, hostFor, recordProof, challenges, deliveries, sourceCatalogue, syncDiscovery, sessionView, decorateBatch, decorateDiscovery, markRelayed, get origin() { return origin; } };
  const mcp = createMcpHandler(() => createTools(app));
  const mcpNode = toNodeHandler(mcp);
  function json(res, status, value) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); }
  async function body(req, limit = 1024 * 1024) {
    let size = 0; const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw Object.assign(new Error('Request is too large.'), { status: 413 });
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  function scope(req, sessionId) {
    const token = req.headers.authorization?.replace(/^Bearer /, '');
    if (!token) {
      if (sessionId) store.getSession(sessionId);
      return { sessionId };
    }
    if (safeEqual(token, ownerToken)) return { owner: true };
    const id = token?.split('.')[0];
    if (id && safeEqual(token, tokenFor(id))) { store.getSession(id); return { sessionId: id }; }
    throw Object.assign(new Error('Open this session from the local launcher or agent to restore its connection.'), { status: 401, code: 'SESSION_AUTH_REQUIRED' });
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; frame-src http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const expectedHost = new URL(origin).host;
      if (req.headers.host !== expectedHost) throw Object.assign(new Error('Unrecognized local service host.'), { status: 403 });
      if (req.headers.origin && req.headers.origin !== origin) throw Object.assign(new Error('This origin cannot access the local evidence store.'), { status: 403, code: 'ORIGIN_REJECTED' });
      const url = new URL(req.url, origin);
      if (url.pathname === '/health' && req.method === 'GET') return json(res, 200, { name: 'like-that-local', version: '0.1.0' });
      if (['/', '/app.js', '/styles.css', '/fonts/geist-sans.ttf'].includes(url.pathname) && req.method === 'GET') {
        const filename = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        const headers = { 'Content-Type': filename.endsWith('.html') ? 'text/html; charset=utf-8' : filename.endsWith('.js') ? 'text/javascript; charset=utf-8' : filename.endsWith('.ttf') ? 'font/ttf' : 'text/css; charset=utf-8' };
        if (filename.endsWith('.ttf')) headers['Cache-Control'] = 'public, max-age=31536000, immutable';
        res.writeHead(200, headers);
        res.end(readFileSync(join(root, 'public', filename))); return;
      }
      res.setHeader('Vary', 'Sec-Fetch-Site');
      const site = req.headers['sec-fetch-site'];
      if (site && !['same-origin', 'none'].includes(site)) throw Object.assign(new Error('This origin cannot access the local evidence store.'), { status: 403, code: 'ORIGIN_REJECTED' });
      if (!req.headers.authorization && !['GET', 'HEAD'].includes(req.method) && req.headers.origin !== origin) throw Object.assign(new Error('Local review changes require a same-origin request.'), { status: 403, code: 'ORIGIN_REJECTED' });
      let parts;
      try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
      catch { throw Object.assign(new Error('Malformed request path.'), { status: 400, code: 'INVALID_PATH' }); }
      const requestedSessionId = parts[0] === 'api' && parts[1] === 'sessions' ? parts[2] : url.searchParams.get('session');
      const auth = scope(req, requestedSessionId);
      if (url.pathname === '/mcp') {
        if (!auth.owner) throw Object.assign(new Error('Agent service authorization required.'), { status: 403 });
        await mcpNode(req, res); return;
      }
      if (url.pathname === '/api/shutdown' && req.method === 'POST') {
        if (!auth.owner) throw Object.assign(new Error('Agent service authorization required.'), { status: 403 });
        json(res, 200, { stopping: true });
        setImmediate(() => server.emit('shutdown-requested'));
        return;
      }
      const sessionId = requestedSessionId ?? auth.sessionId;
      if (auth.sessionId && sessionId !== auth.sessionId) throw Object.assign(new Error('This token belongs to another session.'), { status: 403 });
      if (url.pathname === '/api/host') return json(res, 200, { connection: await connection(sessionId) });
      if (url.pathname === '/api/registry') return json(res, 200, JSON.parse(readFileSync(join(root, 'registry', 'sources.json'), 'utf8')));
      if (parts[0] === 'media' && req.method === 'GET') {
        if (!auth.owner && !store.ownsMedia(sessionId, parts[1])) throw Object.assign(new Error('Image does not belong to this session.'), { status: 403 });
        const media = store.getMedia(parts[1]);
        res.writeHead(200, { 'Content-Type': media.mimeType }); res.end(readFileSync(media.path)); return;
      }
      if (url.pathname === '/api/media' && req.method === 'POST') {
        if (!auth.owner) store.getSession(sessionId);
        return json(res, 201, await importBytes(await body(req, MAX_MEDIA), {}, sessionId));
      }
      const input = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? JSON.parse((await body(req)).toString() || '{}') : null;
      if (url.pathname === '/api/import-url' && req.method === 'POST') {
        if (!auth.owner) store.getSession(sessionId);
        const imported = await importRemote(input.url);
        return json(res, 201, await importBytes(imported.bytes, { sourceUrl: imported.sourceUrl }, sessionId));
      }
      if (parts[0] !== 'api' || parts[1] !== 'sessions') throw Object.assign(new Error('Not found.'), { status: 404 });
      if (parts.length === 2) {
        if (!auth.owner) throw Object.assign(new Error('Agent authorization required.'), { status: 403 });
        if (req.method === 'GET') return json(res, 200, store.listSessions());
        if (req.method === 'POST') { const session = store.createSession(input); return json(res, 201, { ...session, agent: agentIdentity(session), url: urlFor(session.id) }); }
      }
      if (parts.length === 3 && req.method === 'GET') return json(res, 200, await sessionView(sessionId));
      if (parts.length === 3 && req.method === 'PATCH') {
        if (!auth.owner && Object.hasOwn(input, 'binding')) throw Object.assign(new Error('Only the agent may change the chat binding.'), { status: 403 });
        const session = store.updateSession(sessionId, input);
        return json(res, 200, { ...session, agent: agentIdentity(session) });
      }
      if (parts[3] === 'discovery' && req.method === 'POST') {
        if (parts.length === 6 && parts[5] === 'retry') return json(res, 200, await deliver(sessionId, parts[4], { purpose: 'discovery' }));
        if (parts.length !== 4) throw Object.assign(new Error('Not found.'), { status: 404 });
        const currentSession = store.getSession(sessionId);
        const previous = new Set((currentSession.discovery?.requests ?? []).map(request => request.id));
        const discovery = store.requestDiscovery(sessionId, { reason: input.reason, remainingCount: input.remainingCount, requestedCount: input.requestedCount, catalogue: sourceCatalogue, skippedReferenceIds: input.skippedReferenceIds });
        const pending = discovery.requests.find(request => request.state === 'pending');
        if (pending && !deliveries.get(pending.id) && agentIdentity(currentSession).harness !== 'antigravity') await deliver(sessionId, pending.id, { purpose: 'discovery' });
        return json(res, discovery.requests.some(request => !previous.has(request.id)) ? 201 : 200, syncDiscovery(sessionId));
      }
      if (parts[3] === 'references' && parts.length === 6 && parts[5] === 'skip' && req.method === 'POST') return json(res, 200, store.skipReference(sessionId, parts[4]));
      if (parts[3] === 'references' && parts.length === 4 && req.method === 'POST') {
        const items = input.items ?? [input];
        if (!auth.owner && items.some(item => !store.ownsMedia(sessionId, item.mediaId))) throw Object.assign(new Error('Import the image into this session first.'), { status: 403 });
        const references = items.map(item => store.addReference(sessionId, item));
        syncDiscovery(sessionId);
        return json(res, 201, references);
      }
      if (parts[3] === 'reviews' && req.method === 'PUT') return json(res, 200, store.saveReview(sessionId, input));
      if (parts[3] === 'reviews' && req.method === 'DELETE') return json(res, 200, store.deleteReview(sessionId, parts[4], { explicit: url.searchParams.get('explicit') === 'true', mediaId: url.searchParams.get('mediaId') ?? undefined }));
      if (parts[3] === 'batches' && req.method === 'POST') {
        if (parts[5] === 'retry') return json(res, 200, await deliver(sessionId, parts[4]));
        if (input.delivery === 'draft') {
          const handoff = draftHandoff(store.getSession(sessionId), { intent: input.intent });
          if (!handoff?.runtimeVerified) throw Object.assign(new Error('The draft handoff has not been verified for this chat.'), { status: 409, code: 'HANDOFF_UNAVAILABLE' });
          return json(res, 201, decorateBatch(store.submitBatch(sessionId, input)));
        }
        if (input.delivery === 'mcp') {
          return json(res, 201, decorateBatch(store.submitBatch(sessionId, input)));
        }
        const batch = store.submitBatch(sessionId, input);
        return json(res, 201, await deliver(sessionId, batch.id));
      }
      throw Object.assign(new Error('Not found.'), { status: 404 });
    } catch (error) {
      if (!res.headersSent) json(res, error.status ?? (error instanceof SyntaxError ? 400 : 500), { error: { code: error.code ?? 'REQUEST_FAILED', message: error.status || error.code || error instanceof SyntaxError ? error.message : 'The local request failed. Your saved evidence is retained.', recovery: error.recovery } });
      else res.end();
    }
  });
  return {
    ...app, server, get origin() { return origin; },
    async listen() {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
      origin = `http://127.0.0.1:${server.address().port}`;
      return origin;
    },
    async close() { await mcp.close(); for (const host of hosts.values()) await host.close(); await new Promise(resolve => server.close(resolve)); store.close(); }
  };
}
