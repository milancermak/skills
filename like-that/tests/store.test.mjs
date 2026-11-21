import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import sharp from 'sharp';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT1sAAAAASUVORK5CYII=', 'base64');

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'like-that-store-'));
  const store = new Store(dir);
  const session = store.createSession({ brief: 'Build a reading library', platform: 'web' });
  const media = store.putMedia(png, { mimeType: 'image/png', filename: '../private/path/example.png' });
  const reference = store.addReference(session.id, { mediaId: media.id, sourcePage: 'https://example.com/library', credit: 'Example', rights: 'local review' });
  t.after(() => { try { store.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, session, media, reference };
}

test('exact notes, optional rating and conflicting regional judgments persist after reopen', (t) => {
  const { store, session, reference, dir } = setup(t);
  const review = store.saveReview(session.id, {
    targetId: reference.id, rating: 'dislike', notes: '  Keep this exact wording.\nAnd this line.  ',
    regions: [{ id: 'region_heading', rect: { x: 0.1, y: 0.2, width: 0.6, height: 0.3 }, rating: 'love', text: '  Heading \n rhythm  ' }],
  });
  assert.equal(review.version, 1);
  store.close();
  const reopened = new Store(dir);
  t.after(() => reopened.close());
  const saved = reopened.getSession(session.id);
  assert.deepEqual(saved.reviews[0], review);
  assert.equal(saved.reviewedCount, 1);
  assert.equal(saved.pendingCount, 1);
  assert.equal(saved.references[0].dimensions.width, 1);
});

test('notes-only and region-only reviews count, all-empty reviews and invalid rectangles fail', (t) => {
  const { store, session, reference } = setup(t);
  const notesOnly = store.saveReview(session.id, { targetId: reference.id, notes: 'More breathing room' });
  assert.equal(notesOnly.rating, null);
  const regionOnly = store.saveReview(session.id, { targetId: reference.id, regions: [{ rect: { x: 0, y: 0, width: 1, height: 1 }, rating: 'love' }] });
  assert.equal(regionOnly.version, 2);
  assert.equal(regionOnly.notes, '');
  assert.throws(() => store.saveReview(session.id, { targetId: reference.id }), { code: 'EMPTY_REVIEW' });
  assert.throws(() => store.saveReview(session.id, { targetId: reference.id, regions: [{ rect: { x: 0.7, y: 0, width: 0.4, height: 1 }, text: 'Outside' }] }), /within its image/);
  assert.throws(() => store.saveReview(session.id, { targetId: reference.id, regions: [{ rect: { x: 0, y: 0, width: 0, height: 1 }, text: 'Empty' }] }), /Region width/);
  assert.throws(() => store.saveReview(session.id, { targetId: reference.id, notes: 'changed', baseVersion: 1 }), { code: 'REVIEW_CONFLICT' });
});

test('Explicit draft discard creates no skip exclusion, saved reviews require explicit discard', (t) => {
  const { store, session, reference } = setup(t);
  store.saveReview(session.id, { targetId: reference.id, rating: 'love' });
  assert.throws(() => store.deleteReview(session.id, reference.id), { code: 'EXPLICIT_DISCARD_REQUIRED' });
  assert.equal(store.getSession(session.id).reviews.length, 1);
  assert.deepEqual(store.deleteReview(session.id, reference.id, { explicit: true }), { discarded: true });
  const saved = store.getSession(session.id);
  assert.equal(saved.reviews.length, 0);
  assert.equal(saved.pendingCount, 0);
  assert.equal(saved.reviewedCount, 0);
  assert.deepEqual(saved.batches, []);
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
  assert.equal(tables.some((name) => /skip/i.test(name)), false);
  assert.throws(() => store.submitBatch(session.id, { intent: 'start' }), { code: 'NO_PENDING_FEEDBACK' });
});

test('submitted snapshots remain immutable, later edits become the next batch, receipt is separate from application', (t) => {
  const { store, session, reference, media } = setup(t);
  const review1 = store.saveReview(session.id, { targetId: reference.id, rating: 'love', notes: 'Initial direction' });
  const batch1 = store.submitBatch(session.id, { intent: 'start' });
  assert.equal(store.getSession(session.id).pendingCount, 0);
  assert.throws(() => store.submitBatch(session.id, { intent: 'refine' }), { code: 'NO_PENDING_FEEDBACK' });
  store.saveReview(session.id, { targetId: reference.id, rating: 'dislike', notes: 'Actually less dense', baseVersion: review1.version });
  batch1.reviews[0].notes = 'Client mutated this';
  assert.equal(store.listFeedback(session.id)[0].reviews[0].notes, 'Initial direction');
  assert.equal(store.getSession(session.id).pendingCount, 1);
  const acknowledged = store.ackBatch(session.id, batch1.id, { state: 'received' });
  assert.equal(acknowledged.state, 'received');
  assert.equal(acknowledged.appliedRevisionId, null);
  assert.deepEqual(store.ackBatch(session.id, batch1.id, { state: 'received' }), acknowledged);
  assert.throws(() => store.ackBatch(session.id, batch1.id, { state: 'applied' }), /Only a published revision/);
  const revision = store.publishRevision(session.id, {
    artifactId: 'library-draft', sourceRevision: 'dirty:library-v1', previewUrl: 'http://127.0.0.1:7777/',
    screenshots: [{ mediaId: media.id, viewport: { width: 1280, height: 800 } }], appliedBatchIds: [batch1.id],
  });
  assert.equal(store.listFeedback(session.id)[0].state, 'applied');
  assert.equal(store.listFeedback(session.id)[0].appliedRevisionId, revision.id);
  assert.equal(store.getSession(session.id).pendingCount, 1);
  assert.throws(() => store.publishRevision(session.id, {
    artifactId: 'duplicate', sourceRevision: 'dirty:v2', screenshots: [{ mediaId: media.id }], appliedBatchIds: [batch1.id],
  }), { code: 'BATCH_ALREADY_APPLIED' });
  const batch2 = store.submitBatch(session.id, { intent: 'refine' });
  assert.equal(batch2.sequence, 2);
  assert.equal(batch2.reviews[0].notes, 'Actually less dense');
  assert.equal(batch2.reviews[0].version, 2);
  assert.deepEqual(store.listFeedback(session.id, 1).map((batch) => batch.id), [batch2.id]);
  assert.throws(() => store.submitBatch(session.id, { intent: 'start' }), { code: 'ALREADY_STARTED' });
});

test('submitted feedback tracks its target iteration without relying on agent application IDs', t => {
  const { store, session, reference, media, dir } = setup(t);
  store.publishRevision(session.id, { artifactId: 'baseline', sourceRevision: 'dirty:baseline', screenshots: [{ mediaId: media.id }] });
  const review = store.saveReview(session.id, { targetId: reference.id, notes: 'Frozen direction', completed: true });
  const batch = store.submitBatch(session.id, { intent: 'start' });
  assert.equal(batch.sequence, 1);
  assert.equal(batch.iteration, 2);
  assert.equal(batch.iterationStatus, 'pending');
  const received = store.ackBatch(session.id, batch.id, { state: 'received' });
  assert.equal(received.iterationRevisionId, null);
  store.saveReview(session.id, { targetId: reference.id, notes: 'Later draft', completed: false, baseVersion: review.version });
  const revision = store.publishRevision(session.id, { artifactId: 'iteration-2', sourceRevision: 'dirty:2', screenshots: [{ mediaId: media.id }], appliedBatchIds: [] });
  assert.equal(revision.sequence, 2);
  assert.deepEqual(revision.appliedBatchIds, []);
  const ready = store.listFeedback(session.id)[0];
  assert.equal(ready.iteration, 2);
  assert.equal(ready.iterationRevisionId, revision.id);
  assert.equal(ready.iterationStatus, 'ready');
  assert.equal(ready.appliedRevisionId, null);
  assert.equal(ready.state, 'received');
  assert.equal(ready.reviews[0].notes, 'Frozen direction');
  assert.equal(store.getSession(session.id).pendingCount, 1);
  store.close();
  const reopened = new Store(dir);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.listFeedback(session.id)[0], ready);
  reopened.publishRevision(session.id, { artifactId: 'iteration-3', sourceRevision: 'dirty:3', screenshots: [{ mediaId: media.id }], appliedBatchIds: [] });
  assert.equal(reopened.listFeedback(session.id)[0].iterationRevisionId, revision.id);
  const next = reopened.submitBatch(session.id, { intent: 'refine' });
  assert.equal(next.iteration, 4);
  assert.equal(next.iterationRevisionId, null);
});

test('rounds submitted before the next prototype share its iteration while later rounds wait', t => {
  const { store, session, reference, media } = setup(t);
  const first = store.saveReview(session.id, { targetId: reference.id, notes: 'First submitted round', completed: true });
  const a = store.submitBatch(session.id, { intent: 'start' });
  store.saveReview(session.id, { targetId: reference.id, notes: 'Second submitted round', completed: true, baseVersion: first.version });
  const b = store.submitBatch(session.id);
  assert.equal(a.iteration, 1);
  assert.equal(b.iteration, 1);
  const revision = store.publishRevision(session.id, { artifactId: 'iteration-1', sourceRevision: 'dirty:1', screenshots: [{ mediaId: media.id }], appliedBatchIds: [] });
  assert.deepEqual(store.listFeedback(session.id).map(batch => batch.iterationRevisionId), [revision.id, revision.id]);
  store.saveReview(session.id, { targetId: reference.id, notes: 'Next iteration', completed: true, baseVersion: 2 });
  const next = store.submitBatch(session.id);
  assert.equal(next.iteration, 2);
  assert.equal(next.iterationStatus, 'pending');
});

test('legacy iteration migration repairs an unlinked round without changing frozen evidence or application records', t => {
  const { store, session, reference, media, dir } = setup(t);
  const baseline = store.publishRevision(session.id, { artifactId: 'baseline', sourceRevision: 'dirty:baseline', screenshots: [{ mediaId: media.id }] });
  const review = store.saveReview(session.id, { targetId: reference.id, notes: 'Older round', completed: true });
  const older = store.submitBatch(session.id, { intent: 'start' });
  store.saveReview(session.id, { targetId: reference.id, notes: 'Newer round', completed: true, baseVersion: review.version });
  const newer = store.submitBatch(session.id);
  const revision = store.publishRevision(session.id, { artifactId: 'next', sourceRevision: 'dirty:next', screenshots: [{ mediaId: media.id }], appliedBatchIds: [newer.id] });
  for (const [table, id, createdAt] of [
    ['revisions', baseline.id, '2026-01-01T00:00:00.000Z'],
    ['batches', older.id, '2026-01-02T00:00:00.000Z'],
    ['batches', newer.id, '2026-01-03T00:00:00.000Z'],
    ['revisions', revision.id, '2026-01-04T00:00:00.000Z'],
  ]) {
    const data = JSON.parse(store.db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id).data);
    data.createdAt = createdAt;
    delete data.iteration;
    store.db.prepare(`UPDATE ${table} SET data=? WHERE id=?`).run(JSON.stringify(data), id);
  }
  store.db.exec('ALTER TABLE batches DROP COLUMN iteration');
  const frozen = store.db.prepare('SELECT id,data,receipt,applied_revision FROM batches ORDER BY sequence').all();
  const revisions = store.db.prepare('SELECT data FROM revisions ORDER BY sequence').all();
  store.close();
  const reopened = new Store(dir);
  t.after(() => reopened.close());
  const saved = reopened.listFeedback(session.id);
  assert.deepEqual(saved.map(batch => [batch.iteration, batch.iterationRevisionId, batch.iterationStatus]), [[2, revision.id, 'ready'], [2, revision.id, 'ready']]);
  assert.equal(saved[0].appliedRevisionId, null);
  assert.equal(saved[1].appliedRevisionId, revision.id);
  assert.deepEqual(reopened.db.prepare('SELECT id,data,receipt,applied_revision FROM batches ORDER BY sequence').all(), frozen);
  assert.deepEqual(reopened.db.prepare('SELECT data FROM revisions ORDER BY sequence').all(), revisions);
  assert.deepEqual(reopened.db.prepare('SELECT iteration FROM batches ORDER BY sequence').all().map(row => row.iteration), [2, 2]);
});

test('prototype feedback stays anchored to its exact revision and screenshot; multiple screenshots coexist', (t) => {
  const { store, session, media } = setup(t);
  const secondMedia = store.putMedia(png, { mimeType: 'image/png' });
  const first = store.publishRevision(session.id, {
    artifactId: 'first', sourceRevision: 'dirty:first',
    screenshots: [{ mediaId: media.id, route: '/library' }, { mediaId: secondMedia.id, route: '/settings' }],
  });
  const review1 = store.saveReview(session.id, { targetType: 'prototype', targetId: first.id, mediaId: media.id, notes: 'Library needs larger covers' });
  const review2 = store.saveReview(session.id, { targetType: 'prototype', targetId: first.id, mediaId: secondMedia.id, notes: 'Settings are good' });
  assert.notEqual(review1.id, review2.id);
  const batch = store.submitBatch(session.id, { intent: 'refine' });
  const second = store.publishRevision(session.id, { artifactId: 'second', sourceRevision: 'dirty:second', screenshots: [{ mediaId: secondMedia.id }], appliedBatchIds: [batch.id] });
  const saved = store.getSession(session.id);
  assert.equal(saved.revisions.length, 2);
  assert.equal(saved.reviews[0].revisionId, first.id);
  assert.equal(saved.batches[0].reviews[0].target.id, first.id);
  assert.equal(saved.batches[0].reviews[0].target.screenshots[0].mediaId, media.id);
  assert.equal(saved.batches[0].appliedRevisionId, second.id);
  assert.throws(() => store.deleteReview(session.id, first.id, { explicit: true }), /Identify the screenshot/);
  store.deleteReview(session.id, first.id, { explicit: true, mediaId: secondMedia.id });
  assert.equal(store.getSession(session.id).reviews.length, 1);
  assert.equal(store.listFeedback(session.id)[0].reviews.length, 2);
});

test('one saved review starts new sessions and sessions with a legacy threshold', (t) => {
  const { store, session, reference, dir } = setup(t);
  assert.equal(session.startThreshold, undefined);
  assert.throws(() => store.submitBatch(session.id, { intent: 'start' }), { code: 'NO_PENDING_FEEDBACK' });
  store.db.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify({ ...store.session(session.id), startThreshold: 3 }), session.id);
  store.close();
  const reopened = new Store(dir);
  t.after(() => reopened.close());
  reopened.saveReview(session.id, { targetId: reference.id, notes: 'Start with this direction' });
  const batch = reopened.submitBatch(session.id, { intent: 'start' });
  assert.equal(batch.reviews.length, 1);
});

test('session media ownership isolates uploads and retains exact archived evidence', (t) => {
  const { store, session, reference, media } = setup(t);
  const other = store.createSession({ brief: 'Other project', platform: 'ios' });
  assert.equal(store.ownsMedia(session.id, media.id), true);
  assert.equal(store.ownsMedia(other.id, media.id), false);
  const upload = store.putMedia(png, { mimeType: 'image/png' });
  assert.equal(store.ownsMedia(session.id, upload.id), false);
  store.grantMedia(session.id, upload.id);
  assert.equal(store.ownsMedia(session.id, upload.id), true);
  store.saveReview(session.id, { targetId: reference.id, notes: 'Exact evidence' });
  store.submitBatch(session.id, { intent: 'start' });
  const saved = store.getSession(session.id);
  assert.equal(store.getMedia(media.id).filename, 'example.png');
  assert.equal(JSON.stringify(saved).includes(store.mediaDir), false);
  assert.equal(saved.batches[0].reviews[0].media.sha256, media.sha256);
  assert.deepEqual(readFileSync(store.getMedia(media.id).path), png);
  assert.throws(() => store.getMedia('../private'), /invalid/);
  assert.throws(() => store.putMedia(Buffer.from('<svg/>'), { mimeType: 'image/png' }), { code: 'INVALID_IMAGE' });
  assert.throws(() => store.putMedia(png, { mimeType: 'image/png', width: 99 }), /dimensions differ/);
});

test('canonical review images retain their exact original media', (t) => {
  const { store, session, media } = setup(t);
  const canonical = store.putMedia(png, { mimeType: 'image/png', originalMediaId: media.id });
  const reference = store.addReference(session.id, { mediaId: canonical.id });
  assert.equal(reference.originalMediaId, media.id);
  assert.equal(store.getMedia(canonical.id).originalMediaId, media.id);
  assert.equal(store.ownsMedia(session.id, canonical.id), true);
  assert.equal(store.ownsMedia(session.id, media.id), true);
  assert.deepEqual(readFileSync(store.getMedia(media.id).path), png);
  assert.deepEqual(readFileSync(store.getMedia(canonical.id).path), png);
  assert.throws(() => store.putMedia(png, { mimeType: 'image/png', originalMediaId: 'media_missing' }), { code: 'MEDIA_NOT_FOUND' });
});


test('notes-only and annotation-only completion persist without submitting a batch', (t) => {
  const { store, session, reference, media, dir } = setup(t);
  const second = store.addReference(session.id, { mediaId: media.id });
  const notes = '  Keep the reading rhythm.\nMore room for titles.  ';
  store.saveReview(session.id, { targetId: reference.id, notes, completed: true });
  const region = { id: 'region_finished', rect: { x: .1, y: .2, width: .5, height: .4 }, text: 'Keep this section' };
  store.saveReview(session.id, { targetId: second.id, regions: [region], completed: true });
  store.close();
  const reopened = new Store(dir);
  t.after(() => reopened.close());
  const restored = reopened.getSession(session.id);
  assert.equal(restored.reviews.length, 2);
  assert.ok(restored.reviews.every(review => review.completed === true && review.rating === null));
  assert.equal(restored.reviews.find(review => review.targetId === reference.id).notes, notes);
  assert.deepEqual(restored.reviews.find(review => review.targetId === second.id).regions[0].rect, region.rect);
  assert.deepEqual(restored.batches, []);
});

test('completion survives omitted-field edits and leaves earlier submitted snapshots immutable', (t) => {
  const { store, session, reference } = setup(t);
  const draft = store.saveReview(session.id, { targetId: reference.id, notes: 'Initial notes' });
  assert.equal(draft.completed, false);
  const batch = store.submitBatch(session.id, { intent: 'start' });
  const completed = store.saveReview(session.id, { targetId: reference.id, notes: 'Initial notes', completed: true, baseVersion: draft.version });
  assert.equal(completed.completed, true);
  assert.equal(completed.version, draft.version + 1);
  const edited = store.saveReview(session.id, { targetId: reference.id, notes: 'Later exact wording', baseVersion: completed.version });
  assert.equal(edited.completed, true);
  const stored = store.getSession(session.id);
  assert.equal(stored.pendingCount, 1);
  assert.equal(stored.batches[0].id, batch.id);
  assert.equal(stored.batches[0].reviews[0].completed, false);
  assert.equal(stored.batches[0].reviews[0].notes, 'Initial notes');
  assert.equal(stored.batches[0].state, 'submitted');
  assert.equal(stored.batches[0].receipt, null);
});

test('completion requires feedback and a boolean while legacy omitted fields remain valid', (t) => {
  const { store, session, reference } = setup(t);
  assert.throws(() => store.saveReview(session.id, { targetId: reference.id, completed: true }), { code: 'EMPTY_REVIEW' });
  assert.throws(() => store.saveReview(session.id, { targetId: reference.id, notes: 'Keep this', completed: 'true' }), /completion must be a boolean/);
  assert.equal(store.getSession(session.id).reviews.length, 0);
  const rated = store.saveReview(session.id, { targetId: reference.id, rating: 'love', notes: 'Rated with an older client' });
  assert.equal(rated.completed, false);
  const legacy = { ...rated };
  delete legacy.completed;
  store.db.prepare('UPDATE reviews SET data=? WHERE id=?').run(JSON.stringify(legacy), rated.id);
  assert.equal(Object.hasOwn(store.getSession(session.id).reviews[0], 'completed'), false);
  const edited = store.saveReview(session.id, { targetId: reference.id, rating: 'love', notes: 'Edited by an older client', baseVersion: rated.version });
  assert.equal(edited.rating, 'love');
  assert.equal(edited.completed, false);
});


async function addDiscoveryImage(store, sessionId, red) {
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: { r: red, g: 50, b: 80 } } }).png().toBuffer();
  const media = store.putMedia(bytes, { mimeType: 'image/png' });
  return store.addReference(sessionId, { mediaId: media.id, sourcePage: `https://example.com/discovery/${red}` });
}

test('discovery requests persist in session metadata and repeated requests retain the same pending work', (t) => {
  const { store, session, reference, dir } = setup(t);
  const catalogue = { checkedDate: '2026-11-11', sourceCount: 1, sources: [{ name: 'Fixture source', url: 'https://example.com/' }] };
  const discovery = store.requestDiscovery(session.id, { reason: 'initial', remainingCount: 0, catalogue });
  const request = discovery.requests[0];
  assert.equal(request.sessionId, session.id);
  assert.equal(request.state, 'pending');
  assert.equal(request.requestedCount, 7);
  assert.deepEqual(request.baselineReferenceIds, [reference.id]);
  assert.deepEqual(request.referenceIds, []);
  assert.equal(request.brief, session.brief);
  assert.equal(request.platform, session.platform);
  assert.equal(request.constraints, session.constraints);
  catalogue.sources[0].name = 'Changed outside the store';
  request.brief = 'Changed returned value';
  const repeated = store.requestDiscovery(session.id, { reason: 'more', remainingCount: 1, requestedCount: 2 });
  assert.equal(repeated.requests.length, 1);
  assert.equal(repeated.requests[0].id, request.id);
  assert.equal(repeated.requests[0].requestedCount, 7);
  assert.equal(repeated.requests[0].catalogue.sources[0].name, 'Fixture source');
  assert.equal(repeated.requests[0].brief, session.brief);
  assert.equal(JSON.stringify(repeated).includes('remainingCount'), false);
  store.close();
  const reopened = new Store(dir);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.getSession(session.id).discovery, repeated);
  assert.deepEqual(reopened.syncDiscovery(session.id), repeated);
});

test('discovery counts only distinct new images and a fulfilled pending request is not replaced in the same call', async (t) => {
  const { store, session, media } = setup(t);
  const queued = store.requestDiscovery(session.id, { reason: 'refill', requestedCount: 2 });
  store.addReference(session.id, { mediaId: media.id });
  assert.deepEqual(store.syncDiscovery(session.id).requests[0].referenceIds, []);
  const first = await addDiscoveryImage(store, session.id, 30);
  store.addReference(session.id, { mediaId: first.mediaId });
  const partial = store.syncDiscovery(session.id).requests[0];
  assert.equal(partial.state, 'pending');
  assert.deepEqual(partial.referenceIds, [first.id]);
  const second = await addDiscoveryImage(store, session.id, 60);
  const finished = store.requestDiscovery(session.id, { reason: 'refill', remainingCount: 0 });
  assert.equal(finished.requests.length, 1);
  assert.equal(finished.requests[0].id, queued.requests[0].id);
  assert.equal(finished.requests[0].state, 'fulfilled');
  assert.deepEqual(finished.requests[0].referenceIds, [first.id, second.id]);
  assert.ok(finished.requests[0].fulfilledAt);
  await addDiscoveryImage(store, session.id, 90);
  assert.deepEqual(store.syncDiscovery(session.id), finished);
  const next = store.requestDiscovery(session.id, { reason: 'more', remainingCount: 0 });
  assert.equal(next.requests.length, 2);
  assert.notEqual(next.requests[1].id, queued.requests[0].id);
  assert.equal(next.requests[1].state, 'pending');
  assert.equal(next.requests[1].baselineReferenceIds.length, store.getSession(session.id).references.length);
  assert.deepEqual(next.requests[1].referenceIds, []);
});

test('seven discovered images fulfill the default target without changing saved feedback or submitted batches', async (t) => {
  const { store, session, reference } = setup(t);
  store.saveReview(session.id, { targetId: reference.id, notes: 'Exact submitted wording', completed: true });
  const batch = store.submitBatch(session.id, { intent: 'start' });
  store.ackBatch(session.id, batch.id, { state: 'received' });
  const before = store.getSession(session.id);
  store.requestDiscovery(session.id, { reason: 'refill', remainingCount: 0 });
  for (const red of [10, 20, 30, 40, 50, 60]) await addDiscoveryImage(store, session.id, red);
  const partial = store.syncDiscovery(session.id).requests[0];
  assert.equal(partial.state, 'pending');
  assert.equal(partial.referenceIds.length, 6);
  await addDiscoveryImage(store, session.id, 70);
  const completed = store.syncDiscovery(session.id).requests[0];
  assert.equal(completed.state, 'fulfilled');
  assert.equal(completed.referenceIds.length, 7);
  const after = store.getSession(session.id);
  assert.deepEqual(after.reviews, before.reviews);
  assert.deepEqual(after.batches, before.batches);
  assert.deepEqual(after.revisions, before.revisions);
  assert.equal(after.pendingCount, before.pendingCount);
  assert.equal(after.reviews[0].completed, true);
});

test('discovery requests and imported results remain isolated by session', async (t) => {
  const { store, session } = setup(t);
  const other = store.createSession({ brief: 'Another project', platform: 'ios' });
  const first = store.requestDiscovery(session.id, { reason: 'initial', requestedCount: 1 });
  const second = store.requestDiscovery(other.id, { reason: 'initial', requestedCount: 1 });
  assert.notEqual(first.requests[0].id, second.requests[0].id);
  const reference = await addDiscoveryImage(store, other.id, 130);
  assert.deepEqual(store.syncDiscovery(session.id).requests[0].referenceIds, []);
  assert.equal(store.getSession(session.id).discovery.requests[0].state, 'pending');
  const fulfilled = store.syncDiscovery(other.id).requests[0];
  assert.equal(fulfilled.state, 'fulfilled');
  assert.deepEqual(fulfilled.referenceIds, [reference.id]);
  assert.equal(fulfilled.brief, other.brief);
  assert.equal(fulfilled.platform, other.platform);
  assert.equal(store.getSession(session.id).discovery.requests.length, 1);
});


test('discovery retains deduplicated Skip relevance context without changing reviews or batches', async t => {
  const { store, session, reference } = setup(t);
  store.saveReview(session.id, { targetId: reference.id, rating: 'love', notes: 'Keep this exact opinion' });
  store.submitBatch(session.id, { intent: 'start' });
  const candidate = await addDiscoveryImage(store, session.id, 145);
  const before = store.getSession(session.id);
  const first = store.requestDiscovery(session.id, { reason: 'refill', requestedCount: 1, skippedReferenceIds: [candidate.id, candidate.id] }).requests[0];
  assert.deepEqual(first.skippedReferenceIds, [candidate.id]);
  const repeated = store.requestDiscovery(session.id, { reason: 'refill', skippedReferenceIds: [reference.id, candidate.id] });
  assert.equal(repeated.requests.length, 1);
  assert.equal(repeated.requests[0].id, first.id);
  assert.deepEqual(repeated.requests[0].skippedReferenceIds, [candidate.id, reference.id]);
  const omitted = store.requestDiscovery(session.id, { reason: 'more' });
  assert.deepEqual(omitted, repeated);
  const after = store.getSession(session.id);
  assert.deepEqual(after.references, before.references);
  assert.deepEqual(after.reviews, before.reviews);
  assert.deepEqual(after.batches, before.batches);
  assert.equal(after.pendingCount, before.pendingCount);
  assert.deepEqual(after.skippedReferenceIds, [reference.id, candidate.id]);
  assert.equal(after.skips, undefined);
  await addDiscoveryImage(store, session.id, 155);
  store.syncDiscovery(session.id);
  const legacy = store.requestDiscovery(session.id, { reason: 'refill' });
  assert.equal(legacy.requests.length, 2);
  assert.deepEqual(legacy.requests[1].skippedReferenceIds, [candidate.id, reference.id]);
});

test('discovery Skip context rejects malformed, missing and foreign reference IDs atomically', t => {
  const { store, session, media, reference } = setup(t);
  const other = store.createSession({ brief: 'Another brief', platform: 'web' });
  const foreign = store.addReference(other.id, { mediaId: media.id });
  for (const skippedReferenceIds of [null, 'invalid', [42], ['bad/id'], ['reference_missing'], [foreign.id]]) {
    assert.throws(() => store.requestDiscovery(session.id, { reason: 'refill', skippedReferenceIds }), { status: 400 });
    assert.equal(store.getSession(session.id).discovery, undefined);
  }
  const valid = store.requestDiscovery(session.id, { reason: 'refill', skippedReferenceIds: [reference.id] });
  assert.throws(() => store.requestDiscovery(session.id, { skippedReferenceIds: [foreign.id] }), { code: 'INVALID_DISCOVERY_REFERENCE' });
  assert.deepEqual(store.getSession(session.id).discovery, valid);
  assert.equal(store.getSession(other.id).discovery, undefined);
});


test('Skip persists per session, discards only the draft, blocks reimports there and permits reuse elsewhere', t => {
  const { store, session, media, reference, dir } = setup(t);
  store.saveReview(session.id, { targetId: reference.id, notes: 'Unfinished draft', completed: false });
  const skipped = store.skipReference(session.id, reference.id);
  assert.deepEqual(skipped.skippedReferenceIds, [reference.id]);
  assert.equal(store.getSession(session.id).reviews.length, 0);
  assert.deepEqual(store.getSession(session.id).batches, []);
  assert.deepEqual(store.skipReference(session.id, reference.id), skipped);
  assert.throws(() => store.addReference(session.id, { mediaId: media.id }), { code: 'REFERENCE_SKIPPED' });
  assert.throws(() => store.saveReview(session.id, { targetId: reference.id, notes: 'A stale tab' }), { code: 'REFERENCE_SKIPPED' });
  const other = store.createSession({ brief: 'Another design brief', platform: 'web' });
  const reused = store.addReference(other.id, { mediaId: media.id });
  store.saveReview(other.id, { targetId: reused.id, notes: 'Useful for this brief', completed: true });
  assert.throws(() => store.skipReference(other.id, reused.id), { code: 'REFERENCE_REVIEWED' });
  assert.throws(() => store.skipReference(other.id, reference.id), { code: 'REFERENCE_NOT_FOUND' });
  store.close();
  const reopened = new Store(dir);t.after(() => reopened.close());
  assert.deepEqual(reopened.getSession(session.id).skippedReferenceIds, [reference.id]);
  assert.deepEqual(reopened.getSession(other.id).skippedReferenceIds, []);
  assert.throws(() => reopened.addReference(session.id, { mediaId: media.id }), { code: 'REFERENCE_SKIPPED' });
  assert.deepEqual(reopened.requestDiscovery(session.id, { reason: 'refill' }).requests[0].skippedReferenceIds, [reference.id]);
});
