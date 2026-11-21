import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { prepareReviewImage, annotatedEvidence } from '../src/media.mjs';

test('ordinary PNG evidence keeps the exact imported bytes', async () => {
  const bytes = await sharp({ create: { width: 80, height: 60, channels: 3, background: '#123456' } }).png().toBuffer();
  const prepared = await prepareReviewImage(bytes);
  assert.equal(prepared.derived, false);
  assert.equal(prepared.bytes, bytes);
  assert.deepEqual(prepared.metadata, { mimeType: 'image/png', width: 80, height: 60 });
});

test('EXIF orientation six has one canonical displayed image and matching region coordinates', async () => {
  const raw = Buffer.alloc(400 * 240 * 3);
  for (let y = 0; y < 240; y++) for (let x = 0; x < 400; x++) raw[(y * 400 + x) * 3 + (x < 200 ? 0 : 2)] = 255;
  const bytes = await sharp(raw, { raw: { width: 400, height: 240, channels: 3 } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const prepared = await prepareReviewImage(bytes);
  assert.equal(prepared.derived, true);
  assert.deepEqual(prepared.metadata, { mimeType: 'image/png', width: 240, height: 400 });
  assert.equal(prepared.originalMetadata.orientation, 6);
  assert.equal((await sharp(prepared.bytes).metadata()).orientation, undefined);
  const base = await sharp(prepared.bytes).raw().toBuffer({ resolveWithObject: true });
  assert.ok(base.data[(50 * 240 + 100) * base.info.channels] > 245);
  assert.ok(base.data[(350 * 240 + 100) * base.info.channels + 2] > 245);
  const evidence = await annotatedEvidence(prepared.bytes, [{ rect: { x: .5, y: .25, width: .25, height: .5 }, rating: 'love' }]);
  const pixels = await sharp(evidence).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([pixels.info.width, pixels.info.height], [240, 400]);
  const offset = (200 * 240 + 120) * pixels.info.channels;
  assert.deepEqual([...pixels.data.subarray(offset, offset + 3)], [25, 114, 75]);
});

test('animated GIF review freezes the first frame while keeping the source untouched', async () => {
  const raw = Buffer.alloc(60 * 80 * 3);
  for (let y = 0; y < 80; y++) for (let x = 0; x < 60; x++) raw[(y * 60 + x) * 3 + (y < 40 ? 0 : 2)] = 255;
  const bytes = await sharp(raw, { raw: { width: 60, height: 80, channels: 3, pageHeight: 40 } }).gif({ delay: [100, 100], loop: 0 }).toBuffer();
  const exact = Buffer.from(bytes);
  const prepared = await prepareReviewImage(bytes);
  assert.equal(prepared.derived, true);
  assert.equal(prepared.originalMetadata.pages, 2);
  assert.deepEqual(prepared.metadata, { mimeType: 'image/png', width: 60, height: 40 });
  assert.deepEqual(bytes, exact);
  assert.equal((await sharp(prepared.bytes).metadata()).pages, undefined);
  const pixels = await sharp(prepared.bytes).raw().toBuffer({ resolveWithObject: true });
  const offset = (20 * 60 + 30) * pixels.info.channels;
  assert.deepEqual([...pixels.data.subarray(offset, offset + 3)], [255, 0, 0]);
});

test('large image annotations are composed after resize so their normalized anchors hold', async () => {
  const bytes = await sharp({ create: { width: 2400, height: 1800, channels: 3, background: 'white' } }).png().toBuffer();
  const evidence = await annotatedEvidence(bytes, [{ rect: { x: .25, y: .25, width: .5, height: .5 }, rating: 'love' }]);
  const pixels = await sharp(evidence).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([pixels.info.width, pixels.info.height], [1600, 1200]);
  const offset = (600 * 1600 + 400) * pixels.info.channels;
  assert.deepEqual([...pixels.data.subarray(offset, offset + 3)], [25, 114, 75]);
});
