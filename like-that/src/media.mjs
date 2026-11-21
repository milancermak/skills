import { lookup } from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import sharp from 'sharp';

export const MAX_MEDIA = 20 * 1024 * 1024;

function imageDescription(info) {
  const mimeType = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }[info.format];
  if (!mimeType || !info.width || !info.height) throw Object.assign(new Error('Use a PNG, JPEG, WebP or GIF image.'), { status: 415 });
  return { mimeType, width: info.width, height: info.height };
}

export async function imageMetadata(bytes) {
  return imageDescription(await sharp(bytes, { limitInputPixels: 40_000_000, animated: false }).metadata());
}

export async function prepareReviewImage(bytes) {
  const info = await sharp(bytes, { limitInputPixels: 40_000_000, animated: false }).metadata();
  const originalMetadata = imageDescription(info);
  const derived = Boolean(info.orientation && info.orientation !== 1 || info.pages > 1);
  if (!derived) return { bytes, metadata: originalMetadata, originalMetadata, derived: false };
  const output = await sharp(bytes, { limitInputPixels: 40_000_000, animated: false }).autoOrient().png().toBuffer({ resolveWithObject: true });
  return {
    bytes: output.data,
    metadata: { mimeType: 'image/png', width: output.info.width, height: output.info.height },
    originalMetadata: { ...originalMetadata, orientation: info.orientation ?? 1, pages: info.pages ?? 1 },
    derived: true
  };
}

function publicAddress(address) {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127 || a === 198 && (b === 18 || b === 19));
  }
  // Only globally routed IPv6 unicast; excludes mapped IPv4 and local networks.
  return /^[23][0-9a-f]{3}:/i.test(address);
}

export async function importRemote(url, redirects = 0) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password || target.port && target.port !== '443') {
    throw Object.assign(new Error('Use a public HTTPS media URL without credentials.'), { status: 400, code: 'MEDIA_URL_UNSAFE' });
  }
  const host = target.hostname.replace(/^\[|\]$/g, '');
  const addresses = await lookup(host, { all: true });
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) throw Object.assign(new Error('Local and private network media URLs are blocked. Import the image file instead.'), { status: 400, code: 'MEDIA_URL_PRIVATE' });
  const result = await new Promise((resolve, reject) => {
    const req = https.get(target, {
      headers: { Accept: 'image/png,image/jpeg,image/webp,image/gif', 'User-Agent': 'LikeThatLocal/0.1' },
      lookup: (_hostname, options, callback) => callback(null, options.all ? [addresses[0]] : addresses[0].address, addresses[0].family)
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) { res.resume(); resolve({ redirect: res.headers.location }); return; }
      if (res.statusCode !== 200) { res.resume(); reject(Object.assign(new Error(`Media source returned HTTP ${res.statusCode}. Capture it in the browser or import a local file.`), { status: 422, code: 'MEDIA_SOURCE_REFUSED' })); return; }
      let length = 0;
      const chunks = [];
      res.on('data', chunk => {
        length += chunk.length;
        if (length > MAX_MEDIA) req.destroy(Object.assign(new Error('Image exceeds 20 MB.'), { status: 413 }));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({ bytes: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(15_000, () => req.destroy(new Error('Media source timed out. Import a browser capture instead.')));
    req.on('error', reject);
  });
  if (result.redirect) {
    if (redirects >= 3) throw new Error('Media source redirected too many times.');
    return importRemote(new URL(result.redirect, target).href, redirects + 1);
  }
  return { ...result, sourceUrl: target.href, ...await imageMetadata(result.bytes) };
}

export async function annotatedEvidence(path, regions) {
  const output = await sharp(path, { limitInputPixels: 40_000_000, animated: false }).autoOrient().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
  if (!regions.length) return output.data;
  const { width, height } = output.info;
  const stroke = Math.max(2, Math.round(width / 400));
  const size = Math.max(20, Math.round(width / 55));
  const marks = regions.map((r, index) => {
    const { x, y, width: w, height: h } = r.rect;
    const color = r.rating === 'dislike' ? '#b74734' : r.rating === 'love' ? '#19724b' : '#345bd1';
    return `<rect x="${x * width}" y="${y * height}" width="${w * width}" height="${h * height}" fill="none" stroke="${color}" stroke-width="${stroke}"/><rect x="${x * width}" y="${y * height}" width="${size * 1.5}" height="${size * 1.5}" fill="${color}"/><text x="${x * width + size * .3}" y="${y * height + size * 1.1}" font-family="sans-serif" font-size="${size}" fill="white">${index + 1}</text>`;
  }).join('');
  return sharp(output.data).composite([{ input: Buffer.from(`<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">${marks}</svg>`) }]).png().toBuffer();
}
