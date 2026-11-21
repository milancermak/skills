import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';

export class StoreError extends Error {
  constructor(message, status = 400, code = 'INVALID_INPUT') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const now = () => new Date().toISOString();
const id = (kind) => `${kind}_${randomUUID()}`;
const clone = (value) => JSON.parse(JSON.stringify(value));
const skippedIds = (session) => [...new Set([...(session.skippedReferenceIds ?? []), ...(session.discovery?.requests ?? []).flatMap(request => request.skippedReferenceIds ?? [])])];
const fail = (message, status = 400, code = 'INVALID_INPUT') => { throw new StoreError(message, status, code); };
const text = (value, field, fallback = undefined) => {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'string') fail(`${field} must be text.`);
  return value;
};
const rating = (value) => {
  if (value === undefined || value === null) return null;
  if (!['love', 'dislike'].includes(value)) fail('Rating must be love, dislike, or null.');
  return value;
};
const opaqueId = (value, field = 'ID') => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) fail(`${field} is invalid.`);
  return value;
};
const json = (row) => row ? JSON.parse(row.data) : null;
const number = (value, field, min, max) => {
  if (!Number.isFinite(value) || value < min || value > max) fail(`${field} must be between ${min} and ${max}.`);
  return value;
};
const safeUrl = (value, field) => {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { fail(`${field} must be an absolute URL.`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) fail(`${field} must be an HTTP URL without credentials.`);
  return url.href;
};

function imageDimensions(bytes, mimeType) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mimeType === 'image/png' && buffer.length >= 24 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  if (mimeType === 'image/gif' && buffer.length >= 10 && /^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6))) return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  if (mimeType === 'image/jpeg' && buffer.length >= 4 && buffer.readUInt16BE(0) === 0xffd8) {
    let offset = 2;
    while (offset + 4 <= buffer.length) {
      if (buffer[offset++] !== 0xff) break;
      while (buffer[offset] === 0xff) offset++;
      const marker = buffer[offset++];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) continue;
      if (offset + 2 > buffer.length) break;
      const length = buffer.readUInt16BE(offset);
      if (length < 2 || offset + length > buffer.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && length >= 7) return { width: buffer.readUInt16BE(offset + 5), height: buffer.readUInt16BE(offset + 3) };
      offset += length;
    }
  }
  if (mimeType === 'image/webp' && buffer.length >= 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const type = buffer.toString('ascii', 12, 16);
    if (type === 'VP8X') return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
    if (type === 'VP8 ' && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    if (type === 'VP8L' && buffer[20] === 0x2f) return { width: 1 + (((buffer[22] & 0x3f) << 8) | buffer[21]), height: 1 + (((buffer[24] & 0x0f) << 10) | (buffer[23] << 2) | (buffer[22] >> 6)) };
  }
  fail('Media bytes do not contain a supported image matching the declared MIME type.', 400, 'INVALID_IMAGE');
}

export class Store {
  constructor(dataDir) {
    this.dataDir = resolve(dataDir);
    this.mediaDir = join(this.dataDir, 'media');
    mkdirSync(this.mediaDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(this.dataDir, 'like-that.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_media (session_id TEXT NOT NULL REFERENCES sessions(id), media_id TEXT NOT NULL REFERENCES media(id), PRIMARY KEY(session_id,media_id));
      CREATE TABLE IF NOT EXISTS references_ (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS references_session ON references_(session_id);
      CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), target_id TEXT NOT NULL, media_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(session_id,target_id,media_id));
      CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), sequence INTEGER NOT NULL, data TEXT NOT NULL, receipt TEXT, applied_revision TEXT, iteration INTEGER, UNIQUE(session_id,sequence));
      CREATE TABLE IF NOT EXISTS revisions (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), sequence INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(session_id,sequence));
    `);
    this.transaction(() => {
      if (!this.db.prepare('PRAGMA table_info(batches)').all().some(column => column.name === 'iteration')) this.db.exec('ALTER TABLE batches ADD COLUMN iteration INTEGER');
      for (const row of this.db.prepare('SELECT id,session_id,data,applied_revision FROM batches WHERE iteration IS NULL').all()) {
        const batch = json(row);
        const revisions = this.db.prepare('SELECT data FROM revisions WHERE session_id=? ORDER BY sequence').all(row.session_id).map(json);
        const applied = revisions.find(revision => revision.id === row.applied_revision);
        const iteration = batch.iteration ?? applied?.sequence ?? Math.max(0, ...revisions.filter(revision => revision.createdAt < batch.createdAt).map(revision => revision.sequence)) + 1;
        this.db.prepare('UPDATE batches SET iteration=? WHERE id=?').run(iteration, row.id);
      }
    });
  }

  close() { this.db.close(); }

  transaction(run) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  session(id_) {
    opaqueId(id_, 'Session ID');
    const session = json(this.db.prepare('SELECT data FROM sessions WHERE id=?').get(id_));
    return session ?? fail('Design session was not found.', 404, 'SESSION_NOT_FOUND');
  }

  createSession({ brief, platform, constraints = '', binding = null }) {
    if (!text(brief, 'Brief').trim()) fail('A brief is required.');
    if (!text(platform, 'Platform').trim()) fail('A platform is required.');
    const createdAt = now();
    const session = { id: id('session'), brief, platform, constraints: text(constraints, 'Constraints'), binding: clone(binding), scope: 'project-platform', createdAt, updatedAt: createdAt };
    this.db.prepare('INSERT INTO sessions VALUES (?,?)').run(session.id, JSON.stringify(session));
    return this.getSession(session.id);
  }

  listSessions() {
    return this.db.prepare('SELECT data FROM sessions ORDER BY rowid DESC').all().map(json);
  }

  updateSession(sessionId, patch) {
    const session = this.session(sessionId);
    for (const key of Object.keys(patch)) if (!['binding'].includes(key)) fail(`Session field ${key} cannot be updated.`);
    if (patch.binding !== undefined) session.binding = clone(patch.binding);
    session.updatedAt = now();
    this.db.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify(session), sessionId);
    return this.getSession(sessionId);
  }

  requestDiscovery(sessionId, { reason = 'initial', remainingCount, requestedCount = 7, catalogue, skippedReferenceIds } = {}) {
    return this.transaction(() => {
      const session = this.session(sessionId);
      if (!['initial', 'refill', 'more'].includes(reason)) fail('Discovery reason must be initial, refill, or more.');
      if (!Number.isInteger(requestedCount) || requestedCount < 1) fail('Discovery count must be a positive integer.');
      if (remainingCount !== undefined && (!Number.isInteger(remainingCount) || remainingCount < 0)) fail('Remaining count must be a nonnegative integer.');
      if (catalogue !== undefined && (!catalogue || typeof catalogue !== 'object' || Array.isArray(catalogue))) fail('Discovery catalogue must be an object.');
      const references = this.db.prepare('SELECT data FROM references_ WHERE session_id=? ORDER BY rowid').all(sessionId).map(json);
      let skipped = skippedIds(session);
      if (!skipped.length && skippedReferenceIds === undefined) skipped = undefined;
      if (skippedReferenceIds !== undefined) {
        if (!Array.isArray(skippedReferenceIds)) fail('Skipped reference IDs must be an array.');
        const ownedIds = new Set(references.map(reference => reference.id));
        const supplied = skippedReferenceIds.map(value => opaqueId(value, 'Skipped reference ID'));
        if (supplied.some(value => !ownedIds.has(value))) fail('Skipped references must belong to this design session.', 400, 'INVALID_DISCOVERY_REFERENCE');
        skipped = [...new Set([...(skipped ?? []), ...supplied])];
        if (skipped.some(value => !ownedIds.has(value))) fail('Skipped references must belong to this design session.', 400, 'INVALID_DISCOVERY_REFERENCE');
      }
      const existing = session.discovery?.requests ?? [];
      const pending = existing.some(request => request.state === 'pending');
      const discovery = this.syncDiscovery(sessionId);
      if (pending) {
        const request = discovery.requests.find(request => request.state === 'pending');
        if (request && skipped !== undefined) {
          const merged = [...new Set([...(request.skippedReferenceIds ?? []), ...skipped])];
          if (JSON.stringify(request.skippedReferenceIds) !== JSON.stringify(merged)) {
            request.skippedReferenceIds = merged;
            const updated = this.session(sessionId);
            updated.discovery = discovery;
            this.db.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify(updated), sessionId);
          }
        }
        return clone(discovery);
      }
      const request = {
        id: id('discovery'), sessionId, reason, state: 'pending', requestedCount, createdAt: now(),
        baselineReferenceIds: references.map(reference => reference.id), referenceIds: [],
        brief: session.brief, platform: session.platform, constraints: session.constraints,
        ...(catalogue === undefined ? {} : { catalogue: clone(catalogue) }),
        ...(skipped === undefined ? {} : { skippedReferenceIds: skipped }),
      };
      discovery.requests.push(request);
      const updated = this.session(sessionId);
      updated.discovery = discovery;
      this.db.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify(updated), sessionId);
      return clone(discovery);
    });
  }

  syncDiscovery(sessionId) {
    const session = this.session(sessionId);
    const discovery = clone(session.discovery ?? { requests: [] });
    const pending = discovery.requests.find(request => request.state === 'pending');
    if (!pending) return discovery;
    const references = this.db.prepare('SELECT data FROM references_ WHERE session_id=? ORDER BY rowid').all(sessionId).map(json);
    const baseline = new Set([...pending.baselineReferenceIds, ...skippedIds(session)]);
    const seen = new Set(references.filter(reference => baseline.has(reference.id)).map(reference => reference.sha256 ?? reference.mediaId));
    const referenceIds = [];
    for (const reference of references) {
      const identity = reference.sha256 ?? reference.mediaId;
      if (baseline.has(reference.id) || seen.has(identity)) continue;
      seen.add(identity);
      referenceIds.push(reference.id);
    }
    if (JSON.stringify(pending.referenceIds) === JSON.stringify(referenceIds) && referenceIds.length < pending.requestedCount) return discovery;
    pending.referenceIds = referenceIds;
    if (referenceIds.length >= pending.requestedCount) {
      pending.state = 'fulfilled';
      pending.fulfilledAt = now();
    }
    session.discovery = discovery;
    this.db.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify(session), sessionId);
    return clone(discovery);
  }

  getSession(sessionId) {
    const session = this.session(sessionId);
    const references = this.db.prepare('SELECT data FROM references_ WHERE session_id=? ORDER BY rowid').all(sessionId).map(json);
    const reviews = this.db.prepare('SELECT data FROM reviews WHERE session_id=? ORDER BY rowid').all(sessionId).map(json);
    const batches = this.listFeedback(sessionId);
    const revisions = this.db.prepare('SELECT data FROM revisions WHERE session_id=? ORDER BY sequence').all(sessionId).map(json);
    const skipped = new Set(skippedIds(session));
    const skippedHashes = new Set(references.filter(reference => skipped.has(reference.id)).map(reference => reference.sha256));
    const skippedReferenceIds = references.filter(reference => skipped.has(reference.id) || skippedHashes.has(reference.sha256)).map(reference => reference.id);
    const submittedVersions = new Map();
    for (const batch of batches) for (const review of batch.reviews) submittedVersions.set(review.id, review.version);
    return {
      ...session, skippedReferenceIds, references, reviews, batches, revisions,
      pendingCount: reviews.filter((review) => review.version !== submittedVersions.get(review.id)).length,
      reviewedCount: reviews.filter((review) => review.targetType === 'reference').length,
    };
  }

  addReference(sessionId, item) {
    const session = this.getSession(sessionId);
    const referenceId = item.id ? opaqueId(item.id, 'Reference ID') : id('reference');
    if (this.db.prepare('SELECT id FROM references_ WHERE id=?').get(referenceId)) fail('Reference ID already exists.', 409, 'REFERENCE_EXISTS');
    const media = this.getMedia(item.mediaId);
    if (session.references.some(reference => session.skippedReferenceIds.includes(reference.id) && reference.sha256 === media.sha256)) fail('This image was skipped in this design session. Choose a different example.', 409, 'REFERENCE_SKIPPED');
    if (item.dimensions && (item.dimensions.width !== media.width || item.dimensions.height !== media.height)) fail('Reference dimensions must match its archived image.');
    const reference = {
      id: referenceId, mediaId: media.id, originalMediaId: media.originalMediaId ?? null, sha256: media.sha256,
      sourcePage: safeUrl(item.sourcePage, 'Source page'), credit: text(item.credit, 'Credit', ''),
      directMediaUrl: safeUrl(item.directMediaUrl ?? media.sourceUrl, 'Direct media URL'),
      title: text(item.title, 'Title', ''), platform: text(item.platform, 'Platform', ''),
      type: text(item.type, 'Reference type', 'image'), rights: text(item.rights, 'Rights', 'unresolved'),
      storageStatus: text(item.storageStatus, 'Storage status', 'local-capture'),
      dimensions: { width: media.width, height: media.height },
      playableSource: safeUrl(item.playableSource, 'Playable source'),
      capturedAt: item.capturedAt ? text(item.capturedAt, 'Capture time') : null,
      createdAt: now(),
    };
    this.db.prepare('INSERT INTO references_ VALUES (?,?,?)').run(referenceId, sessionId, JSON.stringify(reference));
    this.grantMedia(sessionId, media.id);
    return reference;
  }

  skipReference(sessionId, referenceId) {
    return this.transaction(() => {
      opaqueId(referenceId, 'Reference ID');
      const session = this.getSession(sessionId);
      if (!session.references.some(reference => reference.id === referenceId)) fail('Reference was not found in this session.', 404, 'REFERENCE_NOT_FOUND');
      if (session.skippedReferenceIds.includes(referenceId)) return { skippedReferenceIds: session.skippedReferenceIds };
      const review = session.reviews.find(review => review.targetType === 'reference' && review.targetId === referenceId);
      if (review?.completed || review?.rating || session.batches.some(batch => batch.reviews.some(review => review.targetType === 'reference' && review.targetId === referenceId))) fail('This example already has saved feedback.', 409, 'REFERENCE_REVIEWED');
      if (review) this.db.prepare('DELETE FROM reviews WHERE session_id=? AND target_id=?').run(sessionId, referenceId);
      const saved = this.session(sessionId);
      saved.skippedReferenceIds = [...new Set([...skippedIds(saved), referenceId])];
      saved.updatedAt = now();
      this.db.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify(saved), sessionId);
      return { skippedReferenceIds: this.getSession(sessionId).skippedReferenceIds };
    });
  }

  saveReview(sessionId, input) {
    const session = this.getSession(sessionId);
    const targetId = opaqueId(input.targetId, 'Review target ID');
    const targetType = input.targetType ?? 'reference';
    if (!['reference', 'prototype'].includes(targetType)) fail('Review target type is invalid.');
    const target = targetType === 'reference' ? session.references.find((item) => item.id === targetId) : session.revisions.find((item) => item.id === targetId);
    if (!target) fail('Review target was not found in this session.', 404, 'TARGET_NOT_FOUND');
    if (targetType === 'reference' && session.skippedReferenceIds.includes(targetId)) fail('This example was skipped in this design session.', 409, 'REFERENCE_SKIPPED');
    const mediaId = targetType === 'reference' ? target.mediaId : input.mediaId;
    if (targetType === 'prototype' && !target.screenshots.some((item) => item.mediaId === mediaId)) fail('Prototype review must identify a screenshot from this revision.');
    const previous = session.reviews.find((item) => item.targetId === targetId && item.mediaId === mediaId);
    if (input.baseVersion !== undefined && input.baseVersion !== (previous?.version ?? 0)) fail('This review changed in another window. Reload it before saving.', 409, 'REVIEW_CONFLICT');
    if (input.completed !== undefined && typeof input.completed !== 'boolean') fail('Review completion must be a boolean.');
    if (input.regions !== undefined && !Array.isArray(input.regions)) fail('Regions must be an array.');
    const regions = (input.regions ?? []).map((region) => {
      if (!region.rect || typeof region.rect !== 'object') fail('Region rectangle is required.');
      const rect = {
        x: number(region.rect.x, 'Region x', 0, 1), y: number(region.rect.y, 'Region y', 0, 1),
        width: number(region.rect.width, 'Region width', Number.EPSILON, 1),
        height: number(region.rect.height, 'Region height', Number.EPSILON, 1),
      };
      if (rect.x + rect.width > 1 + 1e-10 || rect.y + rect.height > 1 + 1e-10) fail('Region must stay within its image.');
      const regionRating = rating(region.rating);
      const regionText = text(region.text, 'Region text', '');
      if (!regionRating && !regionText.trim()) fail('A region needs text or a rating.');
      const regionMediaId = region.mediaId ?? mediaId;
      if (regionMediaId !== mediaId) fail('Region must refer to the reviewed screenshot.');
      return { id: region.id ? opaqueId(region.id, 'Region ID') : id('region'), mediaId, rect, rating: regionRating, text: regionText };
    });
    if (new Set(regions.map((region) => region.id)).size !== regions.length) fail('Region IDs must be unique within a review.');
    const reviewRating = rating(input.rating);
    const notes = text(input.notes, 'Notes', '');
    const completed = input.completed ?? previous?.completed ?? false;
    if (!reviewRating && !notes.trim() && !regions.length) fail('An empty review cannot be saved. Use explicit discard to remove a review.', 400, 'EMPTY_REVIEW');
    const unchanged = previous && previous.rating === reviewRating && previous.notes === notes && previous.mediaId === mediaId && previous.completed === completed && JSON.stringify(previous.regions) === JSON.stringify(regions);
    if (unchanged) return previous;
    const review = {
      id: previous?.id ?? id('review'), targetId, targetType, mediaId,
      revisionId: targetType === 'prototype' ? targetId : null,
      rating: reviewRating, notes, regions, completed,
      version: (previous?.version ?? 0) + 1,
      createdAt: previous?.createdAt ?? now(), updatedAt: now(),
    };
    this.db.prepare('INSERT INTO reviews VALUES (?,?,?,?,?) ON CONFLICT(session_id,target_id,media_id) DO UPDATE SET data=excluded.data').run(review.id, sessionId, targetId, mediaId, JSON.stringify(review));
    return review;
  }

  deleteReview(sessionId, targetId, { explicit = false, mediaId } = {}) {
    this.session(sessionId);
    opaqueId(targetId, 'Review target ID');
    if (explicit !== true) fail('Discarding a saved review requires an explicit action.', 409, 'EXPLICIT_DISCARD_REQUIRED');
    const matching = this.db.prepare('SELECT id FROM reviews WHERE session_id=? AND target_id=?').all(sessionId, targetId);
    if (!mediaId && matching.length > 1) fail('Identify the screenshot review to discard.');
    const result = mediaId ? this.db.prepare('DELETE FROM reviews WHERE session_id=? AND target_id=? AND media_id=?').run(sessionId, targetId, opaqueId(mediaId, 'Media ID')) : this.db.prepare('DELETE FROM reviews WHERE session_id=? AND target_id=?').run(sessionId, targetId);
    return { discarded: result.changes > 0 };
  }

  submitBatch(sessionId, { intent = 'refine', reviewIds } = {}) {
    if (!['start', 'refine'].includes(intent)) fail('Batch intent must be start or refine.');
    return this.transaction(() => {
      const session = this.getSession(sessionId);
      if (intent === 'start' && session.batches.some((batch) => batch.intent === 'start')) fail('This session has already started prototyping.', 409, 'ALREADY_STARTED');
      const submittedVersions = new Map();
      for (const batch of session.batches) for (const review of batch.reviews) submittedVersions.set(review.id, review.version);
      let selected;
      if (reviewIds !== undefined) {
        if (!Array.isArray(reviewIds)) fail('Review IDs must be an array.');
        selected = new Set(reviewIds.map(value => opaqueId(value, 'Review ID')));
        if (selected.size !== reviewIds.length || reviewIds.some(value => !session.reviews.some(review => review.id === value))) fail('Selected reviews must be unique and belong to this session.');
      }
      const reviews = session.reviews.filter((review) => submittedVersions.get(review.id) !== review.version && (!selected || selected.has(review.id)));
      if (!reviews.length) fail('There is no new feedback to send.', 409, 'NO_PENDING_FEEDBACK');
      const evidence = reviews.map((review) => {
        const target = review.targetType === 'reference' ? session.references.find((item) => item.id === review.targetId) : session.revisions.find((item) => item.id === review.targetId);
        return { ...review, target: clone(target), media: this.publicMedia(this.getMedia(review.mediaId)) };
      });
      const batch = {
        id: id('batch'), sessionId, sequence: session.batches.length + 1, iteration: Math.max(0, ...session.revisions.map(revision => revision.sequence)) + 1,
        intent, createdAt: now(), brief: session.brief, platform: session.platform,
        constraints: session.constraints, scope: session.scope, reviews: evidence,
      };
      this.db.prepare('INSERT INTO batches (id,session_id,sequence,data,iteration) VALUES (?,?,?,?,?)').run(batch.id, sessionId, batch.sequence, JSON.stringify(batch), batch.iteration);
      return { ...batch, receipt: null, state: 'submitted', appliedRevisionId: null, iterationRevisionId: null, iterationStatus: 'pending' };
    });
  }

  listFeedback(sessionId, afterSequence = 0) {
    this.session(sessionId);
    if (!Number.isInteger(afterSequence) || afterSequence < 0) fail('Feedback cursor must be a nonnegative integer.');
    const revisions = this.db.prepare('SELECT data FROM revisions WHERE session_id=? ORDER BY sequence').all(sessionId).map(json);
    return this.db.prepare('SELECT data,receipt,applied_revision,iteration FROM batches WHERE session_id=? AND sequence>? ORDER BY sequence').all(sessionId, afterSequence).map((row) => {
      const receipt = row.receipt ? JSON.parse(row.receipt) : null;
      const revision = revisions.find(revision => revision.sequence === row.iteration);
      return { ...json(row), iteration: row.iteration, iterationRevisionId: revision?.id ?? null, iterationStatus: revision ? 'ready' : 'pending', receipt, state: row.applied_revision ? 'applied' : receipt?.state ?? 'submitted', appliedRevisionId: row.applied_revision ?? null };
    });
  }

  ackBatch(sessionId, batchId, { state, message = '' }) {
    this.session(sessionId);
    if (!['received', 'needs-input'].includes(state)) fail('Acknowledgement must be received or needs-input. Only a published revision establishes application.');
    const batch = this.listFeedback(sessionId).find((item) => item.id === batchId);
    if (!batch) fail('Submitted batch was not found.', 404, 'BATCH_NOT_FOUND');
    if (batch.appliedRevisionId) return batch;
    const receipt = { state, message: text(message, 'Acknowledgement message'), at: now() };
    if (batch.receipt?.state === state && batch.receipt.message === message) return batch;
    this.db.prepare('UPDATE batches SET receipt=? WHERE id=? AND session_id=?').run(JSON.stringify(receipt), batchId, sessionId);
    return { ...batch, receipt, state };
  }

  publishRevision(sessionId, input) {
    return this.transaction(() => {
      const session = this.getSession(sessionId);
      const revisionId = input.id ? opaqueId(input.id, 'Revision ID') : id('revision');
      if (this.db.prepare('SELECT id FROM revisions WHERE id=?').get(revisionId)) fail('Revision ID already exists.', 409, 'REVISION_EXISTS');
      if (!text(input.artifactId, 'Artifact identity').trim()) fail('An artifact identity is required.');
      if (!text(input.sourceRevision, 'Source revision').trim()) fail('A source revision or dirty artifact identity is required.');
      if (!Array.isArray(input.screenshots) || !input.screenshots.length) fail('A prototype revision requires at least one frozen screenshot.');
      const screenshots = input.screenshots.map((screenshot) => {
        const media = this.getMedia(screenshot.mediaId);
        return {
          mediaId: media.id, sha256: media.sha256,
          route: text(screenshot.route, 'Screenshot route', '/'),
          viewport: screenshot.viewport ? {
            width: number(screenshot.viewport.width, 'Viewport width', 1, 100000),
            height: number(screenshot.viewport.height, 'Viewport height', 1, 100000),
          } : null,
          capturedAt: screenshot.capturedAt ? text(screenshot.capturedAt, 'Screenshot capture time') : now(),
        };
      });
      const appliedBatchIds = input.appliedBatchIds ?? [];
      if (!Array.isArray(appliedBatchIds) || new Set(appliedBatchIds).size !== appliedBatchIds.length) fail('Applied batch IDs must be a unique array.');
      for (const batchId of appliedBatchIds) {
        const batch = session.batches.find((item) => item.id === batchId);
        if (!batch) fail('Applied batch was not found in this session.', 404, 'BATCH_NOT_FOUND');
        if (batch.appliedRevisionId) fail(`Batch ${batchId} is already applied to a revision.`, 409, 'BATCH_ALREADY_APPLIED');
      }
      const revision = {
        id: revisionId, sequence: session.revisions.length + 1, artifactId: input.artifactId,
        previewUrl: safeUrl(input.previewUrl, 'Preview URL'), sourceRevision: input.sourceRevision,
        screenshots, appliedBatchIds, createdAt: now(),
        direction: input.direction === undefined ? null : clone(input.direction),
      };
      this.db.prepare('INSERT INTO revisions VALUES (?,?,?,?)').run(revision.id, sessionId, revision.sequence, JSON.stringify(revision));
      for (const screenshot of screenshots) this.grantMedia(sessionId, screenshot.mediaId);
      for (const batchId of appliedBatchIds) this.db.prepare('UPDATE batches SET applied_revision=? WHERE id=? AND session_id=?').run(revision.id, batchId, sessionId);
      return revision;
    });
  }

  putMedia(bytes, metadata = {}) {
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength) fail('Media bytes are required.');
    const mimeType = text(metadata.mimeType, 'Media MIME type');
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType)) fail('Media must be PNG, JPEG, WebP, or GIF.');
    const dimensions = imageDimensions(bytes, mimeType);
    const originalMedia = metadata.originalMediaId ? this.getMedia(metadata.originalMediaId) : null;
    const mediaId = id('media');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const media = {
      id: mediaId, sha256, mimeType, byteLength: bytes.byteLength,
      filename: typeof metadata.filename === 'string' ? metadata.filename.split(/[\\/]/).pop() : '',
      createdAt: now(), width: number(dimensions.width, 'Image width', 1, 100000), height: number(dimensions.height, 'Image height', 1, 100000),
    };
    if (originalMedia) media.originalMediaId = originalMedia.id;
    if (metadata.sourceUrl) media.sourceUrl = safeUrl(metadata.sourceUrl, 'Media source URL');
    if (metadata.orientation !== undefined) media.orientation = number(metadata.orientation, 'Image orientation', 1, 8);
    if (metadata.pages !== undefined) media.pages = number(metadata.pages, 'Image frames', 1, 100000);
    if (metadata.width !== undefined && metadata.width !== media.width || metadata.height !== undefined && metadata.height !== media.height) fail('Declared image dimensions differ from the archived image.');
    writeFileSync(join(this.mediaDir, mediaId), bytes, { flag: 'wx', mode: 0o600 });
    this.db.prepare('INSERT INTO media VALUES (?,?)').run(mediaId, JSON.stringify(media));
    return media;
  }

  getMedia(mediaId) {
    opaqueId(mediaId, 'Media ID');
    const media = json(this.db.prepare('SELECT data FROM media WHERE id=?').get(mediaId));
    if (!media) fail('Media was not found.', 404, 'MEDIA_NOT_FOUND');
    const path = join(this.mediaDir, media.id);
    if (!existsSync(path)) fail('The archived image is missing from local storage.', 409, 'MEDIA_BYTES_MISSING');
    return { ...media, path };
  }

  grantMedia(sessionId, mediaId) {
    this.session(sessionId);
    const media = this.getMedia(mediaId);
    this.db.prepare('INSERT OR IGNORE INTO session_media VALUES (?,?)').run(sessionId, mediaId);
    if (media.originalMediaId) this.grantMedia(sessionId, media.originalMediaId);
    return { sessionId, mediaId };
  }

  ownsMedia(sessionId, mediaId) {
    this.session(sessionId);
    opaqueId(mediaId, 'Media ID');
    return Boolean(this.db.prepare('SELECT 1 FROM session_media WHERE session_id=? AND media_id=?').get(sessionId, mediaId));
  }

  publicMedia(media) {
    const { path, ...publicMetadata } = media;
    return publicMetadata;
  }

}
