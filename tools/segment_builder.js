const state = { audio: null, sessionId: null, sourceName: '', sourceHash: '', extension: '', sourceBlob: null, duration: 0, segments: [], references: [], dragStart: null, selectionStart: null, playhead: 0, preview: null, zoom: 1, viewStart: 0, panStart: null, previewSegmentEnd: null, seekId: 0 };
const SELF_REFERENCE_ID = 'self';
const $ = id => document.getElementById(id), canvas = $('wave'), ctx = canvas.getContext('2d');
const draftKey = 'yingmusic-segment-builder-draft';
let pendingDraft = null;
const fmt = value => { const m = Math.floor(value / 60), s = value % 60; return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}` };
function message(text, error = false) { $('status').textContent = text; $('status').className = `status${error ? ' error' : ''}` }
async function hashBuffer(buffer) { return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)), byte => byte.toString(16).padStart(2, '0')).join('') }
// 关闭哈希校验时只按歌曲名匹配进度，方便重新载入同一首歌的编辑版本。
function sourceMatchesDraft(draft, sourceName, sourceHash) { if(!draft) return false; return $('verifyHash').checked ? Boolean(sourceHash) && draft.sourceHash === sourceHash : draft.sourceName === sourceName }
try { pendingDraft = JSON.parse(localStorage.getItem(draftKey) || 'null') } catch { localStorage.removeItem(draftKey) }
const draftAudioKey = 'current';
let draftDbPromise;
function openDraftDb() {
  draftDbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('yingmusic-segment-builder-audio', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('audio');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return draftDbPromise;
}
async function writeDraftAudio(draft, blob) {
  if(!blob) return;
  const db = await openDraftDb();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction('audio', 'readwrite');
    transaction.objectStore('audio').put({ sourceName: draft.sourceName, sourceHash: draft.sourceHash, type: blob.type, data: blob }, draftAudioKey);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}
async function readDraftAudio() {
  const db = await openDraftDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction('audio', 'readonly').objectStore('audio').get(draftAudioKey);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}
async function saveDraft({ announce = true } = {}) {
  const draft = createDraft(true);
  try { localStorage.setItem(draftKey, JSON.stringify(draft)); pendingDraft = draft }
  catch(error) { if(announce) message(`暂存失败：${error.message}`, true); return false }
  try {
    await writeDraftAudio(draft, state.sourceBlob);
    if(announce) message('进度已暂存到此浏览器');
    return true;
  } catch {
    if(announce) message('进度已暂存，但音频未能写入浏览器缓存', true);
    return false;
  }
}
// 分段 ID 只用于文件和 JSONL 关联，按时间顺序重排，避免随机 ID 造成进度错配。
function renumberSegments() {
  state.segments.sort((a, b) => a.start - b.start);
  state.segments.forEach((segment, index) => { segment.id = index + 1 });
}
function segmentById(id) { return state.segments.find(segment => String(segment.id) === String(id)) }
function createDraft(includeSession = false) {
  renumberSegments();
  return {
    version: 3,
    ...(includeSession ? { sessionId: state.sessionId } : {}),
    sourceName: state.sourceName,
    sourceHash: state.sourceHash,
    extension: state.extension,
    duration: state.duration,
    segments: state.segments.map(({ id, start, end, text, referenceId, referenceText }) => ({ id, start, end, text, referenceId, referenceText })),
    references: state.references,
    zoom: state.zoom,
    viewStart: state.viewStart,
    playhead: state.playhead,
    selectionStart: state.selectionStart,
  };
}
// 导出的进度不依赖服务端临时会话，重新载入原音频后按开关规则恢复。
function createPortableDraft() { return createDraft() }
$('draftBtn').onclick = () => saveDraft();
$('exportProgressBtn').onclick = async () => { try { const handle = await window.showSaveFilePicker({ suggestedName: `${state.sourceName.replace(/\.[^.]+$/, '') || 'segment'}_progress.json`, types: [{ description: '分段进度 JSON', accept: { 'application/json': ['.json'] } }] }), writer = await handle.createWritable(); await writer.write(JSON.stringify(createPortableDraft(), null, 2)); await writer.close(); message('进度已导出') } catch(error) { if(error.name !== 'AbortError') message(`导出进度失败：${error.message}`, true) } };
$('importProgressBtn').onclick = () => $('progressFile').click();
$('progressFile').onchange = async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if(!file) return;
  try {
    const draft = JSON.parse(await file.text());
    if(draft.version !== 3 || !Array.isArray(draft.segments) || !Array.isArray(draft.references) || typeof draft.sourceHash !== 'string') throw Error('进度文件格式无效');
    pendingDraft = { ...draft, sessionId: null };
    if(state.audio && sourceMatchesDraft(draft, state.sourceName, state.sourceHash)) {
      showLoadedAudio(draft.sourceName, '', state.preview.src, pendingDraft);
      message('进度已导入并应用');
    } else {
      if(!state.audio) { state.references = draft.references; renderRefs() }
      message(`已导入“${draft.sourceName || '歌曲'}”的进度，请载入对应音频以恢复分段`);
    }
  } catch(error) { message(`导入进度失败：${error.message}`, true) }
};
function resizeCanvas() { if(!state.audio) return; const ratio = devicePixelRatio || 1, rect = canvas.getBoundingClientRect(); canvas.width = rect.width * ratio; canvas.height = rect.height * ratio; ctx.setTransform(ratio, 0, 0, ratio, 0, 0); drawWave() }
function drawWave() { if(!state.audio) return; const w = canvas.clientWidth, h = canvas.clientHeight; if(!w || !h) return; const inset = Math.min(24, w / 12), plotWidth = w - inset * 2, visibleDuration = state.duration / state.zoom, viewEnd = state.viewStart + visibleDuration, data = state.audio.getChannelData(0), sampleRate = state.audio.sampleRate, mid = h / 2; const xAt = time => inset + (time - state.viewStart) / visibleDuration * plotWidth; ctx.clearRect(0, 0, w, h); ctx.fillStyle = '#f7f9f5'; ctx.fillRect(0, 0, w, h); ctx.save(); ctx.beginPath(); ctx.rect(inset, 0, plotWidth, h); ctx.clip(); ctx.strokeStyle = '#b5c69e'; ctx.lineWidth = 1; ctx.beginPath(); for(let x = 0; x < plotWidth; x++) { const from = Math.max(0, Math.floor((state.viewStart + x / plotWidth * visibleDuration) * sampleRate)), to = Math.min(data.length, Math.max(from + 1, Math.ceil((state.viewStart + (x + 1) / plotWidth * visibleDuration) * sampleRate))); let min = 1, max = -1; for(let i = from; i < to; i++) { min = Math.min(min, data[i]); max = Math.max(max, data[i]) } ctx.moveTo(inset + x, mid + min * mid * .82); ctx.lineTo(inset + x, mid + max * mid * .82) } ctx.stroke(); for(const seg of state.segments) { const x1 = xAt(seg.start), x2 = xAt(seg.end); ctx.fillStyle = '#93b67535'; ctx.fillRect(x1, 0, x2 - x1, h); ctx.strokeStyle = '#83a364'; ctx.lineWidth = 1; ctx.strokeRect(x1 + .5, 1, x2 - x1 - 1, h - 2) } if(state.dragStart !== null) { const a = xAt(Math.min(state.dragStart, state.playhead)), b = xAt(Math.max(state.dragStart, state.playhead)); ctx.fillStyle = '#bddb7c60'; ctx.fillRect(a, 0, b - a, h) } if(state.selectionStart !== null) { const sx = xAt(state.selectionStart); ctx.strokeStyle = '#d18a45'; ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx, h); ctx.stroke(); ctx.setLineDash([]) } const px = xAt(state.playhead); ctx.strokeStyle = '#3a5643'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, h); ctx.stroke(); ctx.restore(); ctx.fillStyle = '#dfe5db'; ctx.fillRect(0, 0, inset, h); ctx.fillRect(w - inset, 0, inset, h); $('zoomLevel').textContent = `${state.zoom.toFixed(state.zoom < 2 ? 1 : 0)}×`; $('timeStart').textContent = fmt(state.viewStart); $('durationLabel').textContent = fmt(viewEnd) }
// 粘贴时只清理剪贴板末尾空白，保留选区外已有歌词
function trimPastedTrailingWhitespace(event, element) { const pastedText = event.clipboardData?.getData('text/plain'); if(pastedText === undefined) return; const cleanedText = pastedText.replace(/\s+$/u, ''); if(cleanedText === pastedText) return; event.preventDefault(); element.setRangeText(cleanedText, element.selectionStart, element.selectionEnd, 'end'); element.dispatchEvent(new Event('input', { bubbles: true })) }
function normalizeLyricLine(value, trimEdges = false) { const normalized = value.replace(/\s+/gu, ' '); return trimEdges ? normalized.trim() : normalized }
// 保留片段歌词只允许单行：输入时折叠连续空白，失焦时再清理首尾
function normalizeLyricField(element, trimEdges = false) {
  const raw = element.value, start = element.selectionStart ?? raw.length, end = element.selectionEnd ?? start, collapsed = raw.replace(/\s+/gu, ' '), normalized = trimEdges ? collapsed.trim() : collapsed;
  if(normalized === raw) return;
  const leading = trimEdges ? collapsed.length - collapsed.trimStart().length : 0;
  const mapPosition = position => Math.max(0, Math.min(normalized.length, raw.slice(0, position).replace(/\s+/gu, ' ').length - leading));
  element.value = normalized;
  element.setSelectionRange(mapPosition(start), mapPosition(end));
}
function bindLyricField(element, applyValue) {
  const sync = trimEdges => { normalizeLyricField(element, trimEdges); applyValue(element.value) };
  element.oninput = event => { if(!event.isComposing) sync(false) };
  element.oncompositionend = () => sync(false);
  element.onblur = () => sync(true);
  element.onpaste = event => {
    const pastedText = event.clipboardData?.getData('text/plain');
    if(pastedText === undefined) return;
    const normalizedText = normalizeLyricLine(pastedText, true);
    if(normalizedText === pastedText) return;
    event.preventDefault();
    element.setRangeText(normalizedText, element.selectionStart, element.selectionEnd, 'end');
    element.dispatchEvent(new Event('input', { bubbles: true }));
  };
}
function renderRefs() { $('references').innerHTML = state.references.map(r => `<div class="ref"><div class="ref-top"><span class="hint">参考 #${state.references.indexOf(r) + 1}</span><button class="ghost danger" data-ref-delete="${r.id}">移除</button></div><input data-ref-path="${r.id}" placeholder="参考音频路径，例如 D:\\audio\\ref.wav" value="${escapeHtml(r.path)}"><textarea data-ref-text="${r.id}" placeholder="参考音频对应歌词">${escapeHtml(r.text)}</textarea></div>`).join(''); document.querySelectorAll('[data-ref-path]').forEach(el => el.oninput = () => { const r = state.references.find(x => x.id === el.dataset.refPath); if(r) { r.path = el.value; document.querySelectorAll(`[data-ref="${r.id}"] option`).forEach(option => { if(option.value === r.id) option.textContent = r.path || '未命名参考' }) } }); document.querySelectorAll('[data-ref-text]').forEach(el => { el.oninput = () => { const r = state.references.find(x => x.id === el.dataset.refText); if(r) r.text = el.value }; el.onpaste = event => trimPastedTrailingWhitespace(event, el) }); document.querySelectorAll('[data-ref-delete]').forEach(el => el.onclick = () => { state.references = state.references.filter(r => r.id !== el.dataset.refDelete); state.segments.forEach(s => { if(s.referenceId === el.dataset.refDelete) s.referenceId = '' }); renderRefs(); renderSegments() }); renderSegments() }
function showLoadedAudio(sourceName, sourceType, audioUrl, draft = null) {
  state.sourceName = sourceName;
  state.duration = state.audio.duration;
  state.segments = draft?.segments?.map(segment => ({ referenceText: '', ...segment, referenceId: segment.referenceId || SELF_REFERENCE_ID })) || [];
  renumberSegments();
  state.references = draft?.references || [{ id: 'reference-1', path: '', text: '' }];
  state.zoom = draft?.zoom || 1;
  state.viewStart = draft?.viewStart || 0;
  state.playhead = draft?.playhead || 0;
  state.selectionStart = draft?.selectionStart ?? null;
  state.previewSegmentEnd = null;
  state.preview = $('preview');
  state.preview.src = audioUrl;
  state.preview.load();
  state.preview.ontimeupdate = () => {
    state.playhead = state.preview.currentTime;
    $('now').textContent = fmt(state.playhead);
    if(state.previewSegmentEnd !== null && state.playhead >= state.previewSegmentEnd) {
      state.preview.pause();
      state.preview.currentTime = state.previewSegmentEnd;
      state.playhead = state.previewSegmentEnd;
      state.previewSegmentEnd = null;
      $('playBtn').textContent = '▶';
    }
    drawWave();
  };
  $('drop').style.display = 'none';
  $('song').style.display = 'flex';
  $('songName').textContent = sourceName;
  $('songMeta').textContent = `${fmt(state.duration)} · ${sourceType || '音频文件'}`;
  $('waveWrap').style.display = 'block';
  $('transport').hidden = false;
  renderRefs();
  resizeCanvas();
  $('now').textContent = fmt(state.playhead);
  if(draft) seekPreview(state.playhead).catch(() => { });
}
function renderSegments() {
  const reverseOrder = $('reverseSegments').checked;
  // 倒序只改变展示顺序，不修改 state 中的时间顺序和导出顺序。
  const displaySegments = [...state.segments].sort((a, b) => reverseOrder ? b.start - a.start : a.start - b.start);
  $('segmentCount').textContent = `${state.segments.length} 段`;
  $('editLyricsBtn').disabled = !state.segments.length;
  $('exportBtn').disabled = !state.sessionId || !state.segments.length;
  $('segments').innerHTML = displaySegments.length ? displaySegments.map(s => {
    const referenceId = s.referenceId || SELF_REFERENCE_ID;
    const usesSelf = referenceId === SELF_REFERENCE_ID;
    const label = String(s.id).padStart(2, '0');
    return `<div class="segment"><div><div class="seg-head"><span>片段 ${label}</span><span class="pill">${fmt(s.start)} — ${fmt(s.end)}</span></div><textarea data-text="${s.id}" placeholder="填写该片段的新歌词">${escapeHtml(s.text)}</textarea><div class="segment-ref-row"><select data-ref="${s.id}" aria-label="片段 ${label} 的参考音频"><option value="${SELF_REFERENCE_ID}" ${usesSelf ? 'selected' : ''}>自身片段</option>${state.references.map(r => `<option value="${r.id}" ${r.id === referenceId ? 'selected' : ''}>${escapeHtml(r.path || '未命名参考')}</option>`).join('')}</select><textarea data-segment-ref-text="${s.id}" placeholder="填写该片段原歌词"${usesSelf ? '' : ' hidden'}>${escapeHtml(s.referenceText || '')}</textarea></div></div><div class="seg-tools"><button class="secondary" data-play="${s.id}" aria-label="试听片段 ${label}">▶ 试听</button><button class="ghost danger" data-delete="${s.id}">删除</button></div></div>`;
  }).join('') : '<div class="empty">在波形上拖拽添加分段</div>';
  document.querySelectorAll('[data-text]').forEach(el => {
    bindLyricField(el, value => { const s = segmentById(el.dataset.text); if(s) s.text = value });
  });
  document.querySelectorAll('[data-segment-ref-text]').forEach(el => {
    bindLyricField(el, value => { const s = segmentById(el.dataset.segmentRefText); if(s) s.referenceText = value });
  });
  document.querySelectorAll('[data-ref]').forEach(el => el.onchange = () => {
    const s = segmentById(el.dataset.ref);
    if(!s) return;
    s.referenceId = el.value;
    const field = el.closest('.segment')?.querySelector('[data-segment-ref-text]');
    if(field) field.hidden = el.value !== SELF_REFERENCE_ID;
  });
  document.querySelectorAll('[data-play]').forEach(el => el.onclick = () => playSegment(el.dataset.play));
  document.querySelectorAll('[data-delete]').forEach(el => el.onclick = () => { state.segments = state.segments.filter(s => String(s.id) !== el.dataset.delete); renumberSegments(); renderSegments(); drawWave() }) }
function renderLyricsDialog() {
  const orderedSegments = [...state.segments].sort((a, b) => a.start - b.start);
  const gutterHtml = orderedSegments.map(segment => {
    const usesSelf = (segment.referenceId || SELF_REFERENCE_ID) === SELF_REFERENCE_ID;
    const label = String(segment.id).padStart(2, '0');
    return `<div class="lyric-gutter-row"><strong>片段 ${label}</strong><span class="lyric-gutter-time">${fmt(segment.start)} — ${fmt(segment.end)}</span><span class="reference-state${usesSelf ? '' : ' external'}">${usesSelf ? '自身' : '其他'}</span></div>`;
  }).join('');
  $('lyricsEditorRows').innerHTML = orderedSegments.length ? [
    `<div class="lyric-bulk-gutter lyric-target-gutter" aria-hidden="true">${gutterHtml}</div>`,
    '<textarea class="lyric-bulk-textarea lyric-target-editor" id="lyricsTargetEditor" wrap="off" spellcheck="false" placeholder="目标歌词" aria-label="片段目标歌词"></textarea>',
    '<textarea class="lyric-bulk-textarea lyric-reference-editor" id="lyricsReferenceEditor" wrap="off" spellcheck="false" placeholder="原歌词" aria-label="片段原歌词"></textarea>',
  ].join('') : '<div class="empty">暂无片段</div>';
  if(!orderedSegments.length) return;
  const targetEditor = $('lyricsTargetEditor'), referenceEditor = $('lyricsReferenceEditor');
  // 外部参考不采用片段原歌词：弹窗不回显旧值，但输入仍写回片段数据，切换回自身参考后生效。
  const initialReferenceLines = orderedSegments.map(segment => (segment.referenceId || SELF_REFERENCE_ID) === SELF_REFERENCE_ID ? segment.referenceText || '' : '');
  targetEditor.value = orderedSegments.map(segment => segment.text || '').join('\n');
  referenceEditor.value = initialReferenceLines.join('\n');
  const updateLineCounts = () => {
    const targetLines = targetEditor.value.split(/\r?\n/).length, referenceLines = referenceEditor.value.split(/\r?\n/).length;
    $('lyricsDialogCount').textContent = `${orderedSegments.length} 段 · 目标 ${targetLines} 行 · 原词 ${referenceLines} 行`;
    $('lyricsDialogCount').classList.toggle('warning', targetLines !== orderedSegments.length || referenceLines !== orderedSegments.length);
  };
  targetEditor.oninput = () => {
    const lines = targetEditor.value.split(/\r?\n/);
    orderedSegments.forEach((segment, index) => {
      const text = lines[index] ?? '';
      segment.text = text;
      const inlineField = document.querySelector(`[data-text="${segment.id}"]`);
      if(inlineField) inlineField.value = text;
    });
    updateLineCounts();
  };
  referenceEditor.oninput = () => {
    const lines = referenceEditor.value.split(/\r?\n/);
    orderedSegments.forEach((segment, index) => {
      const usesSelf = (segment.referenceId || SELF_REFERENCE_ID) === SELF_REFERENCE_ID;
      const referenceText = lines[index] ?? '';
      // 外部参考行初始为空；只有用户改动过该行才写回，避免空行覆盖原有的自身参考歌词。
      if(!usesSelf && referenceText === initialReferenceLines[index]) return;
      initialReferenceLines[index] = referenceText;
      segment.referenceText = referenceText;
      const inlineField = document.querySelector(`[data-segment-ref-text="${segment.id}"]`);
      if(inlineField) inlineField.value = referenceText;
    });
    updateLineCounts();
  };
  updateLineCounts();
}
function openLyricsDialog() {
  if(!state.segments.length) return;
  renderLyricsDialog();
  const dialog = $('lyricsDialog');
  if(!dialog.open) dialog.showModal();
  document.body.classList.add('modal-open');
}
function closeLyricsDialog() {
  const dialog = $('lyricsDialog');
  if(dialog.open) dialog.close();
}
function escapeHtml(value) { return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])) }
// 导出始终按原音频开始时间升序，页面倒序展示不影响文件编号和 JSONL 顺序。
$('exportBtn').onclick = async () => {
  try {
    const directory = await window.showDirectoryPicker({ mode: 'readwrite' });
    const base = state.sourceName.replace(/\.[^.]+$/, '');
    const exportDir = await directory.getDirectoryHandle(`${base}-segments`, { create: true });
    message('正在切片并写入导出目录…');
    const records = [], sortedSegments = [...state.segments].sort((a, b) => a.start - b.start);
    state.segments = sortedSegments;
    renumberSegments();
    const plans = sortedSegments.map((segment, index) => {
      const id = index + 1, label = String(id).padStart(2, '0'), targetText = segment.text.trim();
      if(!targetText) throw Error(`片段 ${label} 尚未填写目标歌词`);
      const referenceId = segment.referenceId || SELF_REFERENCE_ID;
      if(referenceId === SELF_REFERENCE_ID) {
        const referenceText = (segment.referenceText || '').trim();
        if(!referenceText) throw Error(`片段 ${label} 使用自身参考时需填写原歌词`);
        return { segment, id, targetText, referencePath: null, referenceText };
      }
      const reference = state.references.find(item => item.id === referenceId);
      const referencePath = reference?.path.trim(), referenceText = reference?.text.trim();
      if(!referencePath || !referenceText) throw Error(`片段 ${label} 选择的参考音频需填写路径和歌词`);
      return { segment, id, targetText, referencePath, referenceText };
    });
    for (const plan of plans) {
      const { segment, id } = plan;
      const cut = await fetch('/api/cut', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: state.sessionId, start: segment.start, end: segment.end }) });
      if(!cut.ok) { const error = await cut.json(); throw Error(error.error || '音频切片失败') }
      const filename = `${id}${state.extension}`, fileHandle = await exportDir.getFileHandle(filename, { create: true }), writer = await fileHandle.createWritable();
      await writer.write(await cut.blob());
      await writer.close();
      // 自身参考直接使用刚切出的片段文件，参考歌词取片段原歌词。
      records.push({ id, melody_ref_path: filename, timbre_ref_path: plan.referencePath ?? filename, timbre_ref_text: plan.referenceText, gen_text: plan.targetText });
    }
    await writeTextFile(exportDir, `${base}_inference.jsonl`, records.map(row => JSON.stringify(row)).join('\n') + '\n');
    await writeBlobFile(exportDir, `${base}_progress.json`, new Blob([JSON.stringify(createPortableDraft(), null, 2)], { type: 'application/json;charset=utf-8' }));
    message(`已导出 ${records.length} 段、JSONL 和进度文件到 ${base}-segments`);
  } catch(e) { if(e.name === 'AbortError') return; message(`导出失败：${e.message}`, true) }
};
$('importBtn').onclick = async () => {
  try {
    const directory = await window.showDirectoryPicker();
    const names = [];
    for await(const entry of directory.values()) if(entry.kind === 'file' && entry.name.endsWith('_inference.jsonl')) names.push(entry.name);
    if(!names.length) throw Error('所选目录没有 *_inference.jsonl');
    const jsonlName = names.length === 1 ? names[0] : prompt(`输入要导入的 JSONL 文件名\n${names.join('\n')}`);
    if(!names.includes(jsonlName)) return;
    const rows = await readJsonl(await directory.getFileHandle(jsonlName).then(handle => handle.getFile()));
    const progressName = jsonlName.replace(/_inference\.jsonl$/, '_progress.json');
    const progress = JSON.parse(await directory.getFileHandle(progressName).then(handle => handle.getFile()).then(file => file.text()));
    if(!Array.isArray(progress.segments) || !Number.isFinite(progress.duration)) throw Error('进度文件格式无效');
    const segmentsById = new Map(progress.segments.map(segment => [String(segment.id), segment]));
    const form = new FormData(), chunks = [];
    for(const row of rows) {
      const id = String(row.id), segment = segmentsById.get(id);
      if(!segment) throw Error(`进度文件缺少片段 ${row.id}`);
      const outputName = `${id}_out`, names = [];
      for await(const entry of directory.values()) if(entry.kind === 'file' && entry.name.startsWith(`${outputName}.`) && /\.(wav|flac|mp3|m4a|ogg|opus|aac|aiff)$/i.test(entry.name)) names.push(entry.name);
      if(!names.length) throw Error(`未找到推理结果 ${outputName}.*`);
      const audio = await directory.getFileHandle(names[0]).then(handle => handle.getFile());
      form.append(id, audio, audio.name);
      chunks.push({ id, start: segment.start, end: segment.end, song_duration: progress.duration });
    }
    form.append('timeline', JSON.stringify(chunks));
    message(`正在拼接 ${rows.length} 个推理结果…`);
    const response = await fetch('/api/stitch', { method: 'POST', body: form });
    if(!response.ok) { const error = await response.json(); throw Error(error.error || '拼接失败') }
    const base = jsonlName.replace(/_inference\.jsonl$/, '').replace(/\.jsonl$/, '');
    await writeBlobFile(directory, `${base}_stitched.flac`, await response.blob());
    message(`已拼接 ${rows.length} 个推理片段，静音填充未覆盖区间`);
  } catch(e) { if(e.name === 'AbortError') return; message(`拼接失败：${e.message}`, true) }
};
async function loadFile(file) {
  if(!file) return;
  const previousSessionId = state.sessionId;
  try {
    message('正在读取音频…');
    const buffer = await file.arrayBuffer();
    // 关闭哈希校验时不计算 SHA-256，进度恢复只比较歌曲名。
    const sourceHash = $('verifyHash').checked ? await hashBuffer(buffer) : '';
    state.audio = await new AudioContext().decodeAudioData(buffer.slice(0));
    const form = new FormData();
    form.append('audio', file);
    const response = await fetch('/api/audio', { method: 'POST', body: form });
    const result = await response.json();
    if(result.error) throw Error(result.error);
    state.sessionId = result.sessionId;
    state.extension = result.extension || `.${file.name.split('.').pop().toLowerCase()}`;
    state.sourceHash = sourceHash;
    state.sourceBlob = file;
    const restoreDraft = sourceMatchesDraft(pendingDraft, file.name, sourceHash);
    showLoadedAudio(file.name, file.type, result.url, restoreDraft ? pendingDraft : null);
    if(previousSessionId && previousSessionId !== result.sessionId) fetch(`/api/audio/${encodeURIComponent(previousSessionId)}`, { method: 'DELETE' }).catch(() => {});
    if(restoreDraft) saveDraft({ announce: false });
    message(restoreDraft ? '已恢复暂存进度' : '拖拽选择片段，点击定位，滚轮缩放，右键拖动波形');
  } catch(e) { message(`音频载入失败：${e.message}`, true) }
}
async function restoreDraftAudio() {
  const draft = pendingDraft;
  if(!draft?.sourceName) return;
  if(draft.sessionId && draft.extension) {
    try {
      const audioUrl = `/api/audio/${encodeURIComponent(draft.sessionId)}?extension=${encodeURIComponent(draft.extension)}`, response = await fetch(audioUrl);
      if(response.ok) {
        const buffer = await response.arrayBuffer(), sourceType = response.headers.get('Content-Type') || '';
        state.audio = await new AudioContext().decodeAudioData(buffer.slice(0));
        state.sessionId = draft.sessionId;
        state.sourceHash = draft.sourceHash || '';
        state.extension = draft.extension;
        state.sourceBlob = new Blob([buffer], { type: sourceType });
        showLoadedAudio(draft.sourceName, sourceType, audioUrl, draft);
        writeDraftAudio(draft, state.sourceBlob).catch(() => {});
        message('已从暂存恢复音频和分段进度');
        return;
      }
    } catch { }
  }
  try {
    const cached = await readDraftAudio();
    if(!cached?.data || !sourceMatchesDraft(draft, cached.sourceName, cached.sourceHash || '')) throw Error('浏览器中没有对应音频缓存');
    const file = new File([cached.data], draft.sourceName, { type: cached.type || 'application/octet-stream' });
    const form = new FormData();
    form.append('audio', file);
    const response = await fetch('/api/audio', { method: 'POST', body: form }), result = await response.json();
    if(!response.ok || result.error) throw Error(result.error || '重新载入缓存音频失败');
    const buffer = await cached.data.arrayBuffer();
    state.audio = await new AudioContext().decodeAudioData(buffer.slice(0));
    state.sessionId = result.sessionId;
    state.sourceHash = $('verifyHash').checked ? cached.sourceHash || '' : '';
    state.extension = result.extension;
    state.sourceBlob = cached.data;
    pendingDraft = { ...draft, sessionId: result.sessionId, extension: result.extension, sourceHash: state.sourceHash };
    try { localStorage.setItem(draftKey, JSON.stringify(pendingDraft)) } catch { }
    showLoadedAudio(draft.sourceName, cached.type || '', result.url, pendingDraft);
    message('已从浏览器缓存恢复音频和分段进度');
    return;
  } catch { }
  // 本地也没有音频缓存时保留分段，重新选择对应歌曲即可恢复并补建浏览器缓存。
  pendingDraft = { ...draft, sessionId: null };
  try { localStorage.setItem(draftKey, JSON.stringify(pendingDraft)) } catch { }
  state.references = pendingDraft.references;
  renderRefs();
  message(`检测到歌曲“${pendingDraft.sourceName}”的暂存进度，请重新载入该音频以恢复分段`);
}
$('file').onchange = e => loadFile(e.target.files[0]); $('changeAudioBtn').onclick = () => { $('file').value = ''; $('file').click() }; $('drop').ondragover = e => { e.preventDefault(); $('drop').classList.add('drag') }; $('drop').ondragleave = () => $('drop').classList.remove('drag'); $('drop').ondrop = e => { e.preventDefault(); $('drop').classList.remove('drag'); loadFile(e.dataTransfer.files[0]) };
function timeAt(e) { const rect = canvas.getBoundingClientRect(), inset = Math.min(24, rect.width / 12), plotWidth = rect.width - inset * 2, position = Math.max(0, Math.min(1, (e.clientX - rect.left - inset) / plotWidth)); return Math.max(0, Math.min(state.duration, state.viewStart + position * state.duration / state.zoom)) }
// 缩放时保持鼠标所在的时间点位置不变，方便精确定位
function setZoom(zoom, anchorTime = state.viewStart + state.duration / state.zoom / 2) { const nextZoom = Math.max(1, Math.min(64, zoom)), anchorPosition = (anchorTime - state.viewStart) / (state.duration / state.zoom); state.zoom = nextZoom; state.viewStart = anchorTime - anchorPosition * (state.duration / nextZoom); state.viewStart = Math.max(0, Math.min(state.duration - state.duration / nextZoom, state.viewStart)); drawWave() }
function waitForMediaMetadata() { if(state.preview.readyState >= HTMLMediaElement.HAVE_METADATA) return Promise.resolve(); return new Promise((resolve, reject) => { const cleanup = () => { state.preview.removeEventListener('loadedmetadata', loaded); state.preview.removeEventListener('error', failed) }, loaded = () => { cleanup(); resolve() }, failed = () => { cleanup(); reject(new Error('音频播放器载入失败')) }; state.preview.addEventListener('loadedmetadata', loaded, { once: true }); state.preview.addEventListener('error', failed, { once: true }) }) }
async function seekPreview(time) { const seekId = ++state.seekId; await waitForMediaMetadata(); if(seekId !== state.seekId) return false; const target = Math.max(0, Math.min(time, Number.isFinite(state.preview.duration) ? state.preview.duration : state.duration)); if(Math.abs(state.preview.currentTime - target) < .02) return true; return new Promise((resolve, reject) => { let timeout; const cleanup = () => { clearTimeout(timeout); state.preview.removeEventListener('seeked', finished); state.preview.removeEventListener('error', failed) }, finished = () => { if(seekId !== state.seekId) { cleanup(); resolve(false); return } if(Math.abs(state.preview.currentTime - target) < .05) { cleanup(); resolve(true) } }, failed = () => { cleanup(); reject(new Error('音频定位失败')) }; timeout = setTimeout(() => { cleanup(); if(seekId !== state.seekId) resolve(false); else reject(new Error('播放器未能跳转到指定位置')) }, 5000); state.preview.addEventListener('seeked', finished); state.preview.addEventListener('error', failed, { once: true }); state.preview.currentTime = target; if(!state.preview.seeking) finished() }) }
async function playSegment(id) { const segment = segmentById(id); if(!segment || !state.preview) return; state.preview.pause(); state.previewSegmentEnd = segment.end; state.playhead = segment.start; $('now').textContent = fmt(segment.start); drawWave(); try { if(!await seekPreview(segment.start)) return; await state.preview.play(); $('playBtn').textContent = 'Ⅱ' } catch(error) { state.previewSegmentEnd = null; message(`片段播放失败：${error.message}`, true) } }
canvas.oncontextmenu = e => e.preventDefault(); canvas.onpointerdown = e => { if(!state.audio) return; canvas.setPointerCapture(e.pointerId); if(e.button === 2) { state.panStart = { x: e.clientX, viewStart: state.viewStart }; return } if(e.button !== 0) return; state.dragStart = timeAt(e); state.playhead = state.dragStart; drawWave() }; canvas.onpointermove = e => { if(!state.audio) return; if(state.panStart) { const rect = canvas.getBoundingClientRect(), inset = Math.min(24, rect.width / 12), plotWidth = rect.width - inset * 2, visibleDuration = state.duration / state.zoom; state.viewStart = Math.max(0, Math.min(state.duration - visibleDuration, state.panStart.viewStart - (e.clientX - state.panStart.x) / plotWidth * visibleDuration)); drawWave(); return } if(state.dragStart !== null) { state.playhead = timeAt(e); drawWave() } }; canvas.onpointerup = e => { if(state.panStart) { state.panStart = null; return } if(state.dragStart === null) return; const pointerEnd = timeAt(e), start = Math.min(state.dragStart, pointerEnd), end = Math.max(state.dragStart, pointerEnd); state.dragStart = null; if(end - start < .12) { state.playhead = pointerEnd; state.previewSegmentEnd = null; $('now').textContent = fmt(pointerEnd); seekPreview(pointerEnd).catch(error => message(`播放器跳转失败：${error.message}`, true)) } else if(end - start > .01) { state.segments.push({ id: state.segments.length + 1, start, end, text: '', referenceId: SELF_REFERENCE_ID, referenceText: '' }); renumberSegments(); renderSegments(); message(`已添加 ${fmt(start)} 至 ${fmt(end)}`) } drawWave() }; canvas.onpointercancel = () => { state.dragStart = null; state.panStart = null; drawWave() }; canvas.onwheel = e => { if(!state.audio) return; e.preventDefault(); setZoom(state.zoom * (e.deltaY < 0 ? 1.25 : 1 / 1.25), timeAt(e)) };
$('zoomIn').onclick = () => setZoom(state.zoom * 1.5); $('zoomOut').onclick = () => setZoom(state.zoom / 1.5); $('zoomReset').onclick = () => { state.zoom = 1; state.viewStart = 0; drawWave() };
$('playBtn').onclick = () => { if(!state.preview) return; if(state.preview.paused) { state.previewSegmentEnd = null; state.preview.play().then(() => $('playBtn').textContent = 'Ⅱ').catch(() => message('预览播放失败，请检查音频格式', true)) } else { state.previewSegmentEnd = null; state.preview.pause(); $('playBtn').textContent = '▶' } };
// 输入控件和按钮保留空格键的默认输入、点击行为
document.addEventListener('keydown', event => { if(event.code !== 'Space' || event.repeat || !state.preview) return; if(event.target instanceof Element && event.target.closest('input, textarea, select, button, a, [contenteditable="true"]')) return; event.preventDefault(); $('playBtn').click() });
$('markStart').onclick = () => { state.selectionStart = state.playhead; drawWave(); message(`已标记起点 ${fmt(state.playhead)}，定位到终点后继续`) };
$('markEnd').onclick = () => { if(state.selectionStart === null) { message('请先标记片段起点', true); return } const start = Math.min(state.selectionStart, state.playhead), end = Math.max(state.selectionStart, state.playhead); if(end - start < .01) { message('片段长度需要大于 0.01 秒', true); return } state.segments.push({ id: state.segments.length + 1, start, end, text: '', referenceId: SELF_REFERENCE_ID, referenceText: '' }); renumberSegments(); state.selectionStart = null; renderSegments(); drawWave(); message(`已添加 ${fmt(start)} 至 ${fmt(end)}`) };
$('addRef').onclick = () => { state.references.push({ id: `reference-${crypto.randomUUID()}`, path: '', text: '' }); renderRefs() };
$('toggleReferences').onclick = () => { const toggle = $('toggleReferences'), content = $('referencesContent'), expanded = toggle.getAttribute('aria-expanded') === 'true'; toggle.setAttribute('aria-expanded', String(!expanded)); toggle.setAttribute('aria-label', expanded ? '展开参考片段' : '收起参考片段'); toggle.textContent = expanded ? '⌄' : '⌃'; content.hidden = expanded };
$('editLyricsBtn').onclick = openLyricsDialog;
$('closeLyricsDialogBtn').onclick = closeLyricsDialog;
$('doneLyricsBtn').onclick = closeLyricsDialog;
$('lyricsDialog').addEventListener('click', event => { if(event.target === event.currentTarget) closeLyricsDialog() });
$('lyricsDialog').addEventListener('close', () => { document.body.classList.remove('modal-open'); renderSegments() });
$('reverseSegments').onchange = renderSegments;
// 目录授权保留在浏览器端，服务端只通过 HTTP 收发音频数据
async function writeTextFile(directory, name, text) { await writeBlobFile(directory, name, new Blob([text], { type: 'application/jsonl;charset=utf-8' })) }
async function writeBlobFile(directory, name, blob) { const handle = await directory.getFileHandle(name, { create: true }), writer = await handle.createWritable(); await writer.write(blob); await writer.close() }
async function readJsonl(file) { return (await file.text()).split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)) }
new ResizeObserver(resizeCanvas).observe(canvas); state.references = pendingDraft?.references || [{ id: 'reference-1', path: '', text: '' }]; renderRefs(); if(pendingDraft?.sourceName) restoreDraftAudio();
