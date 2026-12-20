// Распознавание (Whisper) и перевод (Opus-MT / NLLB) в отдельном потоке.
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

const LIB = new URL('./lib/', self.location.href).href;
env.allowLocalModels = false;
env.useWasmCache = false; // wasm уже кэширует service worker
try { env.backends.onnx.wasm.numThreads = 1; } catch {}
let ortInit = false;
// Выбор сборки ONNX Runtime до первого запуска: для процессора — облегчённая (меньше памяти),
// для видеокарты — asyncify.
function setOrt(gpu) {
  if (ortInit) return; ortInit = true;
  const w = env.backends.onnx.wasm;
  w.wasmPaths = gpu
    ? { mjs: LIB + 'ort-wasm-simd-threaded.asyncify.mjs', wasm: LIB + 'ort-wasm-simd-threaded.asyncify.wasm' }
    : { mjs: LIB + 'ort-wasm-simd-threaded.mjs', wasm: LIB + 'ort-wasm-simd-threaded.wasm' };
}
const stage = (s) => self.postMessage({ type: 'stage', stage: s });

let asr = null, asrInfo = null;
let mt = null, mtInfo = null;
let tts = null, ttsInfo = null;
async function loadTts({ model }) {
  if (tts && ttsInfo?.model === model) return ttsInfo;
  if (tts) { try { await tts.dispose(); } catch {} tts = null; }
  setOrt(false);
  stage('tts:load');
  tts = await pipeline('text-to-speech', model, { device: 'wasm', dtype: 'q8', progress_callback: progress('tts') });
  stage('tts:warmup');
  const t = performance.now();
  await tts('ok');
  ttsInfo = { model, warm: Math.round(performance.now() - t) };
  return ttsInfo;
}
let chain = Promise.resolve();
const queue = fn => (chain = chain.then(fn, fn));

const post = (m) => self.postMessage(m);
const progress = (what) => (p) => {
  if (p.status === 'progress' || p.status === 'progress_total') {
    post({ type: 'progress', what, file: p.file || '', loaded: p.loaded || 0, total: p.total || 0 });
  }
};

async function hasWebGPU() {
  try {
    if (!self.navigator?.gpu) return false;
    const a = await navigator.gpu.requestAdapter();
    return !!a;
  } catch { return false; }
}

async function loadAsr({ model, device }) {
  if (asr && asrInfo?.model === model && asrInfo?.req === device) return asrInfo;
  if (asr) { try { await asr.dispose(); } catch {} asr = null; }
  const tryGpu = device === 'webgpu' || (device === 'auto' && await hasWebGPU());
  const attempts = tryGpu
    ? [{ device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } },
       { device: 'wasm', dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' } }]
    : [{ device: 'wasm', dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' } }];
  let lastErr;
  setOrt(tryGpu);
  for (const a of attempts) {
    try {
      stage('asr:' + a.device + ':load');
      asr = await pipeline('automatic-speech-recognition', model, { ...a, progress_callback: progress('asr') });
      // прогрев: первый вызов компилирует шейдеры/графы
      stage('asr:' + a.device + ':warmup');
      const t = performance.now();
      await asr(new Float32Array(16000), { language: 'en', task: 'transcribe' });
      asrInfo = { model, req: device, device: a.device, warm: Math.round(performance.now() - t) };
      return asrInfo;
    } catch (e) { lastErr = e; asr = null; }
  }
  throw lastErr;
}

const NLLB = { en: 'eng_Latn', ru: 'rus_Cyrl' };
async function loadMt({ model, from, to }) {
  const key = model + from + to;
  if (mt && mtInfo?.key === key) return mtInfo;
  if (mt) { try { await mt.dispose(); } catch {} mt = null; }
  setOrt(false);
  stage('mt:load');
  mt = await pipeline('translation', model, { device: 'wasm', dtype: 'q8', progress_callback: progress('mt') });
  mtInfo = { key, model, from, to, nllb: /nllb/i.test(model) };
  stage('mt:warmup');
  const t = performance.now();
  await runMt('Hello');
  mtInfo.warm = Math.round(performance.now() - t);
  return mtInfo;
}

async function runMt(text) {
  const opt = { max_new_tokens: 256 };
  if (mtInfo.nllb) { opt.src_lang = NLLB[mtInfo.from]; opt.tgt_lang = NLLB[mtInfo.to]; }
  const out = await mt(text, opt);
  return (Array.isArray(out) ? out[0] : out).translation_text || '';
}

self.onmessage = (ev) => {
  const m = ev.data;
  if (m.type === 'online') { env.allowRemoteModels = !!m.online; return; }
  queue(async () => {
    try {
      if (m.type === 'loadAsr') {
        const info = await loadAsr(m);
        post({ type: 'ready', what: 'asr', info });
      } else if (m.type === 'loadMt') {
        const info = await loadMt(m);
        post({ type: 'ready', what: 'mt', info });
      } else if (m.type === 'loadTts') {
        const info = await loadTts(m);
        post({ type: 'ready', what: 'tts', info });
      } else if (m.type === 'tts') {
        if (!tts) throw new Error('Модель голоса не загружена');
        const t = performance.now();
        const out = await tts(m.text);
        const audio = out.audio instanceof Float32Array ? out.audio : Float32Array.from(out.audio);
        self.postMessage({ type: 'ttsResult', id: m.id, audio, sr: out.sampling_rate, ms: Math.round(performance.now() - t) }, [audio.buffer]);
      } else if (m.type === 'asr') {
        if (!asr) throw new Error('Модель распознавания не загружена');
        const t = performance.now();
        const r = await asr(m.audio, { language: m.lang, task: 'transcribe' });
        post({ type: 'asrResult', id: m.id, text: (r.text || '').trim(), ms: Math.round(performance.now() - t) });
      } else if (m.type === 'mt') {
        if (!mt) throw new Error('Модель перевода не загружена');
        const t = performance.now();
        const text = await runMt(m.text);
        post({ type: 'mtResult', id: m.id, text: text.trim(), ms: Math.round(performance.now() - t) });
      }
    } catch (e) {
      post({ type: 'error', what: m.type, id: m.id, message: String(e?.message || e) });
    }
  });
};
