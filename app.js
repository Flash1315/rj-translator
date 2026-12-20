import qrcode from './lib/qrcode.mjs';

const $ = (id) => document.getElementById(id);
const now = () => performance.now();
const LANG = { en: { name: 'English', bcp: 'en-US', whisper: 'en' }, ru: { name: 'Русский', bcp: 'ru-RU', whisper: 'ru' } };
const TTS_MODELS = { en: 'Xenova/mms-tts-eng', ru: 'Xenova/mms-tts-rus' };
const MT_MODELS = {
  opus: { en: 'Xenova/opus-mt-en-ru', ru: 'Xenova/opus-mt-ru-en' },
  nllb: { en: 'Xenova/nllb-200-distilled-600M', ru: 'Xenova/nllb-200-distilled-600M' },
};

// ---------- настройки ----------
const S_KEYS = ['myLang', 'mode', 'audioMode', 'engine', 'whisperModel', 'compute', 'mtModel', 'voice', 'silence', 'sens', 'rate', 'micSel'];
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const cfg = {};
function loadCfg() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('rjt-cfg') || '{}'); } catch {}
  // iPhone: по умолчанию лёгкий режим (у Safari жёсткий лимит памяти)
  if (IS_IOS && !saved._iosDefaults) { saved.whisperModel = 'onnx-community/whisper-tiny'; saved.compute = 'wasm'; saved._iosDefaults = 1; }
  // прошлая загрузка оборвалась (вкладка упала) — понижаем настройки
  try {
    if (localStorage.getItem('rjt-loading')) {
      localStorage.removeItem('rjt-loading'); localStorage.removeItem('rjt-loaded');
      const st = localStorage.getItem('rjt-stage') || '';
      crashNote = `Прошлая загрузка моделей оборвалась на этапе «${st ? stageName(st) : 'до начала'}» (скорее всего, не хватило памяти). Включил облегчённый режим: Whisper tiny, процессор, перевод Opus-MT.`;
      saved.whisperModel = 'onnx-community/whisper-tiny'; saved.compute = 'wasm'; saved.mtModel = 'opus';
    }
  } catch {}
  cfg._iosDefaults = saved._iosDefaults;
  for (const k of S_KEYS) {
    const el = $(k);
    if (saved[k] != null && (!el.options || [...el.options].some(o => o.value === saved[k]))) el.value = saved[k];
    cfg[k] = el.value;
    el.addEventListener('change', () => { cfg[k] = el.value; saveCfg(); onCfg(k); });
    el.addEventListener('input', () => { cfg[k] = el.value; showVals(); });
  }
  showVals();
}
let crashNote = '';
const STAGES = { load: 'скачивание и запуск модели', warmup: 'пробный прогон' };
function stageName(s) {
  const [what, dev, st] = s.split(':');
  return ({ asr: 'распознавание', mt: 'перевод', tts: 'голос' }[what] || what) + (st ? ` (${dev === 'webgpu' ? 'видеокарта' : 'процессор'})` : '') + ' — ' + (STAGES[st || dev] || s);
}
function saveCfg() { try { localStorage.setItem('rjt-cfg', JSON.stringify(cfg)); } catch {} }
function showVals() {
  $('silVal').textContent = cfg.silence; $('sensVal').textContent = cfg.sens; $('rateVal').textContent = cfg.rate;
}
const other = (l) => (l === 'en' ? 'ru' : 'en');
function onCfg(k) {
  showVals();
  $('pairCard').hidden = cfg.mode !== 'pair';
  if (['myLang', 'engine', 'whisperModel', 'mtModel', 'compute', 'mode', 'voice'].includes(k)) { ready.asr = ready.mt = ready.tts = false; renderChecks(); }
  if (k === 'micSel' && micStream) openMic();
}

// ---------- сеть ----------
function netStatus() {
  const on = navigator.onLine;
  $('net').textContent = on ? 'онлайн' : 'офлайн';
  $('net').className = 'pill ' + (on ? 'ok' : '');
  worker.postMessage({ type: 'online', online: on });
}

// ---------- worker ----------
const worker = new Worker('./worker.js', { type: 'module' });
const pending = new Map();
let reqId = 0;
const ready = { asr: false, mt: false, tts: false, asrInfo: null, mtInfo: null, ttsInfo: null, sys: null, voice: null };
const dlFiles = new Map();
worker.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'stage') { try { localStorage.setItem('rjt-stage', m.stage); } catch {} setLoad('Этап: ' + stageName(m.stage)); return; }
  if (m.type === 'progress') {
    if (m.total) dlFiles.set(m.what + m.file, [m.loaded, m.total]);
    let a = 0, b = 0; for (const [x, y] of dlFiles.values()) { a += x; b += y; }
    $('dl').style.width = (b ? (100 * a / b) : 0) + '%';
    setLoad(`Загрузка: ${(a / 1e6).toFixed(0)} / ${(b / 1e6).toFixed(0)} МБ`);
  } else if (m.type === 'ready') {
    ready[m.what] = true; ready[m.what + 'Info'] = m.info; renderChecks();
    pending.get('load-' + m.what)?.res(m.info); pending.delete('load-' + m.what);
  } else if (m.type === 'asrResult' || m.type === 'mtResult' || m.type === 'ttsResult') {
    pending.get(m.id)?.res(m); pending.delete(m.id);
  } else if (m.type === 'error') {
    const key = m.id ?? ('load-' + ({ loadAsr: 'asr', loadMt: 'mt', loadTts: 'tts' }[m.what] || m.what));
    const p = pending.get(key);
    if (p) { p.rej(new Error(m.message)); pending.delete(key); } else note('Ошибка: ' + m.message);
  }
};
function call(msg, transfer) {
  const id = ++reqId;
  return new Promise((res, rej) => { pending.set(id, { res, rej }); worker.postMessage({ ...msg, id }, transfer || []); });
}
function load(what, msg) {
  return new Promise((res, rej) => { pending.set('load-' + what, { res, rej }); worker.postMessage(msg); });
}

// ---------- проверки ----------
function renderChecks() {
  const my = cfg.myLang, to = other(my);
  const li = [];
  li.push(`<li id="loadStatus">${esc(loadText)}</li>`);
  li.push(`<li>${micStream ? '✅' : '⬜'} Микрофон${micStream ? ': ' + esc(micStream.getAudioTracks()[0]?.label || 'включён') : ''}</li>`);
  if (cfg.engine === 'whisper') {
    li.push(`<li>${ready.asr ? '✅' : '⬜'} Распознавание Whisper (${LANG[my].name})${ready.asrInfo ? ` — ${ready.asrInfo.device}, прогрев ${ready.asrInfo.warm} мс` : ''}</li>`);
  } else {
    li.push(`<li>${ready.sys === 'available' ? '✅' : (SR ? '⚠️' : '⬜')} Системное распознавание (${LANG[my].name}): ${esc(ready.sys || 'не проверено')}</li>`);
  }
  li.push(`<li>${ready.mt ? '✅' : '⬜'} Перевод ${my.toUpperCase()}→${to.toUpperCase()}${ready.mtInfo ? ` — прогрев ${ready.mtInfo.warm} мс` : ''}</li>`);
  const hear = hearLang();
  if (cfg.voice === 'mms') {
    li.push(`<li>${ready.tts ? '✅' : '⬜'} Голос ${LANG[hear].name} (встроенная модель)${ready.ttsInfo ? ` — прогрев ${ready.ttsInfo.warm} мс` : ''}</li>`);
  } else {
    const v = pickVoice(hear);
    li.push(`<li>${v ? '✅' : '⚠️'} Системный голос ${LANG[hear].name}: ${v ? esc(v.name) + (v.localService ? ' (на устройстве)' : ' (может требовать интернет)') : 'не найден'}</li>`);
  }
  li.push(`<li class="hint">Хранилище: ${persistInfo}</li>`);
  $('checks').innerHTML = li.join('');
}
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let persistInfo = '—', loadText = '';
function setLoad(t) { loadText = t; const el = $('loadStatus'); if (el) el.textContent = t; }

async function loadModels() {
  $('loadBtn').disabled = true; dlFiles.clear(); $('dl').style.width = '0';
  const my = cfg.myLang, to = other(my);
  try { localStorage.setItem('rjt-loading', '1'); localStorage.removeItem('rjt-stage'); } catch {}
  try {
    try { if (navigator.storage?.persist) persistInfo = (await navigator.storage.persist()) ? 'закреплено' : 'может очищаться браузером'; } catch {}
    try { const e = await navigator.storage?.estimate?.(); if (e) persistInfo += `, занято ${(e.usage / 1e6).toFixed(0)} МБ`; } catch {}
    initVoices();
    if (cfg.engine === 'whisper') {
      await load('asr', { type: 'loadAsr', model: cfg.whisperModel, device: cfg.compute || 'auto' });
    } else {
      await checkSystemAsr(true);
    }
    const mtModel = MT_MODELS[cfg.mtModel][my];
    try {
      await load('mt', { type: 'loadMt', model: mtModel, from: my, to });
    } catch (e) {
      if (cfg.mtModel === 'opus') {
        note('Opus-MT не загрузилась (' + e.message + '), пробую NLLB…');
        await load('mt', { type: 'loadMt', model: MT_MODELS.nllb[my], from: my, to });
      } else throw e;
    }
    if (cfg.voice === 'mms') await load('tts', { type: 'loadTts', model: TTS_MODELS[hearLang()] });
    setLoad('Модели готовы ✓');
    try { localStorage.setItem('rjt-loaded', '1'); } catch {}
  } catch (e) {
    setLoad('Ошибка загрузки: ' + e.message + (navigator.onLine ? '' : ' (нет интернета, а моделей нет в кэше)'));
  } finally { try { localStorage.removeItem('rjt-loading'); } catch {} $('loadBtn').disabled = false; renderChecks(); }
}

// ---------- голос (TTS) ----------
// на каком языке этот телефон озвучивает: в паре — свой язык (переводы от собеседника), один телефон — перевод своей речи
function hearLang() { return cfg.mode === 'solo' ? other(cfg.myLang) : cfg.myLang; }
let voices = [];
function initVoices() {
  try {
    voices = speechSynthesis.getVoices();
    speechSynthesis.onvoiceschanged = () => { voices = speechSynthesis.getVoices(); renderChecks(); };
  } catch {}
}
function pickVoice(lang) {
  const list = voices.filter(v => v.lang?.toLowerCase().replace('_', '-').startsWith(lang));
  return list.find(v => v.localService && v.default) || list.find(v => v.localService) || list[0] || null;
}
let ttsActive = false, ttsCount = 0, peerTts = false, muteUntil = 0;
function ttsBegin() { ttsCount++; ttsActive = true; sendPeer({ type: 'tts', on: true }); updateState(); }
function ttsEnd() {
  ttsCount = Math.max(0, ttsCount - 1); ttsActive = ttsCount > 0;
  if (!ttsActive) { muteUntil = now() + 300; sendPeer({ type: 'tts', on: false }); }
  updateState();
}
function ensureCtx() {
  if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
  if (actx.state !== 'running') actx.resume().catch(() => {});
  return actx;
}
// очередь воспроизведения встроенного голоса
let playChain = Promise.resolve();
function speak(text, lang) {
  if (cfg.voice === 'mms' && ready.tts) return speakMms(text);
  return speakSystem(text, lang);
}
function speakMms(text) {
  ttsBegin();
  const t0 = now();
  const synth = call({ type: 'tts', text });
  const p = playChain.then(async () => {
    let started = null;
    try {
      const r = await synth;
      const ctx = ensureCtx();
      const iosPause = IS_IOS && cfg.audioMode === 'speaker' && micStream;
      if (iosPause) closeMic(); // iPhone: отпускаем микрофон, чтобы звук шёл в громкий динамик
      const buf = ctx.createBuffer(1, r.audio.length, r.sr);
      buf.copyToChannel(r.audio, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf; src.playbackRate.value = +cfg.rate;
      src.connect(ctx.destination);
      await new Promise((res) => { src.onended = res; src.start(); started = now(); setTimeout(res, buf.duration * 1000 / +cfg.rate + 1500); });
      if (iosPause && running && cfg.engine === 'whisper') await openMic();
    } catch (e) { note('Голос: ' + e.message); }
    ttsEnd();
    return started ? Math.round(started - t0) : null;
  });
  playChain = p.catch(() => {});
  return p;
}
function speakSystem(text, lang) {
  ttsBegin();
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = LANG[lang].bcp;
    const v = pickVoice(lang); if (v) u.voice = v;
    u.rate = +cfg.rate;
    const t0 = now(); let started = 0, done = false, errCode = '';
    const fin = () => {
      if (done) return; done = true;
      ttsEnd();
      if (!started) note('Системный голос не зазвучал' + (errCode ? ': ' + errCode : '') + '. Попробуйте «Голос: встроенная модель».');
      resolve(started ? Math.round(started - t0) : null);
    };
    u.onstart = () => { started = now(); };
    u.onend = fin; u.onerror = (e) => { errCode = e.error || 'ошибка'; fin(); };
    // запасной таймер: на некоторых Android onend не приходит
    setTimeout(fin, 3000 + text.length * 120 / u.rate);
    speechSynthesis.speak(u);
  });
}

// ---------- микрофон + VAD (для Whisper) ----------
let micStream = null, actx = null, proc = null;
async function listMics() {
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
    const sel = $('micSel'), cur = cfg.micSel;
    sel.innerHTML = '<option value="">По умолчанию</option>' + devs.map(d => `<option value="${esc(d.deviceId)}">${esc(d.label || 'Микрофон')}</option>`).join('');
    if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
  } catch {}
}
function closeMic() {
  if (micStream) micStream.getTracks().forEach(t => t.stop());
  micStream = null;
  if (proc) { try { proc.disconnect(); } catch {} proc = null; }
}
async function openMic() {
  if (micStream) micStream.getTracks().forEach(t => t.stop());
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
  if (cfg.micSel) audio.deviceId = { exact: cfg.micSel };
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio });
  } catch (e) {
    if (cfg.micSel) { cfg.micSel = ''; $('micSel').value = ''; return openMic(); }
    note('Микрофон недоступен: ' + e.message); return;
  }
  await listMics();
  ensureCtx();
  if (actx.state === 'suspended') await actx.resume().catch(() => {});
  if (proc) { try { proc.disconnect(); } catch {} }
  const src = actx.createMediaStreamSource(micStream);
  proc = actx.createScriptProcessor(1024, 1, 1);
  const zero = actx.createGain(); zero.gain.value = 0;
  src.connect(proc); proc.connect(zero); zero.connect(actx.destination);
  proc.onaudioprocess = (e) => onAudio(e.inputBuffer.getChannelData(0), actx.sampleRate);
  renderChecks();
}

// потоковый ресемплинг в 16 кГц
let rsPos = 0;
function resample(input, sr) {
  const ratio = sr / 16000, out = [];
  let pos = rsPos;
  while (pos < input.length) {
    const i = Math.floor(pos), f = pos - i;
    const a = input[i], b = input[i + 1] ?? input[i];
    out.push(a + (b - a) * f);
    pos += ratio;
  }
  rsPos = pos - input.length;
  return Float32Array.from(out);
}

const vad = { speaking: false, floor: 0.004, above: 0, silentMs: 0, voicedMs: 0, chunks: [], pre: [], preLen: 0 };
let running = false;
function muted() { return cfg.audioMode === 'speaker' && (ttsActive || peerTts || now() < muteUntil); }
function onAudio(buf, sr) {
  let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  const rms = Math.sqrt(s / buf.length);
  const k = 4.2 - (+cfg.sens) * 0.3; // 1→3.9, 10→1.2
  const thr = Math.max(vad.floor * k, 0.006 - (+cfg.sens) * 0.0004);
  $('level').style.width = Math.min(100, rms * 600) + '%';
  $('thr').style.left = Math.min(100, thr * 600) + '%';
  if (!running || cfg.engine !== 'whisper') return;
  if (muted()) { resetVad(); return; }
  const pcm = resample(buf, sr);
  const ms = (buf.length / sr) * 1000;
  if (!vad.speaking) {
    vad.floor = Math.max(0.0015, vad.floor * 0.97 + rms * 0.03);
    vad.pre.push(pcm); vad.preLen += pcm.length;
    while (vad.preLen > 16000 * 0.35 && vad.pre.length > 1) vad.preLen -= vad.pre.shift().length;
    vad.above = rms > thr ? vad.above + 1 : 0;
    if (vad.above >= 2) {
      vad.speaking = true; vad.chunks = vad.pre.slice(); vad.pre = []; vad.preLen = 0;
      vad.silentMs = 0; vad.voicedMs = ms * 2; updateState();
    }
  } else {
    vad.chunks.push(pcm);
    if (rms > thr) { vad.silentMs = 0; vad.voicedMs += ms; } else vad.silentMs += ms;
    const total = vad.chunks.reduce((a, c) => a + c.length, 0) / 16;
    if (vad.silentMs >= +cfg.silence || total > 14000) {
      const tEnd = now();
      const audio = concat(vad.chunks);
      const voiced = vad.voicedMs, pause = vad.silentMs >= +cfg.silence ? +cfg.silence : 0;
      resetVad();
      if (voiced >= 250) handleUtterance({ audio, pause, tEnd });
      updateState();
    }
  }
}
function resetVad() { vad.speaking = false; vad.chunks = []; vad.above = 0; vad.silentMs = 0; vad.voicedMs = 0; }
function concat(chunks) {
  const n = chunks.reduce((a, c) => a + c.length, 0), out = new Float32Array(n);
  let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

// ---------- системное распознавание (Chrome Android, офлайн) ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null, lastInterim = 0, sysPhraseStart = 0;
async function checkSystemAsr(install) {
  const lang = LANG[cfg.myLang].bcp;
  if (!SR) { ready.sys = 'не поддерживается этим браузером'; return; }
  if (!SR.available) { ready.sys = 'есть, но браузер не сообщает, работает ли офлайн — проверьте с выключенным интернетом'; return; }
  try {
    let st = await SR.available({ langs: [lang], processLocally: true });
    if (st === 'downloadable' && install) { ready.sys = 'скачиваю языковой пакет…'; renderChecks(); await SR.install({ langs: [lang], processLocally: true }); st = await SR.available({ langs: [lang], processLocally: true }); }
    ready.sys = st;
  } catch (e) { ready.sys = 'ошибка: ' + e.message; }
}
function startSys() {
  if (!SR) return note('Системное распознавание недоступно');
  rec = new SR();
  rec.lang = LANG[cfg.myLang].bcp; rec.continuous = true; rec.interimResults = true;
  if (SR.available) { try { rec.processLocally = true; } catch {} }
  rec.onresult = (e) => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) {
        const t = now();
        const text = r[0].transcript.trim();
        $('interim').textContent = '';
        if (text) handleText({ text, asrMs: lastInterim ? Math.round(t - lastInterim) : 0, pause: 0, tEnd: t, sys: true });
        lastInterim = 0;
      } else { interim += r[0].transcript; lastInterim = now(); if (!sysPhraseStart) sysPhraseStart = now(); }
    }
    if (interim) $('interim').textContent = interim;
  };
  rec.onerror = (e) => { if (e.error !== 'no-speech' && e.error !== 'aborted') note('Распознавание: ' + e.error); };
  rec.onend = () => { rec = null; if (running && !muted()) setTimeout(() => running && !rec && !muted() && startSys(), 150); };
  try { rec.start(); } catch {}
}
function stopSys() { try { rec?.abort(); } catch {} rec = null; }
setInterval(() => { // пауза/возобновление системного распознавания на время озвучки
  if (!running || cfg.engine !== 'system') return;
  if (muted() && rec) stopSys();
  else if (!muted() && !rec) startSys();
}, 200);

// ---------- обработка фразы ----------
const BAD = [/^продолжение следует/i, /субтитр/i, /редактор субтитров/i, /^спасибо за просмотр/i, /^thanks? (you )?for watching/i, /^you$/i, /^\[.*\]$/, /^\(.*\)$/, /^[.\s…!?,-]*$/];
let busy = 0;
async function handleUtterance({ audio, pause, tEnd }) {
  busy++; updateState();
  try {
    const r = await call({ type: 'asr', audio, lang: LANG[cfg.myLang].whisper }, [audio.buffer]);
    const text = r.text.replace(/\s+/g, ' ').trim();
    if (!text || BAD.some(b => b.test(text))) return;
    await handleText({ text, asrMs: r.ms, pause, tEnd });
  } catch (e) { note('Ошибка распознавания: ' + e.message); }
  finally { busy--; updateState(); }
}
async function handleText({ text, asrMs, pause, sys }) {
  busy++; updateState();
  try {
    const r = await call({ type: 'mt', text });
    const t = { pause, asr: asrMs, mt: r.ms, sys: !!sys };
    const item = { orig: text, tr: r.text, from: cfg.myLang, t };
    if (cfg.mode === 'solo') {
      const ttsMs = await speak(item.tr, other(cfg.myLang));
      addLine('out', item, { ...t, tts: ttsMs });
    } else {
      if (dc?.readyState === 'open') { sendPeer({ type: 'line', ...item }); addLine('out', item, t, 'отправлено'); }
      else addLine('out', item, t, 'нет связи — не доставлено');
    }
  } catch (e) { note('Ошибка перевода: ' + e.message); }
  finally { busy--; updateState(); }
}
async function onPeerLine(m) {
  const t = { ...m.t, link: rtt != null ? Math.round(rtt / 2) : null };
  const ttsMs = await speak(m.tr, other(m.from));
  addLine('in', m, { ...t, tts: ttsMs });
}

function addLine(dir, item, t, extra) {
  const parts = [];
  if (t.pause) parts.push(`пауза ${t.pause}`);
  if (t.asr != null) parts.push(`${t.sys ? 'доводка распозн.' : 'распозн.'} ${t.asr}`);
  if (t.mt != null) parts.push(`перевод ${t.mt}`);
  if (t.link != null) parts.push(`связь ~${t.link}`);
  if (t.tts != null) parts.push(`старт голоса ${t.tts}`);
  const total = (t.pause || 0) + (t.asr || 0) + (t.mt || 0) + (t.link || 0) + (t.tts || 0);
  const el = document.createElement('div');
  el.className = 'line ' + dir;
  el.innerHTML = `<div class="o">${dir === 'in' ? '⬅ ' : '➡ '}${esc(item.orig)}</div><div class="t">${esc(item.tr)}</div>
    <div class="chips">${parts.map(p => `<span>${p} мс</span>`).join('')}${(dir === 'in' || cfg.mode === 'solo') ? `<span class="tot">итого ${total} мс</span>` : ''}${extra ? `<span>${esc(extra)}</span>` : ''}</div>`;
  $('log').prepend(el);
  while ($('log').children.length > 60) $('log').lastChild.remove();
}
function note(text) {
  const el = document.createElement('div'); el.className = 'line'; el.innerHTML = `<div class="o">${esc(text)}</div>`;
  $('log').prepend(el);
}

function updateState() {
  const el = $('state');
  let s = ['idle', 'Остановлено'];
  if (running) {
    if (ttsActive) s = ['speak', 'Говорю перевод'];
    else if (muted()) s = ['mute', 'Микрофон на паузе'];
    else if (vad.speaking) s = ['busy', 'Слышу речь…'];
    else if (busy) s = ['busy', 'Перевожу…'];
    else s = ['listen', 'Слушаю'];
  }
  el.className = 'state ' + s[0]; el.textContent = s[1];
}

// ---------- старт/стоп ----------
let wakeLock = null;
async function keepAwake() { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => { if (running && document.visibilityState === 'visible') keepAwake(); });
async function start() {
  // разблокировка голоса на iOS — только из нажатия
  try { const u = new SpeechSynthesisUtterance('.'); u.volume = 0; speechSynthesis.speak(u); } catch {}
  ensureCtx();
  // короткая тишина, чтобы iPhone разрешил звук
  try { const b = actx.createBuffer(1, 1, 22050), s = actx.createBufferSource(); s.buffer = b; s.connect(actx.destination); s.start(); } catch {}
  if (cfg.engine === 'whisper' && !micStream) await openMic();
  if (cfg.engine === 'whisper' && !ready.asr) { note('Сначала загрузите модели'); return; }
  if (!ready.mt || (cfg.voice === 'mms' && !ready.tts)) { note('Сначала загрузите модели'); return; }
  if (cfg.mode === 'pair' && dc?.readyState !== 'open') note('Связи с другим телефоном нет — фразы не будут доставлены, пока не подключитесь.');
  running = true; resetVad(); keepAwake();
  if (cfg.engine === 'system') {
    // системному распознавателю отдаём микрофон целиком
    if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; }
    startSys();
  }
  $('startBtn').textContent = '■ Стоп'; $('startBtn').classList.add('stop');
  updateState();
}
function stop() {
  running = false; stopSys(); resetVad();
  try { wakeLock?.release(); } catch {} wakeLock = null;
  $('startBtn').textContent = '▶ Старт'; $('startBtn').classList.remove('stop');
  updateState();
}

// ---------- связь WebRTC + QR ----------
let pc = null, dc = null, rtt = null, lastPong = 0;
function sendPeer(m) { try { if (dc?.readyState === 'open') dc.send(JSON.stringify(m)); } catch {} }
function setupDc(ch) {
  dc = ch;
  dc.onopen = () => { peerStatus(); $('qr').innerHTML = ''; $('pairStep').textContent = 'Связь установлена ✓'; $('scanAnswerBtn').hidden = true; lastPong = now(); };
  dc.onclose = () => peerStatus();
  dc.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'ping') sendPeer({ type: 'pong', t: m.t });
    else if (m.type === 'pong') { rtt = now() - m.t; lastPong = now(); peerStatus(); }
    else if (m.type === 'tts') { peerTts = !!m.on; if (!m.on) muteUntil = now() + 300; updateState(); }
    else if (m.type === 'line') onPeerLine(m);
  };
}
setInterval(() => { if (dc?.readyState === 'open') sendPeer({ type: 'ping', t: now() }); peerStatus(); }, 2000);
function peerStatus() {
  const el = $('peer');
  if (dc?.readyState === 'open' && now() - lastPong < 6000) { el.textContent = `связь ✓ ${rtt != null ? Math.round(rtt) + ' мс' : ''}`; el.className = 'pill ok'; }
  else if (dc?.readyState === 'open') { el.textContent = 'связь пропала?'; el.className = 'pill bad'; }
  else { el.textContent = cfg.mode === 'solo' ? 'один телефон' : 'нет связи'; el.className = 'pill' + (cfg.mode === 'pair' ? ' bad' : ''); }
}
function newPc() {
  try { pc?.close(); } catch {}
  dc = null; rtt = null;
  pc = new RTCPeerConnection({ iceServers: [] });
  pc.onconnectionstatechange = () => { if (['failed', 'disconnected'].includes(pc.connectionState)) $('pairStep').textContent = 'Связь: ' + pc.connectionState + '. Пересоздайте связь.'; peerStatus(); };
  return pc;
}
function iceDone(p) {
  return new Promise((res) => {
    if (p.iceGatheringState === 'complete') return res();
    const t = setTimeout(res, 2500);
    p.addEventListener('icegatheringstatechange', () => { if (p.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
  });
}
// упаковка SDP для QR
const b64u = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
async function pack(obj) {
  const txt = JSON.stringify(obj);
  if (window.CompressionStream) {
    const s = new Blob([txt]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return 'RJ1:' + b64u(new Uint8Array(await new Response(s).arrayBuffer()));
  }
  return 'RJ0:' + b64u(new TextEncoder().encode(txt));
}
async function unpack(str) {
  const [tag, data] = [str.slice(0, 4), str.slice(4)];
  if (tag === 'RJ1:') {
    const s = new Blob([unb64u(data)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return JSON.parse(await new Response(s).text());
  }
  if (tag === 'RJ0:') return JSON.parse(new TextDecoder().decode(unb64u(data)));
  throw new Error('Это не QR этого приложения');
}
function slimSdp(sdp) { // убираем лишнее, чтобы QR был меньше
  return sdp.split('\r\n').filter(l => l && !/^a=(extmap|rtcp-fb|ssrc|msid-semantic)/.test(l)).join('\r\n') + '\r\n';
}
function showQr(text) {
  const q = qrcode(0, 'L'); q.addData(text); q.make();
  $('qr').innerHTML = q.createSvgTag(4, 4);
  $('qr').dataset.code = text;
}
async function needMic() {
  if (!micStream) await openMic(); // разрешение микрофона даёт браузеру показать локальные IP
  return !!micStream;
}
async function host() {
  if (!await needMic()) return;
  const p = newPc();
  setupDc(p.createDataChannel('rj', { ordered: true }));
  await p.setLocalDescription(await p.createOffer());
  $('pairStep').textContent = 'Готовлю QR…';
  await iceDone(p);
  if (!/a=candidate/.test(p.localDescription.sdp)) $('pairStep').textContent = '⚠️ Нет сетевых адресов. Подключите оба телефона к одной сети / точке доступа.';
  showQr(await pack({ k: 'o', s: slimSdp(p.localDescription.sdp) }));
  $('pairStep').textContent = 'Шаг 1: на втором телефоне нажмите «Подключиться» и наведите камеру на этот QR. Потом нажмите кнопку ниже и отсканируйте его ответный QR.';
  $('scanAnswerBtn').hidden = false;
}
async function scanAnswer() {
  const code = await scan(); if (!code) return;
  try {
    const o = await unpack(code); if (o.k !== 'a') throw new Error('Нужен ответный QR со второго телефона');
    await pc.setRemoteDescription({ type: 'answer', sdp: o.s });
    $('qr').innerHTML = ''; $('pairStep').textContent = 'Соединяю…';
  } catch (e) { $('pairStep').textContent = 'Ошибка: ' + e.message; }
}
async function join() {
  if (!await needMic()) return;
  const code = await scan(); if (!code) return;
  try {
    const o = await unpack(code); if (o.k !== 'o') throw new Error('Сначала отсканируйте QR первого телефона');
    const p = newPc();
    p.ondatachannel = (e) => setupDc(e.channel);
    await p.setRemoteDescription({ type: 'offer', sdp: o.s });
    await p.setLocalDescription(await p.createAnswer());
    $('pairStep').textContent = 'Готовлю ответный QR…';
    await iceDone(p);
    showQr(await pack({ k: 'a', s: slimSdp(p.localDescription.sdp) }));
    $('pairStep').textContent = 'Шаг 2: на первом телефоне нажмите «Сканировать ответный QR» и наведите камеру сюда.';
  } catch (e) { $('pairStep').textContent = 'Ошибка: ' + e.message; }
}

// сканер QR
let scanStream = null, scanCancel = null;
async function scan() {
  if (window.__rjtScan) { const v = window.__rjtScan; window.__rjtScan = null; return v; } // для автотеста
  $('qr').innerHTML = '';
  $('scanWrap').hidden = false;
  const video = $('video');
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  } catch (e) { $('scanWrap').hidden = true; $('pairStep').textContent = 'Камера недоступна: ' + e.message; return null; }
  video.srcObject = scanStream; await video.play().catch(() => {});
  const det = ('BarcodeDetector' in window) ? new BarcodeDetector({ formats: ['qr_code'] }) : null;
  const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
  const result = await new Promise((res) => {
    scanCancel = () => res(null);
    const tick = async () => {
      if (!scanStream) return res(null);
      if (video.readyState >= 2) {
        try {
          if (det) { const r = await det.detect(video); if (r[0]?.rawValue) return res(r[0].rawValue); }
          else {
            cv.width = video.videoWidth; cv.height = video.videoHeight; cx.drawImage(video, 0, 0);
            const r = window.jsQR(cx.getImageData(0, 0, cv.width, cv.height).data, cv.width, cv.height, { inversionAttempts: 'dontInvert' });
            if (r?.data) return res(r.data);
          }
        } catch {}
      }
      setTimeout(tick, 120);
    };
    tick();
  });
  scanStream?.getTracks().forEach(t => t.stop()); scanStream = null;
  $('scanWrap').hidden = true;
  return result;
}

// ---------- запуск ----------
loadCfg(); saveCfg(); onCfg(); netStatus(); if (crashNote) note(crashNote); initVoices(); renderChecks(); peerStatus(); updateState();
addEventListener('online', netStatus); addEventListener('offline', netStatus);
$('startBtn').onclick = () => (running ? stop() : start());
$('testVoice').onclick = async () => {
  ensureCtx();
  try { const b = actx.createBuffer(1, 1, 22050), s = actx.createBufferSource(); s.buffer = b; s.connect(actx.destination); s.start(); } catch {}
  const lang = hearLang();
  const text = lang === 'ru' ? 'Проверка голоса. Повернитесь налево.' : 'Voice check. Turn left.';
  if (cfg.voice === 'mms' && !ready.tts) { note('Встроенный голос ещё не загружен — нажмите «Скачать модели»'); return; }
  const ms = await speak(text, lang);
  note(`Проверка голоса (${cfg.voice === 'mms' ? 'встроенная модель' : 'системный'}, ${LANG[lang].name}): ${ms != null ? 'зазвучал через ' + ms + ' мс' : 'не зазвучал'}${actx ? ', аудио: ' + actx.state : ''}`);
};
$('micBtn').onclick = openMic;
$('loadBtn').onclick = loadModels;
$('hostBtn').onclick = host;
$('joinBtn').onclick = join;
$('scanAnswerBtn').onclick = scanAnswer;
$('scanStop').onclick = () => { scanCancel?.(); scanStream?.getTracks().forEach(t => t.stop()); scanStream = null; $('scanWrap').hidden = true; };
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
// модели уже в кэше? — подгрузить автоматически (без интернета тоже)
try { if (localStorage.getItem('rjt-loaded')) loadModels(); } catch {}
