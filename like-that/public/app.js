const $ = (id) => document.getElementById(id);
const isMcpApp = Boolean(window.__LIKE_THAT_MCP_APP__ && window.__MCP_EXT_APPS__?.App);
const params = new URLSearchParams(isMcpApp ? '' : location.search);
let sessionId = params.get('session');
if (!isMcpApp) history.replaceState(null, '', location.pathname + location.search);
const endpoint = () => `/api/sessions/${encodeURIComponent(sessionId || '')}`;
let mcpApp = null;
let browserUrl = null;
const mcpAppStartedAt = Date.now();
const relayedIds = new Set();
const drafts = new Map();
const skipped = new Set();
const mediaUrls = new Map();
let session;
let view = 'reference';
let currentReference = null;
let currentRevision = null;
let currentScreenshot = null;
let annotate = false;
let live = false;
let activeMedia = null;
let imageScale = null;
let fittedScale = 1;
let panning = null;
let requestImage = 0;
let reviewChanges = 0;
let renderedHistory = '';
let renderedBatches = '';
let drawing = null;
let editingRegion = null;
let submitting = false;
let refreshing = false;
let advancing = false;
let discovering = false;
let discoveryError = null;
let connection;

function parseToolResult(result) {
  if (result?.isError) {
    let detail;
    try { detail = JSON.parse(result.content?.[0]?.text || '{}'); } catch { detail = {}; }
    const error = new Error(detail.error?.message || result.content?.[0]?.text || 'Tool call failed.');
    error.code = detail.error?.code;
    throw error;
  }
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const raw = result?.content?.[0]?.text;
  return raw ? JSON.parse(raw) : null;
}

async function callMcpTool(name, args = {}) {
  return parseToolResult(await mcpApp.callServerTool({ name, arguments: args }));
}

function base64ToBlob(base64, mimeType) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(reader.error || new Error('Could not read file.'));
    reader.readAsDataURL(file);
  });
}

function updateBrowserButton() {
  const button = $('open-browser');
  if (!button) return;
  const canOpen = Boolean(isMcpApp && mcpApp?.getHostCapabilities()?.openLinks && browserUrl);
  button.hidden = !canOpen;
}

async function relayToAntigravity(id, purpose = 'feedback') {
  if (!mcpApp || !mcpApp.getHostCapabilities()?.message || relayedIds.has(id)) return false;
  relayedIds.add(id);
  try {
    const { prompt } = await callMcpTool('app_get_prompt', { sessionId, id, purpose });
    if (!prompt) return false;
    const sent = await mcpApp.sendMessage({ role: 'user', content: [{ type: 'text', text: prompt }] });
    if (sent?.isError) { relayedIds.delete(id); return false; }
    await callMcpTool('app_mark_relayed', { sessionId, id });
    return true;
  } catch {
    relayedIds.delete(id);
    return false;
  }
}

async function relayPendingFromBrowser() {
  if (!mcpApp || !mcpApp.getHostCapabilities()?.message || !session) return;
  for (const batch of session.batches || []) {
    if (batch.appliedRevisionId || batch.iterationRevisionId) continue;
    if (batch.state !== 'submitted' || batch.delivery?.state !== 'pending') continue;
    if (Date.parse(batch.createdAt) < mcpAppStartedAt - 5000) continue;
    if (await relayToAntigravity(batch.id, 'feedback')) {
      batch.delivery = { state: 'accepted', route: 'mcp-app' };
      renderBatches();
    }
  }
  for (const request of session.discovery?.requests || []) {
    if (request.state !== 'pending' || request.delivery?.state !== 'pending') continue;
    if (Date.parse(request.createdAt) < mcpAppStartedAt - 5000) continue;
    if (await relayToAntigravity(request.id, 'discovery')) {
      request.delivery = { state: 'accepted', route: 'mcp-app' };
      renderDiscovery();
    }
  }
}

async function api(path, { method = 'GET', body, raw, ...options } = {}) {
  const headers = { ...options.headers };
  const url = new URL(path, location.origin);
  url.searchParams.set('session', sessionId);
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, { ...options, method, headers, body: body === undefined ? raw : JSON.stringify(body), cache: 'no-store' });
  if (!response.ok) {
    let detail;
    try { detail = await response.json(); } catch { detail = { message: `Request failed (${response.status})` }; }
    const error = new Error(detail.error?.message || detail.message || detail.error || `Request failed (${response.status})`);
    error.code = detail.error?.code || detail.code;
    error.status = response.status;
    throw error;
  }
  if (response.status === 204) return null;
  return response.json();
}

function text(tag, value, className) {
  const element = document.createElement(tag);
  element.textContent = value || '';
  if (className) element.className = className;
  return element;
}

function showError(id, error) {
  $(id).hidden = !error;
  $(id).textContent = error?.message || error || '';
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function references() { return (session?.references || []).filter((item) => !skipped.has(item.id) && !session.skippedReferenceIds?.includes(item.id)); }
function pendingReferences() { return references().filter((item) => !(session?.reviews || []).some((review) => review.targetType === 'reference' && review.targetId === item.id && (review.rating || review.completed))); }
function revision() { return session?.revisions?.find((item) => item.id === currentRevision); }
function target() {
  if (view === 'reference') return session?.references?.find((item) => item.id === currentReference);
  const item = revision();
  if (!item) return null;
  const shot = (item.screenshots || []).find((item) => item.mediaId === currentScreenshot) || item.screenshots?.[0];
  return shot ? { ...shot, id: item.id, mediaId: shot.mediaId, revisionId: item.id, title: shot.title || item.title || `Revision ${revisionNumber(item)}` } : null;
}
function revisionNumber(item) { return item.sequence || item.number || (session.revisions.indexOf(item) + 1); }
function reviewKey(item = target()) { return item ? `${view}:${item.id}:${item.mediaId || ''}` : null; }
function savedReview(item) { return session?.reviews?.find((review) => review.targetId === item?.id && review.targetType === view && (view === 'reference' || review.mediaId === item.mediaId)); }
function meaningful(review) { return !!(review.rating || review.notes?.trim().length || review.regions?.length); }
function submittedReview(review) {
  return review?.version !== undefined && session.batches?.some(batch => batch.reviews.some(saved => saved.targetId === review.targetId && saved.targetType === review.targetType && saved.mediaId === review.mediaId && saved.version === review.version && saved.rating === review.rating && saved.notes === review.notes && saved.completed === review.completed && JSON.stringify(saved.regions) === JSON.stringify(review.regions)));
}
function currentDraft() {
  const item = target();
  if (!item) return null;
  const key = reviewKey(item);
  if (drafts.has(key)) return drafts.get(key);
  const saved = savedReview(item);
  const frozen = submittedReview(saved);
  const empty = { targetId: item.id, targetType: view, mediaId: item.mediaId, rating: null, notes: '', regions: [], completed: false, ...(saved ? { version: saved.version } : {}) };
  const draft = { key, value: structuredClone(frozen ? empty : saved || empty), persisted: !!saved && !frozen, existed: !!saved && !frozen && (view !== 'reference' || !!saved.completed || !!saved.rating), dirty: false, saving: false, promise: null, error: null, tick: 0 };
  try {
    const local = JSON.parse(localStorage.getItem(`like-that:draft:${sessionId}:${key}`));
    if (local && !submittedReview(local.value)) {
      draft.value = { ...empty, ...local.value };
      draft.dirty = true;
      draft.existed = local.existed;
      draft.deferSave = local.deferSave === true;
      draft.persisted = !!saved;
    }
  } catch {}
  drafts.set(key, draft);
  return draft;
}

function rememberDraft(draft) {
  try { localStorage.setItem(`like-that:draft:${sessionId}:${draft.key}`, JSON.stringify({ value: draft.value, existed: draft.existed, deferSave: draft.deferSave === true })); } catch {}
}

function mutateDraft(change) {
  const draft = currentDraft();
  if (!draft || submitting) return;
  change(draft.value);
  reviewChanges++;
  draft.dirty = true;
  draft.error = null;
  draft.tick++;
  rememberDraft(draft);
  renderReview(false);
  flushDraft(draft);
}

function updateLocalReview(draft, review) {
  reviewChanges++;
  session.reviews = (session.reviews || []).filter((item) => !(item.targetId === draft.value.targetId && item.targetType === draft.value.targetType && (item.targetType === 'reference' || item.mediaId === draft.value.mediaId)));
  if (review) session.reviews.push(review);
}

async function flushDraft(draft = currentDraft()) {
  if (!draft) return true;
  if (draft.promise) return draft.promise;
  if (draft.deferSave) return true;
  draft.promise = (async () => {
    while (draft.dirty && !draft.deferSave) {
      const snapshot = structuredClone(draft.value);
      const tick = draft.tick;
      draft.saving = true;
      draft.error = null;
      renderSaveState();
      try {
        let result = null;
        if (meaningful(snapshot)) {
          result = isMcpApp
            ? await callMcpTool('app_save_review', { sessionId, review: { ...snapshot, baseVersion: draft.value.version } })
            : await api(`${endpoint()}/reviews`, { method: 'PUT', body: { ...snapshot, baseVersion: draft.value.version } });
          if (result?.review) result = result.review;
          draft.persisted = true;
          if (result?.version) draft.value.version = result.version;
        } else if (draft.persisted) {
          if (isMcpApp) await callMcpTool('app_delete_review', { sessionId, targetId: snapshot.targetId, ...(snapshot.mediaId ? { mediaId: snapshot.mediaId } : {}) });
          else await api(`${endpoint()}/reviews/${encodeURIComponent(snapshot.targetId)}?explicit=true&mediaId=${encodeURIComponent(snapshot.mediaId || '')}`, { method: 'DELETE' });
          draft.persisted = false;
          delete draft.value.version;
        }
        updateLocalReview(draft, result);
        if (draft.deferSave && draft.dirty) rememberDraft(draft);
        if (tick === draft.tick) {
          draft.dirty = false;
          localStorage.removeItem(`like-that:draft:${sessionId}:${draft.key}`);
        }
      } catch (error) {
        draft.error = error;
        draft.saving = false;
        renderSaveState();
        return false;
      }
    }
    draft.saving = false;
    renderSaveState();
    renderSubmission();
    renderReviewed();
    return true;
  })();
  const result = await draft.promise;
  draft.promise = null;
  return result;
}

function renderSaveState() {
  const draft = currentDraft();
  $('save-status').textContent = draft?.saving ? 'Saving…' : draft?.error ? 'Not saved' : '';
  if (draft?.error) {
    $('review-error').hidden = false;
    $('review-error').replaceChildren(text('span', draft.error.message + ' '));
    const retry = text('button', 'Retry', 'text-button');
    retry.onclick = () => draft.advanceAfterSave === 'next' ? saveAndNext() : draft.dirty ? flushDraft(draft) : skipCurrent();
    $('review-error').append(retry);
  } else showError('review-error', null);
}

function setView(nextView) {
  return navigate(async () => {
    view = nextView;
    live = false;
    setAnnotating(false);
    if (view === 'prototype' && !currentRevision) currentRevision = session.revisions?.at(-1)?.id;
    currentScreenshot = revision()?.screenshots?.find((shot) => shot.mediaId === currentScreenshot)?.mediaId || revision()?.screenshots?.[0]?.mediaId;
    render();
  });
}

async function navigate(action) {
  if (editingRegion) { showError('region-error', 'Save or close this annotation before changing images.'); $('region-text').focus(); return; }
  const leaving = currentDraft();
  const ok = await flushDraft(leaving);
  if (!ok) return;
  if (leaving?.persisted) leaving.existed = true;
  await action();
}

function render() {
  $('ref-count').textContent = pendingReferences().length || '';
  $('revision-count').textContent = session.revisions?.length || '';
  $('inspiration-tab').setAttribute('aria-selected', String(view === 'reference'));
  $('prototype-tab').setAttribute('aria-selected', String(view === 'prototype'));
  $('inspiration-tab').tabIndex = view === 'reference' ? 0 : -1;
  $('prototype-tab').tabIndex = view === 'prototype' ? 0 : -1;
  $('review-panel').setAttribute('aria-labelledby', view === 'reference' ? 'inspiration-tab' : 'prototype-tab');
  $('prototype-controls').hidden = view !== 'prototype' || !session.revisions?.length;
  $('prototype-bar').hidden = $('prototype-controls').hidden;
  renderTarget();
  renderBatches();
  renderReviewed();
  renderSubmission();
  renderDiscovery();
  if (view === 'reference' && pendingReferences().length <= 2 && !pendingDiscovery() && !discovering && !discoveryError) requestInspiration();
}

function renderTarget() {
  if (view === 'prototype' && !session.revisions?.some(item => item.id === currentRevision)) {
    currentRevision = session.revisions?.at(-1)?.id || null;
    currentScreenshot = revision()?.screenshots?.[0]?.mediaId;
  }
  const list = references();
  if (view === 'reference' && !list.some((item) => item.id === currentReference)) currentReference = pendingReferences()[0]?.id || null;
  const item = target();
  if (editingRegion && editingRegion.targetKey !== reviewKey(item)) closeAnnotation(false);
  $('review-controls').hidden = !item || live;
  $('toolbar-tools').hidden = !item || live;
  $('review-actions').hidden = !item || live || view !== 'reference';
  $('empty-state').hidden = !!item;
  $('image-frame').hidden = !item || live;
  $('image-toolbar').hidden = !item || live;
  $('live-preview').hidden = !live;
  $('empty-title').textContent = view === 'prototype' ? 'Your prototype will appear here.' : 'Waiting for inspiration';
  $('empty-import').hidden = view === 'prototype' || !!session.references?.length;
  $('stage').classList.toggle('annotating', annotate);
  if (view === 'prototype') renderRevisionControls();
  if (item && !live) loadImage(item.mediaId, item.title || 'Design reference');
  else if (!item) { activeMedia = null; requestImage++; }
  renderReview(true);
}

function renderRevisionControls() {
  const select = $('revision-select');
  select.replaceChildren(...(session.revisions || []).map((item) => {
    const option = text('option', `Revision ${revisionNumber(item)}`);
    option.value = item.id;
    return option;
  }));
  select.value = currentRevision || '';
  const item = revision();
  const shots = item?.screenshots || [];
  const shotLabels = shots.map((shot, index) => shot.title || [shot.viewport ? `${shot.viewport.width} × ${shot.viewport.height}` : '', shot.route !== '/' ? shot.route : ''].filter(Boolean).join(' · ') || `Screenshot ${index + 1}`);
  $('screenshot-select').replaceChildren(...shots.map((shot, index) => {
    const label = shotLabels[index];
    const option = text('option', shotLabels.filter(item => item === label).length > 1 ? `${label} · ${index + 1}` : label);
    option.value = shot.mediaId;
    return option;
  }));
  $('screenshot-select').value = currentScreenshot || shots[0]?.mediaId || '';
  $('screenshot-select').hidden = shots.length < 2;
  const previewUrl = safeUrl(item?.previewUrl || item?.preview_url);
  const supported = previewUrl && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(previewUrl).hostname) && new URL(previewUrl).origin !== location.origin;
  $('live-toggle').hidden = !supported;
  $('live-toggle').setAttribute('aria-label', 'Open interactive prototype in a new tab');
  if (supported) $('live-toggle').href = previewUrl;
  else $('live-toggle').removeAttribute('href');
  if (live && supported && $('live-preview').src !== previewUrl) $('live-preview').src = previewUrl;
}

async function mediaUrl(id) {
  if (mediaUrls.has(id)) return mediaUrls.get(id);
  let blob;
  if (isMcpApp) {
    const data = await callMcpTool('app_get_media', { sessionId, mediaId: id });
    blob = base64ToBlob(data.base64, data.mimeType);
  } else {
    const response = await fetch(`/media/${encodeURIComponent(id)}?session=${encodeURIComponent(sessionId)}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`Image unavailable (${response.status}). Its evidence record is preserved.`);
    blob = await response.blob();
  }
  const url = URL.createObjectURL(blob);
  mediaUrls.set(id, url);
  return url;
}

async function loadImage(id, title) {
  if (activeMedia === id) { fitImage(); return; }
  activeMedia = id;
  imageScale = null;
  $('stage').scrollTo(0, 0);
  const ticket = ++requestImage;
  $('media-error').hidden = true;
  $('reference-image').style.opacity = '0';
  delete $('reference-image').dataset.mediaId;
  $('region-overlay').replaceChildren();
  try {
    if (!id) throw new Error('This reference has no stored image. Import its exact image to review it.');
    const url = await mediaUrl(id);
    if (ticket !== requestImage) return;
    const image = $('reference-image');
    image.alt = title;
    image.onload = () => { if (ticket === requestImage) { image.dataset.mediaId = id; image.style.opacity = '1'; fitImage(); renderRegions(); } };
    image.onerror = () => showMediaError(new Error('This image cannot be decoded. Import a PNG, JPEG, WebP or GIF.'));
    image.src = url;
  } catch (error) { if (ticket === requestImage) showMediaError(error); }
}

function showMediaError(error) {
  activeMedia = null;
  delete $('reference-image').dataset.mediaId;
  $('media-error').hidden = false;
  $('media-error').textContent = error.message;
  $('image-frame').hidden = true;
}

function fitImage() {
  const image = $('reference-image');
  const stage = $('stage');
  if (!image.naturalWidth || !image.naturalHeight || $('image-frame').hidden) return;
  fittedScale = Math.min(3, (stage.clientWidth - 24) / image.naturalWidth, (stage.clientHeight - 24) / image.naturalHeight);
  if (imageScale !== null) imageScale = Math.max(Math.min(fittedScale, 1), Math.min(3, imageScale));
  const scale = imageScale ?? fittedScale;
  $('image-frame').style.width = `${image.naturalWidth * scale}px`;
  $('image-frame').style.height = `${image.naturalHeight * scale}px`;
  $('zoom-label').textContent = `${Math.round(scale * 100)}%`;
  const slider = $('zoom-slider');
  slider.min = String(Math.min(fittedScale, 1) * 100);
  slider.value = String(scale * 100);
  slider.setAttribute('aria-valuetext', `${Math.round(scale * 100)}%`);
  stage.classList.toggle('zoomed', scale > fittedScale + .001);
}

function zoomImage(next) {
  const stage = $('stage');
  const image = $('reference-image');
  if (!image.naturalWidth) return;
  const bounds = image.getBoundingClientRect();
  const viewport = stage.getBoundingClientRect();
  const centerX = Math.max(0, Math.min(1, (viewport.left + stage.clientWidth / 2 - bounds.left) / bounds.width));
  const centerY = Math.max(0, Math.min(1, (viewport.top + stage.clientHeight / 2 - bounds.top) / bounds.height));
  imageScale = next === null ? null : Math.max(Math.min(fittedScale, 1), Math.min(3, next));
  fitImage();
  const updated = image.getBoundingClientRect();
  stage.scrollLeft += updated.left + updated.width * centerX - viewport.left - stage.clientWidth / 2;
  stage.scrollTop += updated.top + updated.height * centerY - viewport.top - stage.clientHeight / 2;
}

function renderReview(resetNotes) {
  $('stage').classList.toggle('editing', !!editingRegion);
  const draft = currentDraft();
  if (!draft) return;
  if (resetNotes && $('notes').value !== draft.value.notes) $('notes').value = draft.value.notes || '';
  $('skip').disabled = draft.existed || advancing || submitting || !!editingRegion;
  $('annotate').disabled = advancing || submitting || !!editingRegion;
  $('save-next').disabled = advancing || submitting || !!editingRegion || !meaningful(draft.value);
  $('save-next').textContent = advancing && draft.advanceAfterSave === 'next' ? 'Saving…' : 'Save & next →';
  $('notes').readOnly = advancing || submitting;
  document.querySelector('.guidance-composer').hidden = !!editingRegion;
  $('skip').title = draft.existed ? 'This example has saved feedback.' : 'Discard this example';
  renderSaveState();
  renderRegions();
  renderSubmission();
}

function annotationCrop(rect, image = $('reference-image')) {
  if (!image.complete || !image.naturalWidth || (image === $('reference-image') && image.dataset.mediaId !== target()?.mediaId)) return null;
  const width = rect.width * image.naturalWidth;
  const height = rect.height * image.naturalHeight;
  const scale = Math.min(320 / width, 160 / height, 1);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext('2d').drawImage(image, rect.x * image.naturalWidth, rect.y * image.naturalHeight, width, height, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

function renderRegions() {
  const draft = currentDraft();
  const regions = draft?.value.regions || [];
  $('region-overlay').replaceChildren();
  $('regions').replaceChildren();
  $('annotations-section').hidden = !regions.length;
  regions.forEach((region, index) => {
    const box = document.createElement('button');
    box.className = `region-box ${region.rating || ''}`;
    box.setAttribute('aria-label', `Annotation ${index + 1}: ${region.text || region.rating || 'annotation'}`);
    const rect = region.rect;
    Object.assign(box.style, { left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` });
    box.append(text('span', String(index + 1)));
    box.onclick = () => openRegion(region);
    $('region-overlay').append(box);
    const row = document.createElement('li');
    row.className = 'region-row';
    const button = document.createElement('button');
    const crop = annotationCrop(rect);
    if (crop) {
      const thumbnail = text('span', '', 'annotation-thumbnail');
      const image = document.createElement('img');
      image.src = crop;
      image.alt = '';
      thumbnail.append(image);
      button.append(thumbnail);
    }
    button.append(text('span', String(index + 1), 'region-index'));
    if (region.rating) button.append(text('span', region.rating === 'love' ? 'Liked' : 'Disliked', 'legacy-rating'));
    button.append(text('span', region.text || '', 'region-copy'), text('span', 'Edit', 'region-edit'));
    button.onclick = () => openRegion(region);
    row.append(button);
    $('regions').append(row);
  });
}

function pendingDiscovery() {
  return session?.discovery?.requests?.findLast((request) => request.state === 'pending');
}

function renderDiscovery() {
  const request = pendingDiscovery();
  const active = request?.delivery?.state === 'accepted';
  const label = discoveryError ? 'Could not request inspiration' : active ? 'Finding inspiration…' : 'Inspiration requested';
  const handoff = request?.delivery?.state === 'failed' ? feedbackHandoff(request) : null;
  $('discovery-status').hidden = !handoff && !discoveryError;
  $('discovery-label').hidden = !discoveryError;
  $('discovery-label').textContent = discoveryError ? label : '';
  const name = session.agent?.name || 'your agent';
  for (const id of ['discovery-handoff', 'discovery-open']) {
    const link = $(id);
    link.hidden = !handoff || (id === 'discovery-handoff' && view !== 'reference');
    link.textContent = session.agent?.continueLabel || 'Continue in your agent';
    link.title = `Ask ${name} to find more inspiration for this design session.`;
    if (handoff) link.href = handoff;
    else link.removeAttribute('href');
    link.onclick = (event) => { if (!confirm(`Opening this draft may replace unsent text in ${name}. Continue?`)) event.preventDefault(); };
  }
  $('discover-more').hidden = view !== 'reference' || !!handoff || active;
  $('discover-more').disabled = discovering;
  $('discover-more').textContent = discovering ? 'Requesting…' : request || discoveryError ? 'Retry' : 'Find inspiration';
  if (view === 'reference') $('empty-title').textContent = request || discoveryError ? label : 'Waiting for inspiration';
}

async function requestInspiration(explicit = false) {
  if (!session || discovering) return;
  const existing = pendingDiscovery();
  if (existing && !explicit) return;
  const skippedReferenceIds = [...new Set([...(session.skippedReferenceIds || []), ...skipped])].filter(id => session.references?.some(reference => reference.id === id));
  discovering = true;
  discoveryError = null;
  renderDiscovery();
  try {
    if (isMcpApp) {
      const result = await callMcpTool('app_request_discovery', {
        sessionId,
        reason: session.references?.length ? explicit ? 'more' : 'refill' : 'initial',
        remainingCount: pendingReferences().length,
        requestedCount: 7,
        skippedReferenceIds,
      });
      session.discovery = result.discovery || result;
      const pending = pendingDiscovery();
      if (pending && result.prompt && mcpApp?.getHostCapabilities()?.message && !relayedIds.has(pending.id)) {
        relayedIds.add(pending.id);
        const sent = await mcpApp.sendMessage({ role: 'user', content: [{ type: 'text', text: result.prompt }] }).catch(() => ({ isError: true }));
        if (!sent?.isError) {
          await callMcpTool('app_mark_relayed', { sessionId, id: pending.id }).catch(() => {});
          pending.delivery = { state: 'accepted', route: 'mcp-app' };
        } else {
          relayedIds.delete(pending.id);
        }
      }
    } else if (existing) {
      const context = await api(`${endpoint()}/discovery`, { method: 'POST', body: { skippedReferenceIds } });
      session.discovery = context.discovery || context;
      if (session.agent?.harness !== 'antigravity') {
        const updated = await api(`${endpoint()}/discovery/${encodeURIComponent(existing.id)}/retry`, { method: 'POST', body: {} });
        session.discovery.requests = session.discovery.requests.map((request) => request.id === updated.id ? updated : request);
      }
    } else {
      const result = await api(`${endpoint()}/discovery`, { method: 'POST', body: { reason: session.references?.length ? explicit ? 'more' : 'refill' : 'initial', remainingCount: pendingReferences().length, requestedCount: 7, skippedReferenceIds } });
      session.discovery = result.discovery || result;
    }
  } catch (error) { discoveryError = error; }
  finally { discovering = false; renderDiscovery(); }
}

function batchState(batch) {
  if (batch.appliedRevisionId || batch.state === 'applied') return 'applied';
  if (batch.iterationRevisionId) return 'ready';
  if (batch.receipt?.state === 'received' || batch.state === 'received') return 'received';
  if (batch.receipt?.state === 'needs-input' || batch.state === 'needs-input') return 'needs-input';
  if (['accepted', 'sent', 'delivered'].includes(batch.delivery?.state)) return 'sent';
  return 'submitted';
}

function feedbackHandoff(batch) {
  if (batch?.handoff?.mode !== 'draft' || batch.handoff.runtimeVerified !== true || session.binding?.draftHandoff !== true) return null;
  try {
    const url = new URL(batch.handoff.url);
    if (url.protocol !== 'codex:') return null;
    // Firefox can parse an unregistered app scheme as an opaque URL.
    const route = new URL(`https:${url.href.slice(url.protocol.length)}`);
    if (route.username || route.password || !route.searchParams.has('prompt')) return null;
    if (session.agent?.harness === 'codex' && session.agent.surface === 'desktop' && route.host === 'threads' && decodeURIComponent(route.pathname) === `/${session.binding.threadId}`) return url.href;
  } catch {}
  return null;
}

function renderBatches() {
  const batches = session.batches || [];
  const cards = batches.toReversed().map(batch => {
    const state = batchState(batch);
    const applied = session.revisions?.find(revision => revision.id === (batch.appliedRevisionId || batch.iterationRevisionId));
    return {
      id: batch.id,
      state,
      revisionId: applied?.id,
      screenshotId: applied?.screenshots?.[0]?.mediaId,
      title: applied ? `Revision #${revisionNumber(applied)}` : `Feedback #${batch.sequence || batches.indexOf(batch) + 1}`,
      date: batch.createdAt || batch.submittedAt,
      message: batch.receipt?.message || (state === 'submitted' ? batch.delivery?.error?.message || batch.delivery?.message : null),
      retry: !isMcpApp && session.agent?.harness !== 'antigravity' && state === 'submitted' && !feedbackHandoff(batch) && !['HOST_CHAT_NOT_LOADED', 'HOST_DELIVERY_UNSUPPORTED', 'HOST_NOT_BOUND'].includes(batch.delivery?.error?.code),
      handoff: state === 'submitted' ? feedbackHandoff(batch) : null,
    };
  });
  const signature = JSON.stringify([cards, session.agent?.name, session.agent?.continueLabel]);
  if (signature === renderedBatches) return;
  renderedBatches = signature;
  $('no-batches').hidden = !!cards.length;
  const labels = { submitted: 'Pending', sent: 'Sent', received: 'Received', 'needs-input': 'Needs input' };
  $('batches').replaceChildren(...cards.map(({ id, state, revisionId, screenshotId, title, date, message, retry, handoff }) => {
    const item = text('li', '', 'batch');
    const line = text('div', '', 'batch-line');
    line.append(text('span', title, 'batch-title'));
    if (revisionId) {
      const button = text('button', 'View ↗', 'text-button');
      button.setAttribute('aria-label', `View ${title}`);
      button.onclick = () => navigate(() => {
        view = 'prototype';
        currentRevision = revisionId;
        currentScreenshot = screenshotId;
        live = false;
        render();
        $('revision-select').focus({ preventScroll: true });
      });
      line.append(button);
    } else if (labels[state]) {
      line.append(text('span', labels[state], 'batch-state'));
    }
    item.append(line);
    const time = document.createElement('time');
    const created = new Date(date);
    if (!Number.isNaN(created.getTime())) { time.dateTime = created.toISOString(); time.textContent = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' }).format(created); }
    item.append(time);
    if (message) item.append(text('p', message, 'batch-message'));
    if (retry) {
      const button = text('button', 'Retry delivery', 'text-button');
      button.onclick = async () => {
        button.disabled = true;
        try { await api(`${endpoint()}/batches/${encodeURIComponent(id)}/retry`, { method: 'POST', body: {} }); await refresh(); } catch (error) { showError('review-error', error); }
        button.disabled = false;
      };
      item.append(button);
    }
    if (handoff) {
      const link = text('a', session.agent?.continueLabel || 'Continue in your agent', 'secondary handoff-link');
      link.href = handoff;
      link.title = `Instruct ${session.agent?.name || 'your agent'} to build a new prototype based on your latest round of inspiration feedback.`;
      item.append(link);
    }
    return item;
  }));
}

function renderReviewed() {
  const current = (session.reviews || []).filter(review => meaningful(review) && !submittedReview(review) && (review.targetType !== 'reference' || review.completed || review.rating));
  const archived = (session.batches || []).toReversed().flatMap(batch => batch.reviews.map(review => ({ review, batchId: batch.id, pending: !batch.appliedRevisionId && !batch.iterationRevisionId })));
  const entries = [
    ...current.toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).map(review => ({ review, batchId: null, pending: false })),
    ...archived,
  ].map(entry => {
    const { review, batchId } = entry;
    const reference = review.targetType === 'reference';
    const item = review.target || (reference ? session.references : session.revisions)?.find(item => item.id === review.targetId);
    const title = item?.title || (reference ? 'Reference' : item ? `Revision ${revisionNumber(item)}` : 'Prototype');
    return { ...entry, title, key: batchId ? `${batchId}:${review.id}:${review.version}` : `current:${review.id}` };
  });
  const signature = JSON.stringify(entries);
  if (signature === renderedHistory) return;
  const section = $('history-panel');
  const previousEntries = new Map([...section.querySelectorAll('.feedback-entry')].map(entry => [entry.dataset.entryKey, entry.dataset.completed === 'true']));
  const animateNew = !!renderedHistory;
  renderedHistory = signature;
  const focusedReview = section.contains(document.activeElement) ? document.activeElement.dataset.entryKey : null;
  const currentEntries = [];
  const appliedEntries = [];
  for (const { review, title, batchId, pending, key } of entries) {
    const entry = text('li', '', 'feedback-entry');
    entry.dataset.reviewId = review.id;
    entry.dataset.entryKey = key;
    entry.dataset.completed = String(!!review.completed);
    const completedNow = review.completed && !previousEntries.get(key);
    const newPrototypeFeedback = review.targetType === 'prototype' && !previousEntries.has(key);
    if (animateNew && !batchId && (completedNow || newPrototypeFeedback)) {
      entry.classList.add('feedback-entry-arriving');
    }
    const button = text('button', '', 'reviewed-item');
    button.dataset.reviewId = review.id;
    button.dataset.entryKey = key;
    const copy = text('span', '', 'item-copy');
    const heading = text('span', '', 'batch-line');
    const titleLabel = text('span', title, 'item-title');
    titleLabel.title = title;
    heading.append(titleLabel);
    if (pending) heading.append(text('span', 'Pending', 'batch-state'));
    copy.append(heading);
    if (review.notes?.trim()) copy.append(text('span', review.notes, 'item-note'));
    if (review.rating) copy.append(text('span', review.rating === 'love' ? 'Liked' : 'Disliked', 'legacy-rating'));
    const crops = [];
    if (review.regions?.length) {
      const attachments = text('span', '', 'item-regions');
      for (const [index, region] of review.regions.entries()) {
        const attachment = text('span', '', 'item-region');
        const crop = document.createElement('img');
        crop.alt = ''; crop.width = 64; crop.height = 48;
        attachment.append(crop, text('span', `${index + 1}. ${region.text || (region.rating === 'love' ? 'Liked' : region.rating === 'dislike' ? 'Disliked' : 'Annotation')}`));
        attachments.append(attachment);
        crops.push([region, crop]);
      }
      copy.append(attachments);
    }
    const thumbnail = document.createElement('img');
    thumbnail.alt = ''; thumbnail.loading = 'lazy'; thumbnail.width = 40; thumbnail.height = 32; thumbnail.className = 'item-thumbnail';
    mediaUrl(review.mediaId).then(url => {
      thumbnail.src = url;
      if (crops.length) {
        const source = new Image();
        source.onload = () => { for (const [region, crop] of crops) crop.src = annotationCrop(region.rect, source); };
        source.src = url;
      }
    }).catch(() => thumbnail.remove());
    button.append(thumbnail, copy);
    button.setAttribute('aria-haspopup', 'dialog');
    button.onclick = () => {
      button.focus({ preventScroll: true });
      openFeedbackPreview(review, title);
    };
    entry.append(button);
    (batchId ? appliedEntries : currentEntries).push(entry);
  }
  $('applied-feedback').hidden = !appliedEntries.length;
  $('reviewed-list').replaceChildren(...currentEntries);
  $('applied-list').replaceChildren(...appliedEntries);
  if (focusedReview) section.querySelector(`button[data-entry-key="${CSS.escape(focusedReview)}"]`)?.focus({ preventScroll: true });
}

async function openFeedbackPreview(review, title) {
  const dialog = $('feedback-preview');
  $('feedback-preview-title').textContent = title;
  const copy = $('feedback-preview-copy');
  copy.replaceChildren();
  if (review.notes?.trim()) copy.append(text('p', review.notes));
  if (review.rating) copy.append(text('p', review.rating === 'love' ? 'Liked' : 'Disliked', 'legacy-rating'));
  if (review.regions?.length) {
    const annotations = document.createElement('ol');
    for (const region of review.regions) {
      const rating = region.rating === 'love' ? 'Liked' : region.rating === 'dislike' ? 'Disliked' : '';
      const entry = text('li', region.text || rating || 'Annotation');
      if (region.text && rating) entry.append(text('p', rating, 'legacy-rating'));
      annotations.append(entry);
    }
    copy.append(annotations);
  }

  const loading = text('p', 'Loading image…', 'quiet-empty');
  loading.setAttribute('role', 'status');
  $('feedback-preview-media').replaceChildren(loading);
  dialog.showModal();
  dialog.scrollTop = 0;

  const image = new Image();
  image.alt = title;
  try {
    image.src = await mediaUrl(review.mediaId);
    await image.decode();
    if (dialog.open && loading.isConnected) loading.replaceWith(image);
  } catch {
    if (dialog.open && loading.isConnected) loading.textContent = 'Image unavailable.';
  }
}

function renderSubmission() {
  if (!session) return;
  const started = session.batches?.some(batch => batch.intent === 'start');
  const pending = (session.reviews || []).filter(review => meaningful(review) && !submittedReview(review));
  const hasUnsaved = !!editingRegion || !!drawing || [...drafts.values()].some(draft => draft.dirty || draft.error || draft.saving);
  $('submit').textContent = submitting ? 'Submitting…' : started ? 'Submit feedback ↗' : 'Start prototyping ↗';
  const hasFeedback = pending.some(review => review.targetType === 'prototype' || review.completed || review.rating);
  $('submit').hidden = !hasFeedback;
  $('submit').disabled = submitting || hasUnsaved || !hasFeedback;
  $('submit').title = `Instruct ${session.agent?.name || 'your agent'} to build a new prototype based on this round of feedback.`;
}

async function submit() {
  if (submitting || $('submit').disabled) return;
  const restoreActionFocus = document.activeElement === $('submit');
  submitting = true;
  renderSubmission();
  renderReview(false);
  showError('submission-error', null);
  let href;
  try {
    for (const draft of drafts.values()) if (!await flushDraft(draft)) throw new Error('Save your latest changes before submitting.');
    const intent = session.batches?.some(batch => batch.intent === 'start') ? 'refine' : 'start';
    const isAntigravity = isMcpApp || session.agent?.harness === 'antigravity';
    const useCodexHandoff = !isAntigravity && session.binding?.draftHandoff === true && session.binding.draftHandoffVerified === true && session.agent?.harness === 'codex' && session.agent.surface === 'desktop';
    const reviewIds = session.reviews.filter(review => meaningful(review) && !submittedReview(review) && (review.targetType !== 'reference' || review.completed || review.rating)).map(review => review.id);
    let batch;
    if (isMcpApp) {
      const result = await callMcpTool('app_submit_batch', { sessionId, intent, reviewIds });
      batch = result.batch;
      if (result.prompt && mcpApp?.getHostCapabilities()?.message) {
        relayedIds.add(batch.id);
        const sent = await mcpApp.sendMessage({ role: 'user', content: [{ type: 'text', text: result.prompt }] }).catch(() => ({ isError: true }));
        if (!sent?.isError) {
          await callMcpTool('app_mark_relayed', { sessionId, id: batch.id }).catch(() => {});
          batch.delivery = { state: 'accepted', route: 'mcp-app' };
        } else {
          relayedIds.delete(batch.id);
        }
      }
    } else {
      const delivery = useCodexHandoff ? 'draft' : isAntigravity ? 'mcp' : undefined;
      batch = await api(`${endpoint()}/batches`, { method: 'POST', body: { intent, reviewIds, ...(delivery ? { delivery } : {}) } });
    }
    reviewChanges++;
    session.batches.push(batch);
    for (const [key, draft] of drafts) {
      if (!submittedReview(draft.value)) continue;
      localStorage.removeItem(`like-that:draft:${sessionId}:${key}`);
      drafts.delete(key);
    }
    setAnnotating(false);
    href = useCodexHandoff ? feedbackHandoff(batch) : null;
    render();
    $('applied-feedback').open = true;
    if (restoreActionFocus) $('applied-feedback').querySelector('summary').focus({ preventScroll: true });
    if (!href && !isAntigravity && batch.delivery?.error) showError('submission-error', batch.delivery.error.message);
  } catch (error) { showError('submission-error', error); }
  submitting = false;
  renderSubmission();
  renderReview(true);
  if (href) location.assign(href);
}

async function saveAndNext() {
  const draft = currentDraft();
  const item = target();
  if (view !== 'reference' || advancing || editingRegion || !draft || !item || !meaningful(draft.value)) return;
  draft.advanceAfterSave = 'next';
  draft.deferSave = false;
  advancing = true;
  try {
    mutateDraft((review) => { review.completed = true; });
    if (!await flushDraft(draft)) return;
    if (view === 'reference' && target()?.id === item.id) {
      draft.advanceAfterSave = false;
      draft.existed = true;
      currentReference = pendingReferences()[0]?.id || null;
      setAnnotating(false);
      render();
    }
  } finally {
    advancing = false;
    renderReview(false);
  }
}

async function skipCurrent() {
  const draft = currentDraft();
  const item = target();
  if (!item || draft?.existed || view !== 'reference' || advancing) return;
  advancing = true;
  renderReview(false);
  try {
    if (!await flushDraft(draft)) return;
    const result = isMcpApp
      ? await callMcpTool('app_skip_reference', { sessionId, referenceId: item.id })
      : await api(`${endpoint()}/references/${encodeURIComponent(item.id)}/skip`, { method: 'POST', body: {} });
    session.skippedReferenceIds = result.skippedReferenceIds;
    updateLocalReview(draft, null);
    localStorage.removeItem(`like-that:draft:${sessionId}:${draft.key}`);
    drafts.delete(draft.key);
    skipped.add(item.id);
    currentReference = pendingReferences()[0]?.id || null;
    setAnnotating(false);
    render();
  } catch (error) { draft.error = error; }
  finally { advancing = false; renderReview(false); }
}

function setAnnotating(value) {
  annotate = value;
  drawing = null;
  $('draft-rectangle').hidden = !editingRegion;
  $('annotate').setAttribute('aria-pressed', String(value));
  $('stage').classList.toggle('annotating', value);
}

function imagePoint(event) {
  const bounds = $('reference-image').getBoundingClientRect();
  return { x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)), y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)) };
}

function drawnRect(start, end) { return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) }; }

function openRegion(region = null, rect = null) {
  const item = target();
  const image = $('reference-image');
  if (!item || image.dataset.mediaId !== item.mediaId || !image.complete || !image.naturalWidth) return;
  const value = region?.rect || rect;
  if (!value) return;
  reviewChanges++;
  editingRegion = { id: region?.id || crypto.randomUUID(), rating: region?.rating || null, existing: !!region, targetKey: reviewKey(), mediaId: item.mediaId, rect: structuredClone(value) };
  setAnnotating(false);
  $('draft-rectangle').hidden = false;
  Object.assign($('draft-rectangle').style, { left: `${value.x * 100}%`, top: `${value.y * 100}%`, width: `${value.width * 100}%`, height: `${value.height * 100}%` });
  $('region-preview').src = annotationCrop(value);
  $('region-text').value = region?.text || '';
  $('region-delete').hidden = !region;
  $('region-dialog-title').textContent = region ? 'Edit annotation' : 'Add annotation';
  renderRegionRating();
  showError('region-error', null);
  $('region-editor').hidden = false;
  renderReview(false);
  $('region-text').focus({ preventScroll: true });
  $('region-editor').scrollIntoView({ block: 'nearest', behavior: 'instant' });
}

function closeAnnotation(restoreFocus = true) {
  editingRegion = null;
  $('region-editor').hidden = true;
  $('draft-rectangle').hidden = true;
  renderReview(false);
  if (restoreFocus && !$('review-controls').hidden) $('annotate').focus({ preventScroll: true });
}

function renderRegionRating() {
  const saving = !!editingRegion?.saving;
  for (const id of ['region-delete', 'annotation-save']) $(id).disabled = saving;
  $('region-text').readOnly = saving;
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  const changes = reviewChanges;
  try {
    const next = isMcpApp
      ? await callMcpTool('app_get_session', sessionId ? { sessionId } : {})
      : await api(endpoint());
    if (changes !== reviewChanges) return;
    const result = next.session || next;
    session = result;
    if (result?.id) sessionId = result.id;
    if (next?.url) browserUrl = next.url;
    updateBrowserButton();
    if (discoveryError && (pendingDiscovery() || pendingReferences().length > 2)) discoveryError = null;
    connection = next.connection || result.connection || connection;
    for (const draft of drafts.values()) {
      if (draft.value.targetType === 'reference' && session.skippedReferenceIds?.includes(draft.value.targetId)) {
        localStorage.removeItem(`like-that:draft:${sessionId}:${draft.key}`);
        drafts.delete(draft.key);
        continue;
      }
      if (draft.dirty || draft.saving || draft.error || editingRegion?.targetKey === draft.key) continue;
      const saved = result.reviews?.find((review) => review.targetId === draft.value.targetId && review.targetType === draft.value.targetType && (review.targetType === 'reference' || review.mediaId === draft.value.mediaId));
      if (submittedReview(saved)) {
        localStorage.removeItem(`like-that:draft:${sessionId}:${draft.key}`);
        drafts.delete(draft.key);
      } else if (saved) { draft.value = structuredClone(saved); draft.persisted = true; }
    }
    render();
    showError('fatal', null);
    if (isMcpApp) await relayPendingFromBrowser();
  } catch (error) {
    if (!session) showError('fatal', error);
    else {
      connection = { ready: false, error: { code: 'SERVICE_UNREACHABLE', message: error.message, recovery: 'Keep this page open. Start the local Like That service from the bound agent, then reconnect.' } };
      showError('fatal', error);
    }
  } finally { refreshing = false; }
}

async function importReferences() {
  const files = [...$('file-input').files];
  if (!files.length || $('import-open').disabled) return;
  for (const id of ['import-open', 'empty-import']) $(id).disabled = true;
  $('import-open').setAttribute('aria-busy', 'true');
  showError('import-error', null);
  try {
    await navigate(async () => {
      let added = [];
      if (isMcpApp) {
        for (const file of files) {
          const base64 = await fileToBase64(file);
          const result = await callMcpTool('app_import_media', { sessionId, base64, filename: file.name });
          added.push(...(result?.references || []));
        }
      } else {
        const media = [];
        for (const file of files) {
          const result = await api('/api/media', { method: 'POST', raw: file, headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) } });
          media.push({ ...(result.media || result), filename: file.name });
        }
        const result = await api(`${endpoint()}/references`, { method: 'POST', body: { items: media.map((item) => ({ mediaId: item.id, title: item.filename, credit: '', rights: 'user-supplied', type: 'image', platform: session.platform })) } });
        added = result.references || result.items || result;
      }
      const firstId = Array.isArray(added) ? added[0]?.id : null;
      if (firstId) currentReference = firstId;
      view = 'reference';
      live = false;
      setAnnotating(false);
      await refresh();
    });
  } catch (error) { showError('import-error', error); }
  finally {
    $('file-input').value = '';
    for (const id of ['import-open', 'empty-import']) $(id).disabled = false;
    $('import-open').removeAttribute('aria-busy');
  }
}

$('zoom-slider').addEventListener('input', event => {
  const slider = event.currentTarget;
  zoomImage(slider.valueAsNumber / 100);
});
$('zoom-label').addEventListener('click', () => zoomImage(imageScale === null ? 1 : null));
$('reference-image').addEventListener('dblclick', () => {
  if (!annotate && !editingRegion) zoomImage(imageScale === null ? 1 : null);
});
$('notes').addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !$('save-next').disabled) {
    event.preventDefault();
    saveAndNext();
  }
});
$('region-text').addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault();
    $('region-form').requestSubmit();
  }
});
$('stage').addEventListener('keydown', event => {
  if (event.target !== $('stage') || event.ctrlKey || event.metaKey || event.altKey) return;
  if (['+', '=', '-', '0'].includes(event.key)) {
    event.preventDefault();
    zoomImage(event.key === '0' ? 1 : (imageScale ?? fittedScale) * (event.key === '-' ? 1 / 1.5 : 1.5));
  }
});
$('stage').addEventListener('pointerdown', event => {
  if (event.pointerType !== 'mouse' || event.button !== 0 || annotate || editingRegion || !$('stage').classList.contains('zoomed') || event.target.closest('button')) return;
  event.preventDefault();
  panning = { x: event.clientX, y: event.clientY, left: $('stage').scrollLeft, top: $('stage').scrollTop, id: event.pointerId };
  $('stage').setPointerCapture(event.pointerId);
  $('stage').classList.add('panning');
});
$('stage').addEventListener('pointermove', event => {
  if (!panning || panning.id !== event.pointerId) return;
  $('stage').scrollLeft = panning.left + panning.x - event.clientX;
  $('stage').scrollTop = panning.top + panning.y - event.clientY;
});
for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) $('stage').addEventListener(name, () => { panning = null; $('stage').classList.remove('panning'); });
$('notes').addEventListener('input', () => mutateDraft((review) => { review.notes = $('notes').value; }));
$('skip').onclick = skipCurrent;
$('inspiration-tab').onclick = () => setView('reference');
$('prototype-tab').onclick = () => setView('prototype');
document.querySelector('.tabs').addEventListener('keydown', (event) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const next = event.key === 'Home' ? 'reference' : event.key === 'End' ? 'prototype' : view === 'reference' ? 'prototype' : 'reference';
  setView(next).then(() => $(next === 'reference' ? 'inspiration-tab' : 'prototype-tab').focus());
});
$('submit').onclick = submit;
$('discover-more').onclick = () => requestInspiration(true);
$('annotate').onclick = () => setAnnotating(!annotate);
$('save-next').onclick = saveAndNext;
$('annotation-close').onclick = () => closeAnnotation();
$('notes').addEventListener('focus', () => setAnnotating(false));
$('revision-select').onchange = () => navigate(() => { currentRevision = $('revision-select').value; currentScreenshot = revision()?.screenshots?.[0]?.mediaId; live = false; setAnnotating(false); render(); });
$('screenshot-select').onchange = () => navigate(() => { currentScreenshot = $('screenshot-select').value; live = false; setAnnotating(false); render(); });
for (const id of ['import-open', 'empty-import']) $(id).onclick = () => {
  if (!session) return;
  showError('import-error', null);
  $('file-input').value = '';
  $('file-input').click();
};
$('file-input').onchange = importReferences;
$('settings-open').onclick = () => {
  if (!session) return;
  $('session-brief').textContent = session.brief;
  $('settings-dialog').showModal();
};
$('region-form').onsubmit = async (event) => {
  event.preventDefault();
  if (!editingRegion || $('annotation-save').disabled) return;
  if (editingRegion.targetKey !== reviewKey() || editingRegion.mediaId !== target()?.mediaId) { showError('region-error', 'The reviewed image changed. Close and select its area again.'); return; }
  const value = $('region-text').value;
  if (!value.trim() && !editingRegion.rating) { showError('region-error', 'Add an annotation note.'); return; }
  const editor = editingRegion;
  const draft = currentDraft();
  const region = { id: editor.id, rect: structuredClone(editor.rect), text: value, rating: editor.rating, mediaId: editor.mediaId };
  editor.saving = true;
  renderRegionRating();
  showError('region-error', null);
  try {
    mutateDraft((review) => { const index = review.regions.findIndex((item) => item.id === region.id); if (index < 0) review.regions.push(region); else review.regions[index] = region; });
    const saved = await flushDraft(draft);
    if (editingRegion === editor) {
      if (saved) closeAnnotation();
      else showError('region-error', draft.error || 'Could not save this annotation. Try again.');
    }
  } finally {
    editor.saving = false;
    if (editingRegion === editor) renderRegionRating();
  }
};
$('region-delete').onclick = async () => {
  if (!editingRegion || editingRegion.saving || editingRegion.targetKey !== reviewKey()) return;
  const editor = editingRegion;
  const draft = currentDraft();
  editor.saving = true;
  renderRegionRating();
  try {
    mutateDraft((review) => { review.regions = review.regions.filter((region) => region.id !== editor.id); });
    const saved = await flushDraft(draft);
    if (editingRegion === editor) {
      if (saved) closeAnnotation();
      else showError('region-error', draft.error || 'Could not delete this annotation. Try again.');
    }
  } finally {
    editor.saving = false;
    if (editingRegion === editor) renderRegionRating();
  }
};
$('stage').addEventListener('pointerdown', (event) => {
  if (!annotate || editingRegion || event.button !== 0 || event.target.closest('button') || $('reference-image').dataset.mediaId !== target()?.mediaId) return;
  event.preventDefault();
  drawing = { start: imagePoint(event), pointerId: event.pointerId };
  $('stage').setPointerCapture(event.pointerId);
});
$('stage').addEventListener('pointermove', (event) => {
  if (!drawing || event.pointerId !== drawing.pointerId) return;
  const rect = drawnRect(drawing.start, imagePoint(event));
  $('draft-rectangle').hidden = false;
  Object.assign($('draft-rectangle').style, { left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` });
});
$('stage').addEventListener('pointerup', (event) => {
  if (!drawing || event.pointerId !== drawing.pointerId) return;
  const rect = drawnRect(drawing.start, imagePoint(event));
  drawing = null;
  $('draft-rectangle').hidden = true;
  const bounds = $('reference-image').getBoundingClientRect();
  if (rect.width * bounds.width >= 5 && rect.height * bounds.height >= 5) openRegion(null, rect);
});
for (const name of ['pointercancel', 'lostpointercapture']) $('stage').addEventListener(name, () => { drawing = null; $('draft-rectangle').hidden = !editingRegion; });
for (const button of document.querySelectorAll('[data-close]')) button.onclick = () => $(button.dataset.close).close();
for (const dialog of document.querySelectorAll('dialog')) dialog.addEventListener('click', (event) => {
  if (event.target !== dialog) return;
  const bounds = dialog.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
});
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
  event.preventDefault();
  if (editingRegion) closeAnnotation();
  else if (imageScale !== null) zoomImage(null);
  setAnnotating(false);
});
new ResizeObserver(fitImage).observe($('stage'));
window.addEventListener('beforeunload', (event) => { if ([...drafts.values()].some((draft) => draft.dirty)) { event.preventDefault(); event.returnValue = ''; } });
$('open-browser').onclick = () => {
  if (mcpApp && browserUrl) mcpApp.openLink({ url: browserUrl }).catch(() => {});
};
window.addEventListener('pagehide', () => { for (const url of mediaUrls.values()) URL.revokeObjectURL(url); mediaUrls.clear(); });

function startPolling() {
  let pollDelay = 2500;
  const schedulePoll = () => setTimeout(async () => {
    if (!document.hidden && !document.querySelector('dialog[open]') && !editingRegion && !drawing && !submitting && !advancing && ![...drafts.values()].some((draft) => (draft.dirty && !draft.deferSave) || draft.saving)) {
      await refresh();
      pollDelay = $('fatal').hidden ? 2500 : Math.min(15000, pollDelay * 1.5);
    }
    schedulePoll();
  }, pollDelay);
  schedulePoll();
}

if (isMcpApp) {
  const { App, applyDocumentTheme, applyHostStyleVariables } = window.__MCP_EXT_APPS__;
  mcpApp = new App({ name: 'Like That', version: '0.1.0' }, {});
  const applyHost = ctx => {
    if (ctx?.theme) applyDocumentTheme?.(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables?.(ctx.styles.variables);
  };
  mcpApp.onhostcontextchanged = applyHost;
  mcpApp.ontoolinput = ({ arguments: args } = {}) => {
    if (args?.sessionId && args.sessionId !== sessionId) sessionId = args.sessionId;
  };
  mcpApp.ontoolresult = (result) => {
    try {
      const payload = parseToolResult(result);
      if (payload?.sessionId) sessionId = payload.sessionId;
      if (payload?.url) browserUrl = payload.url;
      updateBrowserButton();
      refresh();
    } catch {}
  };
  await mcpApp.connect();
  applyHost(mcpApp.getHostContext());
  updateBrowserButton();
  await refresh();
  startPolling();
} else if (!sessionId) {
  showError('fatal', 'Open a review session from your agent.');
  document.querySelector('.workspace').hidden = true;
  document.querySelector('.topbar').hidden = true;
} else {
  await refresh();
  if (session) {
    for (const draft of drafts.values()) if (draft.dirty) flushDraft(draft);
  }
  startPolling();
}
