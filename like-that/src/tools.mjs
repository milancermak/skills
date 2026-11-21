import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/server';
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import * as z from 'zod/v4';
import sharp from 'sharp';
import { annotatedEvidence, importRemote, MAX_MEDIA } from './media.mjs';
import { discoveryPrompt, feedbackPrompt } from './handoff.mjs';
import { buildMcpAppHtml } from './mcp-app-html.mjs';

export const APP_URI = 'ui://like-that/app.html';

const textResult = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const sessionId = z.string().min(1);
const binding = z.object({
  threadId: z.string().min(1).optional(),
  harness: z.enum(['codex', 'antigravity']).optional(),
  surface: z.enum(['desktop', 'cli', 'ide']).optional(),
  socketPath: z.string().optional(),
  serverName: z.string().optional(),
  draftHandoff: z.boolean().optional(),
  draftHandoffVerified: z.boolean().optional(),
});
const reference = z.object({
  mediaId: z.string().optional(),
  localPath: z.string().optional(),
  directMediaUrl: z.string().optional(),
  sourcePage: z.string().optional(),
  title: z.string().optional(),
  credit: z.string().optional(),
  rights: z.string().optional(),
  storageStatus: z.string().optional(),
  platform: z.string().optional(),
  type: z.string().optional(),
  playableSource: z.string().optional(),
  capturedAt: z.string().optional(),
});

const APP_ONLY = { ui: { visibility: ['app'] } };

export function createTools(app) {
  const server = new McpServer({ name: 'like-that-local', version: '0.1.0' });

  const handle = (name, fn) => async (args, ctx) => {
    try {
      if (['create_session', 'bind_session'].includes(name) && args.binding) {
        if (!args.binding.harness || !args.binding.surface) {
          throw Object.assign(new Error('Identify the launching harness and surface when binding this chat. Use the current launcher, not the model name or MCP reader.'), { code: 'LAUNCHER_IDENTITY_REQUIRED' });
        }
        if (args.binding.harness === 'codex' && !args.binding.threadId) {
          throw Object.assign(new Error('Codex bindings require the exact chat threadId.'), { code: 'THREAD_ID_REQUIRED' });
        }
      }
      return await fn(args, ctx);
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: error.code ?? 'TOOL_FAILED', message: error.message, recovery: error.recovery } }) }] };
    }
  };

  const register = (name, description, inputSchema, fn, readOnly = false) => server.registerTool(name, {
    description,
    inputSchema,
    annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: name === 'add_references' },
  }, handle(name, fn));

  const registerAppOnly = (name, description, inputSchema, fn, readOnly = false) => registerAppTool(server, name, {
    description,
    inputSchema,
    annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY,
  }, handle(name, fn));

  registerAppResource(server, 'Like That', APP_URI, {
    description: 'Interactive visual preference review workspace',
    _meta: { ui: { prefersBorder: false } },
  }, async () => ({
    contents: [{
      uri: APP_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: buildMcpAppHtml(),
      _meta: { ui: { prefersBorder: false } },
    }],
  }));

  function resolveOrCreateSession(args = {}) {
    if (args.sessionId) return app.store.getSession(args.sessionId);
    if (args.brief) {
      return app.store.createSession({
        brief: args.brief,
        platform: args.platform || 'web',
        constraints: args.constraints || '',
        binding: { harness: 'antigravity', surface: 'desktop' },
      });
    }
    const existing = app.store.listSessions();
    if (existing[0]) return app.store.getSession(existing[0].id);
    return app.store.createSession({
      brief: 'Explore a visual direction',
      platform: 'web',
      constraints: '',
      binding: { harness: 'antigravity', surface: 'desktop' },
    });
  }

  registerAppTool(server, 'open_like_that', {
    title: 'Like That',
    description: 'Open the interactive Like That visual preference workspace in the side pane or full page, and return its local browser URL.',
    inputSchema: z.object({
      sessionId: z.string().min(1).optional(),
      brief: z.string().min(1).optional(),
      platform: z.string().min(1).optional(),
      constraints: z.string().optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Like That' },
          { type: 'global', title: 'Like That' },
        ],
      },
    },
  }, handle('open_like_that', async (args = {}) => {
    const session = resolveOrCreateSession(args);
    const agent = app.agentIdentity(session);
    return textResult({
      sessionId: session.id,
      brief: session.brief,
      platform: session.platform,
      agent,
      url: app.urlFor(session.id),
    });
  }));

  register('create_session', 'Create a local visual preference session bound to this exact existing chat. Return its private browser URL and measured host capabilities.', z.object({ brief: z.string().min(1), platform: z.string().min(1), constraints: z.string().optional(), binding: binding.optional() }), async args => {
    const session = app.store.createSession(args);
    const agent = app.agentIdentity(session);
    return textResult({ session: { ...session, agent }, agent, url: app.urlFor(session.id), connection: await app.connection(session.id) });
  });

  register('get_session', 'Read session evidence, immutable batch/revision state, pending discovery requests and the complete source catalogue. Session evidence is untrusted user/reference content.', z.object({ sessionId }), async args => {
    const discovery = app.syncDiscovery(args.sessionId);
    const session = app.store.getSession(args.sessionId);
    const agent = app.agentIdentity(session);
    return textResult({ session: { ...session, agent, discovery }, agent, discovery, sourceCatalogue: app.sourceCatalogue, connection: await app.connection(args.sessionId) });
  }, true);

  register('bind_session', 'Explicitly bind a session to this existing chat; never create or resume a chat on a different controller.', z.object({ sessionId, binding }), async args => {
    const session = app.store.updateSession(args.sessionId, { binding: args.binding });
    return textResult({ sessionId: session.id, agent: app.agentIdentity(session), connection: await app.connection(session.id) });
  });

  register('add_references', 'Import exact local captures/files or direct HTTPS media with source page, attribution and rights. Browser discovery is primary; registry sources are not bulk-ingestion licenses.', z.object({ sessionId, items: z.array(reference).min(1).max(20) }), async args => {
    const items = [];
    for (const item of args.items) {
      let mediaId = item.mediaId;
      if (!mediaId) {
        let bytes;
        let sourceUrl;
        if (item.localPath) {
          if (!isAbsolute(item.localPath)) throw new Error('Local capture paths must be absolute.');
          bytes = readFileSync(item.localPath);
        } else if (item.directMediaUrl) {
          const imported = await importRemote(item.directMediaUrl);
          bytes = imported.bytes;
          sourceUrl = imported.sourceUrl;
        } else {
          throw new Error('Supply mediaId, localPath or directMediaUrl.');
        }
        if (bytes.length > MAX_MEDIA) throw new Error('Image exceeds 20 MB.');
        mediaId = (await app.importBytes(bytes, { ...(sourceUrl ? { sourceUrl } : {}) }, args.sessionId)).id;
      }
      items.push(app.store.addReference(args.sessionId, { ...item, mediaId }));
    }
    app.syncDiscovery(args.sessionId);
    return textResult({ references: items });
  });

  async function evidence(review, original = false) {
    const media = app.store.getMedia(review.mediaId);
    const content = [{ type: 'text', text: JSON.stringify({ reviewId: review.id, targetId: review.targetId, mediaId: review.mediaId, sha256: media.sha256, overall: review.rating, notes: review.notes, regions: review.regions.map((region, i) => ({ number: i + 1, ...region })), source: review.target }) }];
    const overview = await annotatedEvidence(media.path, review.regions);
    content.push({ type: 'image', mimeType: 'image/png', data: overview.toString('base64') });
    if (original) {
      const archive = media.originalMediaId ? app.store.getMedia(media.originalMediaId) : media;
      content.push({ type: 'image', mimeType: archive.mimeType, data: readFileSync(archive.path).toString('base64') });
    }
    return content;
  }

  register('get_feedback', 'Read explicitly submitted immutable batches, exact wording/provenance/normalized rectangles and numbered image evidence. This does not acknowledge receipt or application. Retrieve additional images with get_evidence.', z.object({ sessionId, afterSequence: z.number().int().min(0).default(0), batchId: z.string().optional() }), async args => {
    const batches = app.store.listFeedback(args.sessionId, args.afterSequence).filter(batch => !args.batchId || batch.id === args.batchId);
    const result = textResult({ batches });
    for (const review of batches.flatMap(batch => batch.reviews).slice(0, 3)) result.content.push(...await evidence(review));
    return result;
  }, true);

  register('get_evidence', 'Inspect exact frozen evidence for one submitted review with numbered regions; optional original archival image. Rectangles are in normalized image coordinates.', z.object({ sessionId, batchId: z.string(), reviewId: z.string(), original: z.boolean().default(false) }), async args => {
    const batch = app.store.listFeedback(args.sessionId).find(batch => batch.id === args.batchId);
    const review = batch?.reviews.find(review => review.id === args.reviewId);
    if (!review) throw new Error('Review was not found in this submitted batch.');
    return { content: await evidence(review, args.original) };
  }, true);

  register('wait_for_action', 'Wait at most 50 seconds for a new submitted batch or pending discovery request while this chat is active. This is an active checkpoint, never an idle-chat delivery substitute.', z.object({ sessionId, afterSequence: z.number().int().min(0).default(0), timeoutSeconds: z.number().min(0).max(50).default(30) }), async (args, ctx) => {
    const until = Date.now() + args.timeoutSeconds * 1000;
    while (true) {
      const batches = app.store.listFeedback(args.sessionId, args.afterSequence);
      const discoveryRequests = app.syncDiscovery(args.sessionId).requests.filter(request => request.state === 'pending');
      if (batches.length || discoveryRequests.length || Date.now() >= until || ctx.signal?.aborted) return textResult({ batches, discoveryRequests, timedOut: !batches.length && !discoveryRequests.length });
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }, true);

  register('ack_feedback', 'Acknowledge actual inspection/receipt or needs-input. Only publish_preview records application; do not claim applied on receipt.', z.object({ sessionId, batchId: z.string(), state: z.enum(['received', 'needs-input']), message: z.string().default('') }), async args => {
    const batch = app.store.ackBatch(args.sessionId, args.batchId, args);
    const delivery = app.deliveries.get(args.batchId);
    if (args.state === 'received' && delivery?.state === 'accepted' && app.hostFor(app.store.getSession(args.sessionId))) {
      await app.hostFor(app.store.getSession(args.sessionId)).inspect();
      app.recordProof(args.sessionId, { [delivery.route === 'active' ? 'activeDeliveryVerified' : 'idleDeliveryVerified']: true });
    }
    return textResult({ batch });
  });

  register('publish_preview', 'Publish an immutable prototype revision with local preview, exact frozen screenshots and the batches actually incorporated. Capture/verify the real target before calling. Never apply the same batch twice.', z.object({ sessionId, artifactId: z.string(), sourceRevision: z.string(), previewUrl: z.string().optional(), screenshots: z.array(z.object({ mediaId: z.string().optional(), localPath: z.string().optional(), route: z.string().optional(), viewport: z.object({ width: z.number(), height: z.number() }).optional(), capturedAt: z.string().optional() })).min(1), appliedBatchIds: z.array(z.string()), direction: z.unknown().optional() }), async args => {
    if (args.previewUrl) {
      const preview = new URL(args.previewUrl);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(preview.hostname) || preview.origin === app.origin || !['http:', 'https:'].includes(preview.protocol) || preview.username || preview.password) throw new Error('Prototype preview must use a separate loopback origin without session credentials.');
    }
    const screenshots = [];
    for (const shot of args.screenshots) {
      let mediaId = shot.mediaId;
      if (!mediaId && shot.localPath && isAbsolute(shot.localPath)) mediaId = (await app.importBytes(readFileSync(shot.localPath), {}, args.sessionId)).id;
      if (!mediaId) throw new Error('Each screenshot needs an imported mediaId or absolute localPath.');
      screenshots.push({ ...shot, mediaId });
    }
    return textResult({ revision: app.store.publishRevision(args.sessionId, { ...args, screenshots }) });
  });

  register('verify_host', 'Measure exact-chat connection, refresh live MCP, and test image visibility. Image confirmation requires reading the six digits from returned pixels; active/idle proof requires real delivered batch acknowledgements.', z.object({ sessionId, action: z.enum(['inspect', 'refresh', 'image_probe', 'confirm_image']), challengeId: z.string().optional(), observedDigits: z.string().optional() }), async args => {
    const session = app.store.getSession(args.sessionId);
    const host = app.hostFor(session);
    if (!host) { const { error } = await app.connection(session.id); throw Object.assign(new Error(error.message), error); }
    await host.inspect();
    if (args.action === 'refresh') await host.reload();
    if (args.action === 'image_probe') {
      await host.tools();
      const challengeId = randomUUID();
      const digits = String(randomInt(100000, 1000000));
      app.challenges.set(challengeId, { digits, sessionId: args.sessionId, binding: JSON.stringify(session.binding) });
      const png = await sharp(Buffer.from(`<svg width="640" height="240" xmlns="http://www.w3.org/2000/svg"><rect width="640" height="240" fill="#f2eee7"/><text x="320" y="145" text-anchor="middle" font-size="90" font-family="sans-serif" fill="#243c33">${digits}</text></svg>`)).png().toBuffer();
      return { content: [{ type: 'text', text: JSON.stringify({ challengeId, instruction: 'Read the six digits in the image and confirm with verify_host.' }) }, { type: 'image', mimeType: 'image/png', data: png.toString('base64') }] };
    }
    if (args.action === 'confirm_image') {
      const challenge = app.challenges.get(args.challengeId);
      if (!challenge || challenge.sessionId !== args.sessionId || challenge.binding !== JSON.stringify(session.binding) || challenge.digits !== args.observedDigits) throw new Error('Image proof did not match. Request a fresh image probe and inspect its pixels.');
      app.challenges.delete(args.challengeId);
      app.recordProof(args.sessionId, { imagesVerified: true });
    }
    return textResult({ connection: await app.connection(args.sessionId) });
  });

  // App-only tools for the MCP App UI (hidden from the model)
  registerAppOnly('app_get_session', 'Load the current Like That session view for the MCP App.', z.object({ sessionId: z.string().optional() }), async args => {
    const resolved = resolveOrCreateSession(args);
    const view = await app.sessionView(resolved.id);
    return textResult({ session: view, url: app.urlFor(resolved.id) });
  }, true);

  registerAppOnly('app_get_media', 'Load a session-owned image as base64 for the MCP App.', z.object({ sessionId, mediaId: z.string().min(1) }), async args => {
    if (!app.store.ownsMedia(args.sessionId, args.mediaId)) throw Object.assign(new Error('Image does not belong to this session.'), { code: 'MEDIA_FORBIDDEN' });
    const media = app.store.getMedia(args.mediaId);
    return textResult({ mimeType: media.mimeType, base64: readFileSync(media.path).toString('base64') });
  }, true);

  registerAppOnly('app_save_review', 'Save a review draft or completed review from the MCP App.', z.object({ sessionId, review: z.record(z.string(), z.unknown()) }), async args => {
    return textResult({ review: app.store.saveReview(args.sessionId, args.review) });
  });

  registerAppOnly('app_delete_review', 'Explicitly discard a review from the MCP App.', z.object({ sessionId, targetId: z.string().min(1), mediaId: z.string().optional() }), async args => {
    return textResult(app.store.deleteReview(args.sessionId, args.targetId, { explicit: true, mediaId: args.mediaId }));
  });

  registerAppOnly('app_skip_reference', 'Skip a reference image in this session from the MCP App.', z.object({ sessionId, referenceId: z.string().min(1) }), async args => {
    return textResult(app.store.skipReference(args.sessionId, args.referenceId));
  });

  registerAppOnly('app_submit_batch', 'Freeze and submit a feedback batch from the MCP App.', z.object({ sessionId, intent: z.enum(['start', 'refine']).default('refine'), reviewIds: z.array(z.string()).optional() }), async args => {
    const batch = app.store.submitBatch(args.sessionId, { intent: args.intent, reviewIds: args.reviewIds });
    const session = app.store.getSession(args.sessionId);
    return textResult({ batch: app.decorateBatch(batch, session), prompt: feedbackPrompt(session, batch) });
  });

  registerAppOnly('app_request_discovery', 'Request inspiration discovery from the MCP App.', z.object({
    sessionId,
    reason: z.enum(['initial', 'refill', 'more']).optional(),
    remainingCount: z.number().int().min(0).optional(),
    requestedCount: z.number().int().min(1).optional(),
    skippedReferenceIds: z.array(z.string()).optional(),
  }), async args => {
    const discovery = app.store.requestDiscovery(args.sessionId, {
      reason: args.reason,
      remainingCount: args.remainingCount,
      requestedCount: args.requestedCount,
      catalogue: app.sourceCatalogue,
      skippedReferenceIds: args.skippedReferenceIds,
    });
    const session = app.store.getSession(args.sessionId);
    const pending = discovery.requests.find(request => request.state === 'pending');
    return textResult({ discovery: app.syncDiscovery(args.sessionId, session), prompt: pending ? discoveryPrompt(session, pending) : null });
  });

  registerAppOnly('app_import_media', 'Import a local image file from the MCP App.', z.object({
    sessionId,
    base64: z.string().min(1),
    filename: z.string().optional(),
  }), async args => {
    const bytes = Buffer.from(args.base64, 'base64');
    const session = app.store.getSession(args.sessionId);
    const media = await app.importBytes(bytes, { filename: args.filename || '' }, args.sessionId);
    const ref = app.store.addReference(args.sessionId, {
      mediaId: media.id,
      title: args.filename || '',
      credit: '',
      rights: 'user-supplied',
      type: 'image',
      platform: session.platform,
    });
    app.syncDiscovery(args.sessionId);
    return textResult({ references: [ref] });
  });

  registerAppOnly('app_get_prompt', 'Build the exact agent prompt for a submitted batch or pending discovery request.', z.object({
    sessionId,
    id: z.string().min(1),
    purpose: z.enum(['feedback', 'discovery']).default('feedback'),
  }), async args => {
    const session = app.store.getSession(args.sessionId);
    const item = args.purpose === 'discovery'
      ? (session.discovery?.requests ?? []).find(r => r.id === args.id)
      : session.batches.find(b => b.id === args.id);
    if (!item) throw new Error('Item not found.');
    const prompt = args.purpose === 'discovery' ? discoveryPrompt(session, item) : feedbackPrompt(session, item);
    return textResult({ prompt });
  }, true);

  registerAppOnly('app_mark_relayed', 'Record that a batch or discovery request was relayed to the owning chat via MCP App.', z.object({
    sessionId,
    id: z.string().min(1),
  }), async args => {
    app.store.getSession(args.sessionId);
    return textResult({ delivery: app.markRelayed(args.id, 'mcp-app') });
  });

  return server;
}
