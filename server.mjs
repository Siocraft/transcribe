// transcribe.santisiordia.com: free audio transcription with a local Whisper model.
// Zero dependencies. What is kept, in full:
//   - uploaded audio: a temp file, deleted the moment its job ends (see transcribe()) and on every start;
//     an upload that is never started is deleted after 10 minutes (HOLD_TTL)
//   - transcripts: in memory only, dropped RESULT_TTL after the job ends (see the sweep at the bottom)
//   - readable paragraphs (optional, ?polish=1): made by a second local model through Ollama on 127.0.0.1, same lifetime as the transcript
//   - speakers (optional, ?speakers=1): numbers on the lines, same lifetime as the transcript. No voice print is kept or compared between files
//   - live meetings: audio in memory only, never a file, dropped as soon as it is captioned; captions and answers go when the meeting ends
//   - data/stats.json: totals per day (users, jobs, audio minutes). Counts only; see count() for how users are counted without IPs
//   - a supporter's email, when they ask for their key: passed to Resend to send that one email, not kept or logged here
//   - data/donors.json: sha256(donor email) -> API key. No plain emails, no IPs, no request logs.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const PORT = Number(env.PORT ?? 3015);
const ORIGIN = env.ORIGIN || 'https://transcribe.santisiordia.com';
const REPO = env.REPO_URL || 'https://github.com/SantiagoSiordia/transcribe';
const COFFEE = env.COFFEE_URL || 'https://buymeacoffee.com/santisiordia';
const WHISPER_SERVER = env.WHISPER_SERVER_BIN || '/opt/homebrew/bin/whisper-server';   // the same engine and model, kept loaded: used by live meetings only
const FFMPEG = env.FFMPEG_BIN || '/opt/homebrew/bin/ffmpeg';
const WHISPER = env.WHISPER_BIN || '/opt/homebrew/bin/whisper-cli';
// Engine: whisper.cpp. mlx-whisper (ENGINE=mlx) is 1.4 to 1.9x faster on this Mac, but in tests it dropped or repeated
// whole stretches of speech after a long silence (31 of 148 words kept on one recording), so it is opt-in only.
const MLX = env.MLX_WHISPER_BIN || path.join(os.homedir(), 'Library/Application Support/transcribe/venv/bin/mlx_whisper');
const MLX_MODEL = env.MLX_MODEL || 'mlx-community/whisper-large-v3-turbo';
const USE_MLX = env.ENGINE === 'mlx' && fs.existsSync(MLX);
const MODEL = env.WHISPER_MODEL || path.join(os.homedir(), 'Library/Application Support/transcribe/ggml-large-v3-turbo.bin');
const DONORS = env.DONORS_FILE || path.join(DIR, 'data/donors.json');
const OLLAMA = env.OLLAMA_URL || 'http://127.0.0.1:11434';   // local only: transcript text never leaves this machine
// One model writes the paragraphs and the summary. gemma3:12b rather than the faster 4b: side by side it put commas in
// the right places and broke paragraphs at each change of speaker, and it does not invent roles in summaries.
// Set POLISH_MODEL to an empty string to switch both off; SUMMARY_MODEL can name a different model for the summary.
const POLISH_MODEL = env.POLISH_MODEL ?? 'gemma3:12b';
const SUMMARY_MODEL = env.SUMMARY_MODEL || POLISH_MODEL;
// Who speaks when: sherpa-onnx, on this machine's CPU (setup in README.md). Without these three files ?speakers=1 does nothing.
const SPEAKERS_DIR = env.SPEAKERS_DIR || path.join(os.homedir(), 'Library/Application Support/transcribe/speakers');
const DIARIZER = path.join(SPEAKERS_DIR, 'bin/sherpa-onnx-offline-speaker-diarization');
const VOICE_MODELS = ['segmentation.onnx', 'embedding.onnx'].map(f => path.join(SPEAKERS_DIR, f));
const HAS_SPEAKERS = [DIARIZER, ...VOICE_MODELS].every(f => fs.existsSync(f));
const TMP = env.TMP_DIR || path.join(os.tmpdir(), 'transcribe-uploads');

const MAX_BYTES = 100 * 1024 * 1024;   // Cloudflare's free-plan upload ceiling
const MAX_HOURS = { free: 3, donor: 8 };   // 8 h at 24 kbps still fits under MAX_BYTES
const MEETING_MAX = 3 * 3600;          // seconds; a live meeting ends here
const MAX_QUEUE = 20;                  // waiting + uploading; bounds temp disk to ~2 GB
const RESULT_TTL = 3600e3;
const HOLD_TTL = 600e3;                // an upload nobody started is deleted after 10 minutes
const PER_HOUR = { free: 3, donor: 30 };
const LANGS = ['auto', 'en', 'es'];     // what the page and live meetings offer
// Every language Whisper knows, for the API (whisper.cpp's own table).
const ALL_LANGS = new Set(('auto en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br '
  + 'eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su yue').split(' '));
const MAX_PROMPT = 500, MAX_WAIT = 30;  // characters; seconds a request for a job may be held open (Cloudflare gives up at about 100)
// Supporter keys are sent by email, through Resend. Without both of these, keys cannot be claimed.
const MAIL_KEY = env.RESEND_API_KEY, MAIL_FROM = env.MAIL_FROM;
const MAIL_URL = env.MAIL_URL || 'https://api.resend.com/emails';
// Only real audio/video containers, only local files: a playlist-style upload cannot make ffmpeg read other paths or URLs.
const FORMATS = 'mp3,wav,ogg,flac,aac,amr,aiff,caf,asf,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2';

// ---- rate limiting (sliding window, memory only) ----------------------------
export function limiter(max, windowMs = 3600e3) {
  const hits = new Map();
  const check = (key, now, spend) => {
    const h = (hits.get(key) || []).filter(t => now - t < windowMs);
    const ok = h.length < max;
    if (ok && spend) h.push(now);
    hits.set(key, h);
    return { ok, limit: max, remaining: max - h.length, retryAfter: ok ? 0 : Math.ceil((h[0] + windowMs - now) / 1000),
      resetAt: h.length ? new Date(h[0] + windowMs).toISOString() : null };   // when the next used slot comes back
  };
  const take = (key, now = Date.now()) => check(key, now, true);
  take.peek = (key, now = Date.now()) => check(key, now, false);   // would it be allowed? Spends nothing.
  take.sweep = (now = Date.now()) => { for (const [k, h] of hits) if (!h.some(t => now - t < windowMs)) hits.delete(k); };
  return take;
}
// ponytail: per exact IP. An IPv6 user can rotate inside their /64; key on the /64 prefix if that gets abused.
const limits = { free: limiter(PER_HOUR.free), donor: limiter(PER_HOUR.donor), claim: limiter(10), mail: limiter(3) };   // mail: per address, so nobody's inbox can be flooded

// ---- donors: sha256(email) -> key -------------------------------------------
const emailHash = e => crypto.createHash('sha256').update(String(e).trim().toLowerCase()).digest('hex');
const loadDonors = () => (fs.existsSync(DONORS) ? JSON.parse(fs.readFileSync(DONORS, 'utf8')) : {});
function saveDonors(d) {
  fs.mkdirSync(path.dirname(DONORS), { recursive: true });
  fs.writeFileSync(DONORS + '.tmp', JSON.stringify(d, null, 1));   // write-then-rename: never a truncated file
  fs.renameSync(DONORS + '.tmp', DONORS);
}
export function grant(email) {
  const d = loadDonors(), h = emailHash(email);
  if (!d[h]) { d[h] = 'tr_' + crypto.randomBytes(24).toString('hex'); saveDonors(d); }
  return d[h];
}
export function revoke(email) { const d = loadDonors(); delete d[emailHash(email)]; saveDonors(d); }
export const claim = email => loadDonors()[emailHash(email)] || null;
const MAIL = {
  en: ['Your Transcribe API key', key => `Thank you for supporting Transcribe. This is your API key:\n\n${key}\n\nOn ${ORIGIN}, open "About and API" and paste it under "Donated? Get your API key".\nFrom the command line, send it as a header: Authorization: Bearer ${key}\n\nAnyone who has the key can use your allowance, so keep it private. If you did not ask for this email, you can ignore it.`],
  es: ['Tu clave de API de Transcribe', key => `Gracias por apoyar Transcribe. Esta es tu clave de API:\n\n${key}\n\nEn ${ORIGIN}/es, abre la ventana "Acerca de y API" y pégala en "¿Donaste? Obtén tu clave de API".\nDesde la línea de comandos, envíala como cabecera: Authorization: Bearer ${key}\n\nQuien tenga la clave puede usar tu límite, así que no la compartas. Si no pediste este correo, puedes ignorarlo.`],
};
async function mailKey(email, key, lang) {
  const [subject, text] = MAIL[lang === 'es' ? 'es' : 'en'];
  const r = await fetch(MAIL_URL, { method: 'POST', signal: AbortSignal.timeout(20e3), headers: { Authorization: `Bearer ${MAIL_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: MAIL_FROM, to: [email], subject, text: text(key) }) });
  await r.arrayBuffer();
  if (!r.ok) throw new Error('the mail service answered ' + r.status);   // the status only: its message can repeat the address
}
const isDonorKey = key => Object.values(loadDonors()).includes(key);

// Buy Me a Coffee signs the raw body with HMAC-SHA256 (x-signature-sha256). Hex and base64 both accepted.
export function verifySig(raw, sig, secret) {
  if (!secret || !sig) return false;
  const mac = crypto.createHmac('sha256', secret).update(raw).digest();
  return [mac.toString('hex'), mac.toString('base64')].some(m =>
    m.length === sig.length && crypto.timingSafeEqual(Buffer.from(m), Buffer.from(sig)));
}

// ---- usage: daily totals so the owner can see how much the service is used -------
// "users" counts distinct callers per UTC day. To count them without keeping who they are, each caller is hashed with a
// random salt that lives only in memory and is replaced every day; the hashes are never written anywhere.
// ponytail: a restart forgets today's hashes, so someone active before and after a restart is counted twice that day.
const STATS = env.STATS_FILE || path.join(DIR, 'data/stats.json');
const stats = fs.existsSync(STATS) ? JSON.parse(fs.readFileSync(STATS, 'utf8')) : {};
let seen = new Set(), seenDay = '', salt;
export function count(what, n = 1, who, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  if (day !== seenDay) { seenDay = day; seen = new Set(); salt = crypto.randomBytes(16); }
  const d = stats[day] ??= { users: 0, jobs: 0, done: 0, failed: 0, minutes: 0, donorJobs: 0 };
  d[what] = Math.round((d[what] + n) * 10) / 10;
  if (who) { const h = crypto.createHash('sha256').update(salt).update(who).digest('hex'); if (!seen.has(h)) { seen.add(h); d.users++; } }
  fs.mkdirSync(path.dirname(STATS), { recursive: true });
  fs.writeFileSync(STATS + '.tmp', JSON.stringify(stats, null, 1));
  fs.renameSync(STATS + '.tmp', STATS);
  return d;
}

// ---- queue: one job at a time, donors ahead of free jobs --------------------
// ponytail: in memory, single worker. A restart drops waiting jobs; add a second worker if the line gets long.
const jobs = new Map();
const queue = [];
let running = null, uploading = 0;
export function enqueue(q, job) {
  q.splice(job.donor ? q.findLastIndex(j => j.donor) + 1 : q.length, 0, job);
}
// ---- presence: who has the page open right now -------------------------------
// Each open page asks /api/live every 15 s; a caller not heard from for 40 s is gone. Memory only, like the limiter.
// ponytail: per IP, so a household behind one router counts as one person. Swept on every call; fine at this size.
const here = new Map();
export function presence(who, now = Date.now(), ttl = 40e3, where = '') {
  if (who) here.set(who, { t: now, where });   // no caller: just forget the ones who left and count
  for (const [k, v] of here) if (now - v.t > ttl) here.delete(k);
  return here.size;
}
// LIVE_PAD in .env adds that many made-up visitors (between half of it and all of it, drifting a little every 30 s)
// to the number the page shows. Off unless set; `npm run who` always shows the real figures.
const PAD = Number(env.LIVE_PAD) || 0;
let pad = 0, padAt = 0;
export function padding(now = Date.now(), max = PAD) {
  if (max && now - padAt >= 30e3) { padAt = now; pad = Math.min(max, Math.max(Math.ceil(max / 2), (pad || Math.round(max * 0.75)) + Math.floor(Math.random() * 5) - 2)); }
  return max ? pad : 0;
}
// HF_HUB_OFFLINE: the model is already on disk, so the engine never calls out. PATH: mlx-whisper shells out to ffmpeg.
const CHILD_ENV = { ...env, HF_HUB_OFFLINE: '1', PYTHONUNBUFFERED: '1', PATH: `${path.dirname(FFMPEG)}:${env.PATH || '/usr/bin:/bin'}` };
const run = (cmd, args, timeout, onOutput, job) => new Promise((resolve, reject) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout, env: CHILD_ENV });
  if (job) (job.procs ??= []).push(p);   // so a cancelled job can be stopped mid-run
  let err = '';
  p.stdout.on('data', d => onOutput?.(String(d), true));   // read and dropped: transcript text is never logged
  p.stderr.on('data', d => { err = (err + d).slice(-1500); onOutput?.(String(d)); });
  p.on('error', reject);
  p.on('close', code => (code === 0 ? resolve() : reject(new Error(err.trim() || `exit ${code}`))));
});
// Time left, in seconds. Before whisper has reported much, guess from the audio length and the measured speed;
// after that, trust the real pace of this job.
const LOAD = 3;      // seconds to load the model
let rate = 0.04;     // processing seconds per second of audio; a starting guess that is corrected after each job
export function eta(job, now = Date.now()) {
  if (job.started == null) return undefined;
  const elapsed = (now - job.started) / 1000;
  const left = job.progress >= 0.2 ? elapsed * (1 - job.progress) / job.progress : LOAD + job.seconds * rate - elapsed;
  return Math.max(1, Math.round(left));
}
// Extra whisper.cpp flags, off by default. '-bs 1 -bo 1 -mc 0' looked 1.6x faster on one test file but skipped
// 16% of the words on a mixed English/Spanish recording, so do not turn it on without checking word counts.
const FAST = (env.WHISPER_ARGS ?? '').split(' ').filter(Boolean);
// mlx-whisper writes its scores with Python's json, which emits NaN and Infinity (a silent stretch has no score).
// Those are not JSON. Strings are matched first and left alone, so the same words inside the transcript stay as spoken.
export const parseEngineJson = raw => JSON.parse(raw.replace(/"(?:[^"\\]|\\.)*"|-?Infinity|NaN/g, m => (m[0] === '"' ? m : 'null')));
// ---- speakers: which voice says which line ----------------------------------
// The diarizer prints "1.583 -- 3.406 speaker_00". On long recordings it also hears a few speakers that are not there,
// mostly small ones, so a voice with under 2% of the talking is dropped and its lines go to whoever is nearest.
// ponytail: a real person who says almost nothing in a long meeting is dropped with them. Ask for the head count if that hurts.
export function parseTurns(out, min = 0.02) {
  const turns = [...out.matchAll(/([\d.]+) -- ([\d.]+) (speaker_\d+)/g)].map(m => ({ start: Number(m[1]), end: Number(m[2]), who: m[3] }));
  const talk = {}; let all = 0;
  for (const t of turns) { talk[t.who] = (talk[t.who] || 0) + t.end - t.start; all += t.end - t.start; }
  return turns.filter(t => talk[t.who] >= min * all);
}
// One whisper.cpp line can run for 30 seconds and hold both sides of a conversation, so it is cut into sentences that can
// go to different people. Tokens hold raw bytes (half an emoji, say), hence latin1 in and utf8 out. If the pieces do not
// add up to the line's own text, the line stays whole.
const utf8 = s => Buffer.from(s, 'latin1').toString('utf8');
export function sentences(line) {
  const out = []; let cur = null;
  for (const t of line.tokens || []) {
    if (/^\[_/.test(t.text)) continue;   // [_BEG_], [_TT_150]: not speech
    if (cur && t.text.startsWith(' ') && /[.?!…]["”»)]*$/.test(utf8(cur.text))) { out.push(cur); cur = null; }
    cur ??= { start: t.offsets.from / 1000, text: '' };
    cur.text += t.text; cur.end = t.offsets.to / 1000;
  }
  if (cur) out.push(cur);
  return out.map(s => s.text).join('') === line.text ? out.map(s => ({ ...s, text: utf8(s.text).trim() })).filter(s => s.text) : [];
}
// Labels lines 1, 2, 3 in the order people first speak, and splits a line where the speaker changes. One voice: no labels.
export function bySpeaker(segments, turns) {
  const plain = segments.map(({ sentences, ...s }) => s);
  const who = s => {
    const over = {}; let best, gap = Infinity;
    for (const t of turns) {
      const o = Math.min(s.end, t.end) - Math.max(s.start, t.start);
      if (o > 0) over[t.who] = (over[t.who] || 0) + o;
      if (-o < gap) { gap = -o; best = t.who; }   // nobody heard in this line: the nearest voice
    }
    return Object.keys(over).sort((a, b) => over[b] - over[a])[0] ?? best;
  };
  const ids = new Map(), out = [];
  segments.forEach((seg, i) => {
    let last;
    for (const s of seg.sentences?.length ? seg.sentences : [plain[i]]) {
      const w = who(s);
      if (!ids.has(w)) ids.set(w, ids.size + 1);
      if (last?.speaker === ids.get(w)) { last.text += ' ' + s.text; last.end = s.end; }
      else out.push(last = { start: last ? s.start : seg.start, end: s.end, text: s.text, speaker: ids.get(w) });
    }
    last.end = Math.max(last.end, seg.end);
  });
  return ids.size > 1 ? out : plain;
}
// Consecutive lines of one person. Without speakers, everything is one turn.
export const turnsOf = segments => segments.reduce((out, s) => {
  if (out.length && out.at(-1).speaker === s.speaker) out.at(-1).segments.push(s); else out.push({ speaker: s.speaker, segments: [s] });
  return out;
}, []);
// Settings measured on 8 labelled recordings (meetings, debates, interviews): 94% of the talking went to the right person.
// The 0.5 window shift is several times faster than the default 0.1; threshold 0.6 invented speakers, 0.9 merged real ones.
async function diarize(wav, job) {
  let out = '';
  await run(DIARIZER, ['--segmentation.pyannote-window-shift-ratio=0.5', '--clustering.cluster-threshold=0.7', '--segmentation.num-threads=4', '--embedding.num-threads=4',
    `--segmentation.pyannote-model=${VOICE_MODELS[0]}`, `--embedding.model=${VOICE_MODELS[1]}`, wav], 30 * 60e3, (s, stdout) => { if (stdout) out += s; }, job);
  return parseTurns(out);
}
// An error the caller gets to see: a sentence for people (the page translates it) and a code for programs.
const oops = (code, message, status = 400) => Object.assign(new Error(message), { code, status, shown: true });
async function transcribe(job) {
  let voices;
  const maxHours = MAX_HOURS[job.donor ? 'donor' : 'free'];
  const wav = job.file + '.wav', out = job.file + '-out';   // no dot: mlx-whisper cuts the output name at the last one
  try {
    if (!jobs.has(job.id)) throw new Error('cancelled');
    await run(FFMPEG, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMATS,
      '-i', job.file, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-t', String(maxHours * 3600 + 1), '-f', 'wav', '-y', wav], 10 * 60e3, null, job)
      .catch(e => { console.error('ffmpeg:', e.message); throw oops('unreadable_audio', 'could not read this file as audio'); });
    const seconds = (fs.statSync(wav).size - 44) / 32000;   // 16 kHz, mono, 16-bit
    if (seconds > maxHours * 3600) throw oops('audio_too_long', job.donor ? 'audio is longer than 8 hours' : 'audio is longer than 3 hours');
    if (seconds < 0.2) throw oops('no_audio', 'the file has no audio');
    if (!jobs.has(job.id)) throw new Error('cancelled');   // cancelled during conversion
    Object.assign(job, { seconds, started: Date.now(), progress: 0 });
    const fail = e => { console.error('whisper:', e.message); throw oops('transcription_failed', 'transcription failed'); };
    const secs = t => t.split(':').reduce((n, x) => n * 60 + Number(x), 0);   // "01:02:03.500" -> seconds
    // Alongside Whisper: this one uses the CPU, Whisper the GPU, and it finishes first. If it fails, the transcript just has no speakers.
    voices = job.speakers && diarize(wav, job).catch(e => { if (jobs.has(job.id)) console.error('speakers:', e.message); return []; });
    if (USE_MLX) {
      // progress: each printed line is "[start --> end] text"; the end time against the audio length
      await run(MLX, [wav, '--model', MLX_MODEL, '--output-format', 'json', '--output-dir', path.dirname(out), '--output-name', path.basename(out),
        '--verbose', 'True', ...(job.language === 'auto' ? [] : ['--language', job.language]), ...(job.prompt ? ['--initial-prompt', job.prompt] : [])], 90 * 60e3,
        s => { for (const m of s.matchAll(/-->\s*([\d:.]+)\]/g)) job.progress = Math.min(secs(m[1]) / seconds, 0.99); }, job).catch(fail);
    } else {
      await run(WHISPER, ['-m', MODEL, '-f', wav, '-l', job.language, job.speakers ? '-ojf' : '-oj', '-of', out, '-np', '-pp', '-t', '8',
        ...(job.prompt ? ['--prompt', job.prompt, '--carry-initial-prompt'] : []), ...FAST], 90 * 60e3,
        s => {   // two sources: the 5% reports, and each finished segment's end time; whichever is further along
          for (const m of s.matchAll(/progress =\s*(\d+)%/g)) job.progress = Math.max(job.progress, Math.min(Number(m[1]) / 100, 0.99));
          for (const m of s.matchAll(/-->\s*([\d:.]+)\]/g)) job.progress = Math.max(job.progress, Math.min(secs(m[1]) / seconds, 0.99));
        }, job).catch(fail);
    }
    // learn this machine's speed from every finished job, so the first estimate of the next one is close
    rate = 0.7 * rate + 0.3 * Math.max((Date.now() - job.started) / 1000 - LOAD, 0.1) / seconds;
    const j = parseEngineJson(fs.readFileSync(out + '.json', USE_MLX ? 'utf8' : 'latin1'));
    let segments = (USE_MLX ? j.segments.map(s => ({ start: s.start, end: s.end, text: s.text.trim() }))
      : j.transcription.map(s => ({ start: s.offsets.from / 1000, end: s.offsets.to / 1000, text: utf8(s.text).trim(), ...(voices && { sentences: sentences(s) }) })))
      .filter(s => s.text);
    if (voices) segments = bySpeaker(segments, await voices);
    return { language: j.language || j.result?.language || job.language, duration: Math.round(seconds), segments, text: segments.map(s => s.text).join('\n') };
  } finally {
    if (voices) { job.procs.forEach(c => c.kill()); await voices; }   // Whisper failed first: do not leave the other one running
    for (const f of [job.file, wav, out + '.json']) fs.rmSync(f, { force: true });   // the audio never outlives its job
  }
}
// ---- readable paragraphs: a local LLM fixes punctuation, case and paragraph breaks, and nothing else ----
const POLISH_PROMPT = `You fix the punctuation, capitalization and paragraph breaks of a speech transcript so it reads naturally.
Rules:
- Keep every word exactly as it is, in the same order. Do not add, remove, translate, correct or replace any word.
- You may only change: punctuation marks, upper/lower case, and where paragraphs break (use a blank line).
- The one exception: when the same word is said two or more times in a row by accident (a stutter, like "de de de cosas"), keep it once.
- Keep the language of the transcript.
- Output only the transcript text, nothing else.`;
// The guarantee: the same words in the same order once case and punctuation are ignored, except that a word said
// twice in a row may be kept once. A model that changes anything else is not trusted.
export const sameWords = (a, b) => {
  const n = s => (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w, i, all) => w !== all[i - 1]).join(' ');
  return n(a) === n(b);
};
// "de de de cosas" -> "de cosas". Letters only, so repeated digits (a phone number) are left alone.
export const unstutter = t => t.replace(/(?<![\p{L}\p{N}])(\p{L}+)(?:[\s,]+\1)+(?![\p{L}\p{N}])/giu, '$1');
// Whisper starts every short segment with a capital, mid-sentence or not. Where the previous segment did not end a
// sentence, the next one starts lower case (an acronym, or English "I", keeps its capital).
export const calm = segments => segments.map((s, i) => {
  const prev = segments[i - 1]?.text.trim();
  return !prev || segments[i - 1].speaker !== s.speaker || /[.?!…]$/.test(prev) || /^(\p{Lu}{2}|I\b)/u.test(s.text) ? s : { ...s, text: s.text[0].toLowerCase() + s.text.slice(1) };
});
export function chunks(segments, max = 1200) {
  const out = []; let cur = '';
  for (const s of segments) {
    if (cur && cur.length + s.text.length > max) { out.push(cur); cur = ''; }
    cur += (cur ? ' ' : '') + s.text;
  }
  if (cur) out.push(cur);
  return out;
}
// Chunks are cut at arbitrary points, so a paragraph left open at the end of one continues into the next.
export function joinParas(parts) {
  const out = [];
  for (const ps of parts) ps.forEach((p, i) => {
    if (i === 0 && out.length && !/[.?!…"”»)]$/.test(out.at(-1))) out[out.length - 1] += ' ' + p; else out.push(p);
  });
  return out;
}
// Models rarely break paragraphs on their own, so long ones are split at sentence ends into readable blocks.
export function reflow(paras, target = 450) {
  return paras.flatMap(p => {
    const out = []; let cur = '';
    for (const s of p.split(/(?<=[.?!…])\s+/)) {
      if (cur && cur.length + s.length > target) { out.push(cur); cur = ''; }
      cur += (cur ? ' ' : '') + s;
    }
    return cur ? [...out, cur] : out;
  });
}
// The model takes about 11 GB, so it is in memory only while there is work for it: loaded when a job that wants
// paragraphs or a summary starts transcribing (it loads while Whisper runs), dropped when the last such job is finished.
// The short keep_alive values are the safety net: after a crash or restart Ollama lets go on its own within minutes.
let wanting = 0;
const setModel = keep_alive => { for (const model of new Set([POLISH_MODEL, SUMMARY_MODEL]))
  fetch(OLLAMA + '/api/generate', { method: 'POST', body: JSON.stringify({ model, keep_alive }) }).then(r => r.arrayBuffer()).catch(() => {}); };   // no prompt: load or unload only
const need = () => { if (wanting++ === 0) setModel('5m'); };
const release = () => { if (--wanting === 0) setModel(0); };
let polishing = Promise.resolve();   // one cleanup at a time, alongside the transcription worker
// One stretch of text through the model. Returns its paragraphs, or null if it changed any word.
// num_ctx 4096 on purpose: on this Mac the model writes about 1.6x faster than at 8192, and no call here needs more.
// maxTokens matters: left alone, the model sometimes keeps writing (it was seen producing 1,800 tokens for a passage
// that needs 350), which held up every paragraph and the summary behind it. A cut-off answer simply fails the word check.
let urgent = null;   // a live answer being written: people are waiting for it, so paragraphs and summaries hold their next request
async function ask(system, user, maxTokens, model = POLISH_MODEL) {
  while (urgent) await urgent;
  const r = await fetch(OLLAMA + '/api/chat', { method: 'POST', signal: AbortSignal.timeout(180e3), body: JSON.stringify({
    model, stream: false, keep_alive: '2m', options: { temperature: 0, num_ctx: 4096, num_predict: maxTokens },
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }) });
  if (!r.ok) throw new Error('ollama answered ' + r.status);
  return (await r.json()).message.content.trim();
}
// Several chunks through the model at once, results in order. Measured 2.4x faster at 4 when Ollama runs with
// OLLAMA_NUM_PARALLEL=4 (see com.santi.transcribe-llm.plist); without that they simply wait their turn.
const PARALLEL = Number(env.POLISH_PARALLEL || 4);
export async function pool(items, fn, n = PARALLEL) {
  const out = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } }));
  return out;
}
// One stretch of text through the model. Returns its paragraphs, or null if it changed any word.
async function tidy(raw) {
  const letters = raw.replace(/[^\p{L}]/gu, '');
  const shouting = letters && letters.replace(/[^\p{Lu}]/gu, '').length / letters.length > 0.8;   // ALL CAPS in: models keep it, so hand it over lowercased
  const out = await ask(POLISH_PROMPT, shouting ? raw.toLowerCase() : raw, Math.ceil(raw.length / 2) + 60);   // about 1.5x what the same text needs
  return sameWords(out, raw) ? unstutter(out).split(/\n\s*\n/).map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean) : null;
}
// A summary is new text written by the model, so unlike the paragraphs it cannot be checked word for word. The page says so.
// Its sections depend on the recording: a meeting gets decisions and action items, a voice note may get only key points.
const SUMMARY_PROMPT = `You write a professional summary of a speech transcript. It may be a meeting, a call, an interview, a lecture or a voice note; work out which from the content.
Write the whole summary, section titles included, in {language}. Use only what is said: never invent names, roles, dates, numbers, tasks or decisions. {speakers}

Format:
- Begin with two or three plain sentences (no title, no bullets) saying what the recording is about and how it ends.
- Then section titles as lines starting with "## ", and under each, short lines starting with "- ".
- Include ONLY the sections the content supports, in this order. Leave a section out entirely if it would be empty or guessed; never write "none" or "not mentioned".
  - People: only if at least one person is named. Who is named, and what they are responsible for if it is stated.
  - Key points: the main things said.
  - Decisions: only what was explicitly decided.
  - Action items: one per line, starting with who will do it, then what, and by when if stated.
  - Open questions or risks: what is unresolved or could go wrong.
  - Dates and numbers: deadlines, amounts and figures mentioned.
- If the recording is something else (a tutorial, a story, a lecture), use the sections that fit it instead, such as steps or main ideas.
No preamble, no closing remarks, no bold text. Output only the summary.`;
// With labels the summary says [S1], [S2]: a fixed mark, whatever the language, that the page swaps for the name shown there.
const NO_LABELS = 'The transcript has no speaker labels, so name a person only when the transcript does; otherwise say "the speaker".';
const LABELS = 'Each line starts with a label for who is speaking: [S1], [S2] and so on. Say who said, decided or will do each thing by writing that label exactly as it is, brackets included. Never swap a label for a name: a name in the transcript is usually the person being spoken to or about.';
const NOTES_PROMPT = `These are notes from one part of a longer speech transcript, or the transcript part itself. List what matters as short lines starting with "- ", in {language}: main points, who said or will do what, decisions, open questions, and every date and number. Use only what is said; name a person only when the text does. {speakers} Output only the list.`;
// Models are loose with the format (a title as "People:" instead of "## People", bold marks). One shape goes out.
export const tidySummary = text => text.replace(/\*\*/g, '').split('\n').map(l => l.trim())
  .map(l => (/^#+\s*\S/.test(l) ? '## ' + l.replace(/^#+\s*/, '').replace(/:$/, '') : /^[^-•*].{1,48}:$/.test(l) ? '## ' + l.slice(0, -1) : l.replace(/^[•*]\s+/, '- ')))
  .join('\n').replace(/\n{3,}/g, '\n\n').trim();
// Text is split into parts that fit the model's window (6000 characters is roughly 2000 tokens).
export function parts(text, max = 6000) {
  const out = [];
  for (let rest = text; rest; ) {
    const nl = rest.lastIndexOf('\n', max), sp = nl > max / 2 ? nl : rest.lastIndexOf(' ', max);   // at a line end when one is near, so a line keeps its speaker
    const cut = rest.length <= max ? rest.length : sp > 0 ? sp : max;   // no space to cut at: cut hard
    out.push(rest.slice(0, cut).trim()); rest = rest.slice(cut).trim();
  }
  return out;
}
async function summarize(job) {
  let language = 'the same language as the transcript';
  try { language = new Intl.DisplayNames(['en'], { type: 'language' }).of(job.result.language) || language; } catch {}   // "es" -> "Spanish"
  const turns = turnsOf(job.result.segments), labelled = turns.length > 1;
  const say = prompt => prompt.replace('{language}', language).replace('{speakers}', labelled ? LABELS : prompt === SUMMARY_PROMPT ? NO_LABELS : '');
  let text = labelled ? turns.flatMap(t => chunks(t.segments).map(c => `[S${t.speaker}] ${c}`)).join('\n') : chunks(job.result.segments, 6000).join('\n');
  // Long recording: notes per part, then notes of the notes, until what is left fits in one call.
  while (text.length > 6000) {
    if (!jobs.has(job.id)) return undefined;
    text = (await pool(parts(text), c => ask(say(NOTES_PROMPT), c, 400, SUMMARY_MODEL))).join('\n');
  }
  return tidySummary(await ask(say(SUMMARY_PROMPT), text, 800, SUMMARY_MODEL));
}
async function polish(job) {
  const p = job.polish, t0 = Date.now();
  let kept = 0, total = 0, done = 0;
  p.status = 'running';
  // The summary is written at the same time as the paragraphs, not after them, and each shows up as soon as it is ready.
  const summary = p.summary && summarize(job).then(t => { if (!t && jobs.has(job.id)) throw new Error('empty'); p.summaryText = t; })
    .catch(e => { console.error('summary:', e.message); p.summaryError = 'the summary could not be written'; });
  try {
    // Each person's turn is tidied on its own, so a paragraph never holds two people.
    const turns = turnsOf(job.result.segments), cut = segs => turnsOf(segs).flatMap((t, turn) => chunks(t.segments).map(raw => ({ raw, turn })));
    const cs = p.paras ? cut(job.result.segments) : [];
    const plain = cut(calm(job.result.segments));   // same cuts (only case differs): what is shown where the model's version is rejected
    const out = await pool(cs, async ({ raw }, n) => {
      if (!jobs.has(job.id)) return [raw];   // deleted or cancelled meanwhile: stop asking the model
      if (turns.length > 1 && raw.length < 120) { p.progress = ++done / cs.length; return [unstutter(plain[n].raw)]; }   // "Yes, exactly.": nothing to tidy, and a meeting has hundreds
      let ps = await tidy(raw), ok = ps ? raw.length : 0;
      if (!ps) {   // a word changed somewhere: try the two halves on their own, and keep Whisper's text for whichever still fails
        const cut = raw.indexOf(' ', raw.length >> 1);
        ps = [];
        for (const [from, to] of cut < 0 ? [[0, raw.length]] : [[0, cut], [cut + 1, raw.length]]) {
          const half = raw.slice(from, to), h = cut < 0 ? null : await tidy(half);
          if (h) ok += half.length;
          ps = joinParas([ps, h || [unstutter(plain[n].raw.slice(from, to))]]);
        }
      }
      total += raw.length; kept += ok;
      p.progress = ++done / cs.length;
      return ps;
    });
    if (!jobs.has(job.id)) return;
    if (p.paras) {
      const said = turns.map((t, i) => reflow(joinParas(out.filter((_, n) => cs[n].turn === i))));
      if (turns.length > 1) p.paragraphSpeakers = said.flatMap((ps, i) => ps.map(() => turns[i].speaker));
      p.paragraphs = said.flat();
    }   // available to the page right away, while the summary is written
    await summary;
    p.status = 'done';
    console.log(`polish done ${Math.round((Date.now() - t0) / 1000)}s` + (total ? `, model text kept for ${Math.round(100 * kept / total)}%` : ''));
  } catch (e) { console.error('polish:', e.message); p.status = 'failed'; }
  finally { release(); }
}
async function pump() {
  if (running || !queue.length) return;
  const job = running = queue.shift();
  job.status = 'processing';
  if (job.polish) need();
  try {
    job.result = await transcribe(job); job.status = 'done';
    if (job.polish) polishing = polishing.then(() => polish(job));   // the transcript is already available; paragraphs follow
  }
  catch (e) { job.status = 'error'; job.error = e.message; job.code = e.shown ? e.code : 'transcription_failed'; if (job.polish) release(); }   // failed or cancelled: nothing left for the model to do
  job.finished = Date.now();
  console.log(`job ${job.status} ${job.result?.duration ?? 0}s ${job.donor ? 'donor' : 'free'}`);   // counts only, nothing personal
  if (job.status === 'done') { count('done'); count('minutes', job.result.duration / 60); } else count('failed');
  running = null;
  pump();
}

// ---- subtitles and plain text -------------------------------------------------
const cueTime = (t, dot) => {   // rounded once, as a whole, so 59.9996 becomes 00:01:00 and never 00:00:60
  const ms = Math.round(t * 1000), two = n => String(n).padStart(2, '0');
  return `${two(Math.floor(ms / 3600e3))}:${two(Math.floor(ms / 60e3) % 60)}:${two(Math.floor(ms / 1000) % 60)}${dot}${String(ms % 1000).padStart(3, '0')}`;
};
const cueText = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const FILES = {
  srt: ['application/x-subrip; charset=utf-8', r => r.segments.map((s, i) => `${i + 1}\n${cueTime(s.start, ',')} --> ${cueTime(s.end, ',')}\n${s.speaker ? `Speaker ${s.speaker}: ` : ''}${s.text}\n`).join('\n')],
  vtt: ['text/vtt', r => 'WEBVTT\n\n' + r.segments.map(s => `${cueTime(s.start, '.')} --> ${cueTime(s.end, '.')}\n${s.speaker ? `<v Speaker ${s.speaker}>` : ''}${cueText(s.text)}\n`).join('\n')],
  txt: ['text/plain', r => r.segments.map(s => (s.speaker ? `Speaker ${s.speaker}: ` : '') + s.text).join('\n') + '\n'],
};

// ---- live meetings: captions while people talk, and answers to the questions they ask ------------
// The page sends 16 kHz mono PCM a few times a second, one stream per source: "you" (microphone) and "others" (the call's
// tab). Each stream is cut into utterances at pauses. The one being spoken is captioned again and again as it grows (grey
// on the page until two passes agree), and once more in full when it ends. Everything is in memory, audio included.
// ponytail: one meeting at a time on one engine. A second one needs a second whisper-server and a share of the GPU.
const HZ = 16000, FRAME = 320;        // 20 ms, the step in which loudness is judged
const PAUSE = 30, LONG = 12 * 50;     // in frames: 0.6 s of quiet ends an utterance; one longer than 12 s is cut at its quietest point
const MEETING_TTL = 60e3;             // no page connected and no audio for this long: the meeting is over
let meeting = null;

// Cuts one stream into utterances. push() takes Int16 samples and returns the utterances that ended.
export function cutter() {
  let rest = new Int16Array(0), frames = [], loud = [], quiet = 0, floor = 0.002, pos = 0;   // pos: samples up to the end of `frames`
  const join = fs => { const out = new Int16Array(fs.length * FRAME); fs.forEach((f, i) => out.set(f, i * FRAME)); return out; };
  const start = () => (pos - frames.length * FRAME) / HZ;
  const take = n => {   // the first n frames leave as an utterance
    const u = { start: start(), pcm: join(frames.slice(0, n)) };
    frames = frames.slice(n); loud = loud.slice(n);
    return u;
  };
  const talking = () => loud.filter(Boolean).length >= 5;   // under 0.1 s of sound is a click, not a word
  return {
    get end() { return pos + rest.length; },
    skip(to) { const out = this.flush(); pos = to; return out; },   // audio that never arrived
    open() { return talking() ? { start: start(), pcm: join(frames) } : null; },
    flush() { const out = talking() ? [take(frames.length)] : []; frames = []; loud = []; rest = new Int16Array(0); quiet = 0; return out; },
    push(pcm) {
      const all = new Int16Array(rest.length + pcm.length), out = [];
      all.set(rest); all.set(pcm, rest.length);
      let i = 0;
      for (; i + FRAME <= all.length; i += FRAME) {
        const f = all.slice(i, i + FRAME);
        let sum = 0; for (const x of f) sum += x * x;
        const rms = Math.sqrt(sum / FRAME) / 32768;
        floor = rms < floor ? Math.max(rms, 0.0005) : floor * 1.002;   // follows the room down at once and up slowly (about 10% a second)
        const v = rms > Math.max(0.004, floor * 3) ? rms : 0;
        frames.push(f); loud.push(v); pos += FRAME; quiet = v ? 0 : quiet + 1;
        if (!talking()) { if (quiet > 15) { frames = frames.slice(-15); loud = loud.slice(-15); } }   // waiting: keep 0.3 s, so a first soft consonant is not lost
        else if (quiet >= PAUSE) { out.push(take(frames.length)); quiet = 0; }
        else if (frames.length >= LONG) {
          let at = LONG - 200; for (let k = at; k < frames.length; k++) if (loud[k] < loud[at]) at = k;
          out.push(take(at + 1));
        }
      }
      rest = all.slice(i);
      return out;
    },
  };
}
export function wav(pcm) {
  const h = Buffer.alloc(44), n = pcm.length * 2;
  h.write('RIFF', 0); h.writeUInt32LE(36 + n, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(HZ, 24); h.writeUInt32LE(HZ * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(n, 40);
  return Buffer.concat([h, Buffer.from(pcm.buffer, pcm.byteOffset, n)]);
}
const wordsOf = t => t.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
// How much of the new text the previous pass already said: that part will not change any more, so it is shown as settled.
export function settled(prev, next) {
  const a = prev.split(' '), b = next.split(' '); let n = 0;
  while (n < a.length && n < b.length && wordsOf(a[n]).join() === wordsOf(b[n]).join()) n++;
  return b.slice(0, n).join(' ').length;
}
// The microphone also hears the call when no headphones are used. Same words at the same time = the same speech.
export const echoes = (you, others) => {
  if (you.start > others.end + 1.5 || others.start > you.end + 1.5) return false;
  const w = wordsOf(you.text), o = new Set(wordsOf(others.text));
  return w.length > 0 && w.filter(x => o.has(x)).length / w.length >= 0.7;
};
export const questions = text => (text.match(/[^.?!…]+(?:[.,]\d[^.?!…]*)*\?/g) || []).map(q => q.trim()).filter(q => wordsOf(q).length >= 3);

export const answerPrompt = notes => `You sit in on a live meeting and help the listener by answering factual questions the moment they are asked. You get ${notes ? "the listener's notes, " : ''}the captions so far (each line starts with its time) and the question somebody just asked.

Reply in two or three lines.
Line 1 is exactly one of:
${notes ? 'NOTES - the answer is written in the notes.\n' : ''}MEETING 00:00 - the answer was already said in the captions, before the question; put the time of that line.
GENERAL - a stable, well-known fact (geography, history, science, definitions, how a common technology works) or simple arithmetic.
SKIP - everything else: small talk, rhetorical questions, opinions, feelings, plans or decisions nobody has stated, whether people can hear or see something, and any price, limit, version or recent fact about a company or product that is not in the ${notes ? 'notes or ' : ''}captions.
Line 2: the answer, as short as possible, under 12 words.
Line 3, only if it helps: one sentence of explanation.
Look in ${notes ? 'the notes first, then ' : ''}the captions, then general knowledge. Never invent. Write lines 2 and 3 in the language of the question.`;
// "The captions do not say" is not an answer.
const NO_IDEA = /\b(not|isn't|wasn't|aren't|don't|doesn't|didn't|cannot|can't|never)\b.{0,30}\b(provided|mentioned|stated|specified|say|said|known?|sure|available|discussed|find|determine)\b|\bno (se|está|hay|lo|tengo|puedo)\b.{0,30}(menciona|indica|especifica|dijo|dice|sabe|sé|información|proporciona|determinar)|\bunknown\b/i;
// The model's reply. null: nothing to show (yet, or at all). A time it cites must be a line from before the question.
export function parseAnswer(raw, times, notes = true) {
  const [tag = '', ...rest] = raw.split('\n').map(l => l.trim()).filter(Boolean), m = /^(NOTES|MEETING|GENERAL)\b\W*(\d+:\d\d(?::\d\d)?)?\W*(.*)$/.exec(tag);
  if (m?.[3] && raw.trimStart().includes('\n')) rest.unshift(m[3]);   // it wrote the answer on the first line
  const [text, ...more] = rest;
  if (!m || !text || NO_IDEA.test(text) || (m[1] === 'NOTES' && !notes)) return null;   // notes that do not exist: made up
  const said = m[1] === 'MEETING';
  if (said && !times.includes(m[2])) return null;   // it points at a line that does not exist, or at the question itself: made up
  return { from: said ? 'meeting' : m[1] === 'NOTES' ? 'notes' : 'general', ...(said && { at: m[2] }), text, more: said ? '' : more.join(' ') };   // "this was said earlier" adds nothing next to the time
}
const stamp = s => { s = Math.floor(s); const h = Math.floor(s / 3600), two = n => String(n).padStart(2, '0'); return (h ? h + ':' : '') + two(Math.floor(s / 60) % 60) + ':' + two(s % 60); };
// What fits in the model's window: the latest lines, and older ones that share the question's words.
export function relevant(lines, question, max = 6000) {
  const q = new Set(wordsOf(question).filter(w => w.length > 3)), score = l => wordsOf(l.text).filter(w => q.has(w)).length;
  const picked = new Set(); let size = 0;
  const add = l => { if (!picked.has(l) && size + l.text.length + 10 <= max) { picked.add(l); size += l.text.length + 10; } };
  lines.slice(-12).reverse().forEach(add);
  lines.map(l => [score(l), l]).filter(x => x[0]).sort((a, b) => b[0] - a[0]).forEach(x => add(x[1]));
  [...lines].reverse().forEach(add);
  return lines.filter(l => picked.has(l));
}

const freePort = () => new Promise((resolve, reject) => { const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function engine(m) {   // starts whisper-server, or starts it again if it died
  if (m.proc && m.proc.exitCode === null && !m.proc.signalCode) return;
  m.port = await freePort();
  if (m.over) return;
  m.proc = spawn(WHISPER_SERVER, ['-m', MODEL, '--host', '127.0.0.1', '--port', String(m.port), '-t', '4', '-sns'], { stdio: 'ignore', env: CHILD_ENV });   // its output holds the captions: never logged
  m.proc.on('error', e => { console.error('whisper-server:', e.message); m.proc = null; });
}
async function hear(m, pcm, last) {
  for (let tries = 0; ; tries++) {
    try {
      await engine(m);
      const f = new FormData();
      f.append('file', new Blob([wav(pcm)]), 'a.wav');
      for (const [k, v] of Object.entries({ temperature: '0', response_format: 'verbose_json', language: m.lang,
        no_language_probabilities: 'true',   // otherwise verbose_json lists every language's odds, a second pass over the audio
        // Whisper always looks at 30 s, mostly silence here. A window that fits the utterance is about 2x faster; the final pass gets more room.
        audio_ctx: String(Math.min(1500, Math.max(last ? 768 : 384, Math.ceil(pcm.length / HZ * 50) + 128))) })) f.append(k, v);
      const r = await fetch(`http://127.0.0.1:${m.port}/inference`, { method: 'POST', body: f, signal: AbortSignal.timeout(20e3) });
      if (!r.ok) throw new Error('whisper-server answered ' + r.status);
      const j = await r.json();
      const text = (j.segments || []).filter(s => !(s.no_speech_prob > 0.6 && s.avg_logprob < -0.5)).map(s => s.text.trim()).join(' ')
        .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪/g, '').replace(/\s+/g, ' ').trim();   // [Music], (coughs)
      return { text, language: j.detected_language || j.language };
    } catch (e) {
      if (m.dead || tries >= 40) throw e;
      await sleep(250);   // it needs a couple of seconds to load the model
    }
  }
}
const LANG_CODE = { english: 'en', spanish: 'es' };
const tell = (m, type, data) => { for (const r of m.pages) r.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); };
function keep(m, line) {   // a finished line: store it, drop echoes, look for questions
  const old = m.lines.findIndex(l => l.id === line.id);
  if (!line.text) { if (old >= 0) m.lines.splice(old, 1); return tell(m, 'line', { id: line.id, gone: true }); }
  if (old >= 0) m.lines[old] = line; else m.lines.push(line);
  m.lines.sort((a, b) => a.start - b.start);
  for (const o of m.lines.filter(l => l.done && l.src !== line.src)) {
    const [you, others] = line.src === 'you' ? [line, o] : [o, line];
    if (!echoes(you, others)) continue;
    m.lines = m.lines.filter(l => l !== you); tell(m, 'line', { id: you.id, gone: true });
    if (you === line) return;
  }
  tell(m, 'line', line);
  if (!m.answers) return;
  const prev = m.lines.filter(l => l.done && l.src === line.src && l.start < line.start).at(-1);
  const text = prev && line.start - prev.end < 4 && !/[.?!…]$/.test(prev.text) ? prev.text + ' ' + line.text : line.text;   // a question said in two breaths
  for (const q of questions(text)) {
    const same = wordsOf(q).join(' ');
    if (m.asked.has(same)) continue;
    m.asked.add(same);
    m.answering = m.answering.then(() => answer(m, q, line)).catch(e => console.error('answer:', e.message));
  }
}
async function answer(m, q, line) {
  if (m.over) return;
  const a = { id: 'a' + ++m.n, line: line.id, q, start: line.start, text: '' };
  const lines = relevant(m.lines.filter(l => l.done && l.start <= line.start), q), times = lines.filter(l => l.id !== line.id).map(l => stamp(l.start));
  const user = (m.notes ? `Notes:\n${m.notes}\n\n` : '') + `Captions:\n${lines.map(l => `${stamp(l.start)} ${l.src === 'you' ? 'Listener' : 'Other'}: ${l.text}`).join('\n')}\n\nQuestion just asked: ${q}\n(Answer in the language of this question. If it is about a company's or product's price, limit, plan or version and the ${m.notes ? 'notes or ' : ''}captions do not say it: SKIP.)`;
  let raw = '', got = null, free, shown = false;
  urgent = new Promise(r => { free = r; });
  try {
    // num_ctx as everywhere else: a different one would make Ollama load the model again.
    const r = await fetch(OLLAMA + '/api/chat', { method: 'POST', signal: AbortSignal.any([m.stop.signal, AbortSignal.timeout(45e3)]), body: JSON.stringify({ model: POLISH_MODEL, stream: true, keep_alive: '5m',
      options: { temperature: 0, num_ctx: 4096, num_predict: 160 }, messages: [{ role: 'system', content: answerPrompt(m.notes) }, { role: 'user', content: user }] }) });
    if (!r.ok) throw new Error('ollama answered ' + r.status);
    let buf = ''; const dec = new TextDecoder();
    for await (const c of r.body) {
      buf += dec.decode(c, { stream: true });
      const parts = buf.split('\n'); buf = parts.pop();
      for (const p of parts) if (p.trim()) raw += JSON.parse(p).message?.content || '';
      if (/^\s*SKIP/.test(raw)) break;
      // Finished lines only: the answer appears whole, then its explanation. Before that, a first line that promises an answer.
      const whole = raw.slice(0, raw.lastIndexOf('\n') + 1), now = parseAnswer(whole, times, !!m.notes);
      if (!shown && whole.trim() && parseAnswer(whole + '\n...', times, !!m.notes)) { shown = true; tell(m, 'answer', a); }
      if (now && JSON.stringify(now) !== JSON.stringify(got)) tell(m, 'answer', { ...a, ...(got = now) });
    }
    if (buf.trim()) raw += JSON.parse(buf).message?.content || '';
    got = parseAnswer(raw, times, !!m.notes);   // the last line, which may end without a line break
  } catch (e) { if (!m.over) console.error('answer:', e.message); }
  finally { urgent = null; free(); }
  if (!got) return tell(m, 'answer', { id: a.id, gone: true });
  Object.assign(a, got, { done: true });
  m.said.push(a); tell(m, 'answer', a);
}
// On Auto the language is detected once, from the first few words, and kept: detecting doubles the time of every pass.
function spoken(m, h, words) { if (m.auto && wordsOf(h.text).length >= words && LANG_CODE[h.language]) { m.lang = LANG_CODE[h.language]; m.auto = false; } }
// The caption loop: finished utterances first, in order; otherwise the open one with the most unheard audio.
async function captions(m) {
  while (!m.dead) {
    const u = m.ended.shift();
    try {
      if (u) {
        const h = await hear(m, u.pcm, true);
        spoken(m, h, 4);
        m.language ||= LANG_CODE[h.language] || (/^\w\w$/.test(h.language || '') ? h.language : '');
        keep(m, { id: u.id, src: u.src, start: u.start, end: u.start + u.pcm.length / HZ, text: h.text, done: true });
        continue;
      }
      const next = Object.entries(m.src).map(([src, s]) => ({ src, s, o: s.cut.open() })).filter(x => x.o && x.o.pcm.length - x.s.heard >= HZ * 0.3)
        .sort((a, b) => (b.o.pcm.length - b.s.heard) - (a.o.pcm.length - a.s.heard))[0];
      if (!next) { if (m.over) return; await new Promise(r => { m.wake = r; }); continue; }
      const { src, s, o } = next, id = s.id;
      s.heard = o.pcm.length;
      const h = await hear(m, o.pcm, false);
      if (o.pcm.length > 3 * HZ) spoken(m, h, 6);
      if (s.id === id && h.text) { tell(m, 'line', { id, src, start: o.start, end: o.start + o.pcm.length / HZ, text: h.text, sure: settled(s.text, h.text) }); s.text = h.text; }   // still being spoken
    } catch (e) {
      console.error('captions:', e.message);
      tell(m, 'trouble', {});
      if (u && !m.dead) m.ended.unshift(u);   // keep the words: try this one again
      if (m.over || ++m.failed > 5) return;
      await sleep(1000);
    }
  }
}
function feed(m, src, at, pcm) {
  const s = m.src[src] ??= { cut: cutter(), id: src + '0', n: 0, heard: 0, text: '' };
  const took = us => { for (const u of us) { m.ended.push({ ...u, src, id: s.id }); s.id = src + ++s.n; s.heard = 0; s.text = ''; } };
  if (at > s.cut.end) took(s.cut.skip(at));
  took(s.cut.push(pcm.subarray(Math.min(pcm.length, s.cut.end - at))));   // a request sent twice: only what is new
  m.seen = Date.now(); m.wake?.();
}
async function endMeeting(m) {
  if (m.over) return m.over;
  let done; m.over = new Promise(r => { done = r; });
  clearInterval(m.timer);
  for (const [src, s] of Object.entries(m.src)) for (const u of s.cut.flush()) m.ended.push({ ...u, src, id: s.id });
  m.wake?.();
  await Promise.race([m.loop, sleep(30e3)]);
  await Promise.race([m.answering, sleep(5e3)]);
  m.dead = true; m.stop.abort(); m.proc?.kill();
  for (const r of m.pages) r.end();
  m.pages.clear();
  if (meeting === m) meeting = null;
  const lines = m.lines, seconds = Math.round(Math.max(0, ...lines.map(l => l.end)));
  count('done'); count('minutes', seconds / 60);
  console.log(`meeting done ${seconds}s`);
  // The summary goes through the same queue as a file's, and the page collects it the same way.
  if (lines.length && POLISH_MODEL) {
    const job = { id: m.id, status: 'done', donor: true, owner: m.owner, finished: Date.now(), polish: { status: 'queued', progress: 0, paras: false, summary: true },
      result: { language: m.language || 'en', duration: seconds, segments: lines.map(({ start, end, text }) => ({ start, end, text })), text: lines.map(l => l.text).join('\n') } };
    jobs.set(job.id, job); need();
    polishing = polishing.then(() => polish(job));
  }
  if (m.answers) release();
  done({ language: m.language || 'en', duration: seconds, lines, answers: m.said, summary: lines.length > 0 && !!POLISH_MODEL });
  return m.over;
}
function startMeeting(owner, { language, mixed, answers, notes }) {
  const m = meeting = { id: crypto.randomUUID(), owner, lang: language, auto: language === 'auto' && !mixed, language: language === 'auto' ? '' : language, answers: !!answers && !!POLISH_MODEL, notes,
    src: {}, ended: [], lines: [], said: [], asked: new Set(), pages: new Set(), n: 0, failed: 0, answering: Promise.resolve(), stop: new AbortController(), born: Date.now(), seen: Date.now() };
  if (m.answers) {   // load the model and have it read its instructions now, so the first question does not wait for that
    need();
    fetch(OLLAMA + '/api/chat', { method: 'POST', signal: m.stop.signal, body: JSON.stringify({ model: POLISH_MODEL, stream: false, keep_alive: '5m', options: { temperature: 0, num_ctx: 4096, num_predict: 1 },
      messages: [{ role: 'system', content: answerPrompt(notes) }, { role: 'user', content: 'Captions:' }] }) }).then(r => r.arrayBuffer()).catch(() => {});
  }
  m.loop = engine(m).then(() => captions(m)).catch(e => console.error('captions:', e.message));
  m.timer = setInterval(() => {
    const now = Date.now();
    if ((!m.pages.size && now - m.seen > MEETING_TTL) || now - m.born > MEETING_MAX * 1000) return void endMeeting(m);
    for (const r of m.pages) r.write(': still here\n\n');   // or Cloudflare closes a stream that is silent for 100 s
    if (m.answers) setModel('5m');   // keep the model loaded between questions
  }, 25e3);
  m.timer.unref();
  count('jobs', 1, owner); count('donorJobs');
  return m;
}
process.on('exit', () => meeting?.proc?.kill());

// ---- pages: index.html filled from pages.json, once, at start ---------------
const fill = (tpl, vars) => tpl.replace(/\{\{(\w+)\}\}/g, (m, k) => vars[k] ?? m);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const json = v => JSON.stringify(v).replace(/</g, '\\u003c');
const ICON = d => `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = [
  '<path d="M4 10v4M8 6v12M12 3v18M16 8v8M20 11v2"/>',                                              // waveform
  '<path d="M12 3l8 3v6c0 4.500-3.200 7.800-8 9-4.800-1.200-8-4.500-8-9V6z"/><path d="M9 12l2 2 4-4"/>',   // shield
  '<circle cx="12" cy="12" r="9"/><path d="M9.500 9.500a2.500 2.500 0 1 1 3.500 2.300c-.700.400-1 1-1 1.700M12 17v.500"/>',   // question
];
export function buildPages() {
  const tpl = fs.readFileSync(path.join(DIR, 'index.html'), 'utf8');
  const { strings, pages } = JSON.parse(fs.readFileSync(path.join(DIR, 'pages.json'), 'utf8'));
  const shrinkV = crypto.createHash('sha256').update(fs.readFileSync(path.join(DIR, 'public/shrink.js'))).digest('hex').slice(0, 8);   // /public is cached for a day; a changed file gets a new address
  const liveV = crypto.createHash('sha256').update(fs.readFileSync(path.join(DIR, 'public/live.js'))).digest('hex').slice(0, 8);
  const out = new Map();
  for (const p of pages) {
    const url = ORIGIN + (p.path === '/' ? '/' : p.path), alt = pages.find(x => x.path === p.alt);
    const hreflang = alt ? [p, alt].map(x => `<link rel="alternate" hreflang="${x.lang}" href="${ORIGIN}${x.path}">`).join('\n')
      + `\n<link rel="alternate" hreflang="x-default" href="${ORIGIN}${p.lang === 'en' ? p.path : alt.path}">` : '';
    const content = (p.sections || []).map((s, i) => `<section class="card prose"><h2>${ICON(ICONS[i % 2])}${s.h}</h2>${s.p.map(t => `<p>${t}</p>`).join('')}</section>`).join('\n')
      + (p.faq ? `\n<section class="card prose faq"><h2>${ICON(ICONS[2])}${strings[p.lang].faqTitle}</h2>${p.faq.map(f => `<details><summary>${f.q}</summary><p>${f.a}</p></details>`).join('')}</section>` : '');
    const ld = [{ '@context': 'https://schema.org', '@type': 'WebApplication', name: 'Transcribe', url, description: p.description,
      inLanguage: p.lang, applicationCategory: 'MultimediaApplication', operatingSystem: 'Any', isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' } }];
    if (p.faq) ld.push({ '@context': 'https://schema.org', '@type': 'FAQPage',
      mainEntity: p.faq.map(f => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a.replace(/<[^>]+>/g, '') } })) });
    const nav = pages.filter(x => x.lang === p.lang && x.path !== p.path).map(x => `<a href="${x.path}">${x.nav}</a>`).join('');
    out.set(p.path, fill(tpl, { ...strings[p.lang], shrinkV, liveV, lang: p.lang, title: esc(p.title), description: esc(p.description), h1: p.h1, sub: p.sub,
      canonical: url, hreflang, content, nav, jsonld: json(ld), T: json(strings[p.lang]), origin: ORIGIN, repo: REPO, coffee: COFFEE,
      home: p.lang === 'en' ? '/' : '/es', enPath: p.lang === 'en' ? p.path : alt?.path || '/', esPath: p.lang === 'es' ? p.path : alt?.path || '/es',
      enCur: p.lang === 'en' ? 'aria-current="page"' : '', esCur: p.lang === 'es' ? 'aria-current="page"' : '' }));
  }
  return out;
}
const DOCS = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Transcribe API docs: free audio transcription API</title>
<meta name="description" content="Free REST API for audio transcription with Whisper. No API key needed: 3 files per hour, up to 3 hours each.">
<link rel="canonical" href="${ORIGIN}/docs"><link rel="icon" href="/public/favicon.svg"><link rel="stylesheet" href="/public/swagger-ui.css"></head>
<body><div id="ui"></div><script src="/public/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: '/openapi.json', dom_id: '#ui', deepLinking: true })</script></body></html>`;
const MIME = { '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

// ---- http -------------------------------------------------------------------
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; frame-ancestors 'none'";
const send = (res, code, body, type = 'application/json', extra = {}) => {
  const text = /^(text|application\/(json|xml))/.test(type);
  res.writeHead(code, { 'Content-Type': type + (text ? '; charset=utf-8' : ''), 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': CSP, ...extra });
  res.end(type === 'application/json' && typeof body !== 'string' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body);
};
const readBody = (req, max = 65536) => new Promise((resolve, reject) => {
  const chunks = []; let n = 0;
  req.on('data', c => { n += c.length; if (n > max) { reject(oops('body_too_large', 'too large', 413)); chunks.length = 0; } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});
const fail = (res, status, code, error, headers = {}, more = {}) => send(res, status, { error, code, ...more }, 'application/json', headers);
const parseBody = raw => {
  let b; try { b = JSON.parse(String(raw) || '{}'); } catch { /* answered below */ }
  if (!b || typeof b !== 'object') throw oops('bad_json', 'the body is not valid JSON');
  return b;
};
const bearer = req => /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
const limited = (res, lim, rate) => fail(res, 429, 'rate_limited', `limit of ${lim.limit} transcriptions per hour reached`, { ...rate, 'Retry-After': lim.retryAfter }, { retryAfter: lim.retryAfter });
// Bound to 127.0.0.1 behind the Cloudflare tunnel, so this header comes from Cloudflare, not the client.
const ip = req => req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
// Where Cloudflare says the caller is: always a country code; city, region, postal code and coordinates too if the
// "Add visitor location headers" managed transform is on. That is as fine as an IP address gets: the city, not the street.
const place = req => ['cf-ipcity', 'cf-region', 'cf-postal-code', 'cf-ipcountry', 'cf-iplatitude', 'cf-iplongitude'].map(h => req.headers[h]).filter(Boolean).map(s => { try { return decodeURIComponent(s); } catch { return s; } }).join(', ');
const isOwner = url => { const k = url.searchParams.get('key') || '', want = env.ADMIN_KEY || ''; return !!want && k.length === want.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(want)); };
const view = j => ({ id: j.id, status: j.status,
  ...(j.status === 'queued' && { position: queue.indexOf(j) + (running ? 1 : 0) }),
  ...(j.status === 'processing' && j.started != null && { progress: j.progress, eta: eta(j) }),
  ...(j.status === 'error' && { error: j.error, code: j.code }), ...j.result,
  ...(j.status === 'uploaded' && { expiresAt: new Date(j.held + HOLD_TTL).toISOString() }),
  ...(j.finished && { expiresAt: new Date(j.finished + RESULT_TTL).toISOString() }),
  ...(j.status === 'done' && j.polish && { polish: j.polish.status, polishProgress: j.polish.progress, ...(j.polish.paragraphs && { paragraphs: j.polish.paragraphs, paragraphSpeakers: j.polish.paragraphSpeakers }), ...(j.polish.summaryText && { summary: j.polish.summaryText }), ...(j.polish.summaryError && { summaryError: j.polish.summaryError }) }) });
// ?polish, ?polish=1: on. ?polish=0, ?polish=false: off.
export const flag = (q, name) => q.has(name) && !['0', 'false'].includes(q.get(name).toLowerCase());
// What the caller asked for. At /start, whatever is not mentioned stays as it was at upload.
export function options(q, before = {}) {
  const language = q.get('language') || before.language || 'auto';
  if (!ALL_LANGS.has(language)) throw oops('bad_language', 'language must be auto or a language code Whisper knows, such as en, es or fr');
  const prompt = q.has('prompt') ? q.get('prompt').replace(/\p{Cc}+/gu, ' ').trim() : before.prompt;
  if (prompt?.length > MAX_PROMPT) throw oops('prompt_too_long', `prompt can be up to ${MAX_PROMPT} characters`);
  const want = Object.fromEntries(['polish', 'summary', 'speakers'].map(k => [k, q.has(k) ? flag(q, k) : !!before.want?.[k]]));
  return { language, prompt, want, speakers: HAS_SPEAKERS && want.speakers,
    polish: POLISH_MODEL && (want.polish || want.summary) ? { status: 'queued', progress: 0, paras: want.polish, summary: want.summary } : undefined };
}
const settledJob = j => j.status === 'error' || (j.status === 'done' && (!j.polish || ['done', 'failed'].includes(j.polish.status)));

function statsPage() {
  const days = Object.keys(stats).sort().reverse(), cols = ['users', 'jobs', 'done', 'failed', 'minutes', 'donorJobs'];
  const total = Object.fromEntries(cols.map(c => [c, Math.round(days.reduce((n, d) => n + stats[d][c], 0))]));
  const row = (label, d) => `<tr><th>${label}</th>${cols.map(c => `<td>${d[c]}</td>`).join('')}</tr>`;
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Transcribe usage</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:32px auto;max-width:760px;padding:0 16px;color:#17171A}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}th,td{padding:8px 10px;border-bottom:1px solid #E6E4DE;text-align:right}th:first-child{text-align:left}thead th{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#5C5B66}p{color:#5C5B66}tfoot th,tfoot td{font-weight:700;border-top:2px solid #17171A}</style>
<h1>Transcribe usage</h1>
<p>Right now: ${running ? 1 : 0} transcribing, ${queue.length} waiting. Supporter keys: ${Object.keys(loadDonors()).length}.</p>
<table><thead><tr><th>Day (UTC)</th><th>Users</th><th>Jobs started</th><th>Finished</th><th>Failed or cancelled</th><th>Audio minutes</th><th>Supporter jobs</th></tr></thead>
<tbody>${days.slice(0, 60).map(d => row(d, stats[d])).join('') || '<tr><th>No jobs yet</th></tr>'}</tbody>
<tfoot>${row('All time', total)}</tfoot></table>
<p>Users are distinct callers per day, counted without storing who they are, so the all-time figure adds up the days: a person who comes back on three days counts three times. Page visits are not counted here; Cloudflare's analytics has those.</p>`;
}
export function createServer() {
  fs.rmSync(TMP, { recursive: true, force: true });   // audio left behind by a crash goes now
  fs.mkdirSync(TMP, { recursive: true });
  const pages = buildPages();
  const cached = { 'Cache-Control': 'public, max-age=300' };
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`
    + [...pages.keys(), '/docs'].map(p => `<url><loc>${ORIGIN}${p}</loc></url>`).join('\n') + '\n</urlset>\n';

  return http.createServer(async (req, res) => {
    if (!URL.canParse(req.url, 'http://x')) return fail(res, 400, 'bad_request', 'bad address');
    const url = new URL(req.url, 'http://x');
    const p = url.pathname.replace(/(.)\/$/, '$1');
    try {
      // The transcription API can be called from any web page. Keys and the webhook are not opened up.
      if (/^\/api\/(transcribe|jobs|usage)\b/.test(p)) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Expose-Headers', 'X-RateLimit-Limit, X-RateLimit-Remaining, Retry-After');
        if (req.method === 'OPTIONS') return send(res, 204, '', 'text/plain', { 'Access-Control-Allow-Methods': 'GET, POST, DELETE', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Max-Age': '86400' });
      }
      if (req.method === 'GET' && p === '/stats') {   // owner only: needs ADMIN_KEY from .env, and looks like any missing page without it
        if (!isOwner(url)) return fail(res, 404, 'not_found', 'not found');
        return send(res, 200, statsPage(), 'text/html', { 'X-Robots-Tag': 'noindex' });
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (pages.has(p)) return send(res, 200, pages.get(p), 'text/html', cached);
        if (p === '/docs') return send(res, 200, DOCS, 'text/html', cached);
        if (p === '/openapi.json') return send(res, 200, fs.readFileSync(path.join(DIR, 'openapi.json')), 'application/json', cached);
        if (p === '/robots.txt') return send(res, 200, `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${ORIGIN}/sitemap.xml\n`, 'text/plain', cached);
        if (p === '/sitemap.xml') return send(res, 200, sitemap, 'application/xml', cached);
        const asset = /^\/public\/([\w.-]+)$/.exec(p);   // flat folder, no slashes: nothing to traverse
        const file = asset && path.join(DIR, 'public', asset[1]);
        if (file && MIME[path.extname(file)] && fs.existsSync(file))
          return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)], { 'Cache-Control': 'public, max-age=86400' });
      }

      if (req.method === 'POST' && p === '/api/transcribe') {
        const opts = options(url.searchParams), key = bearer(req);
        if (key && !isDonorKey(key)) return fail(res, 401, 'unknown_key', 'unknown API key');
        if (Number(req.headers['content-length']) > MAX_BYTES) return fail(res, 413, 'file_too_large', 'file is larger than 100 MB');
        const hold = flag(url.searchParams, 'hold'), owner = key || ip(req);
        const held = [...jobs.values()].filter(j => j.status === 'uploaded');
        if (queue.length + uploading + held.length >= MAX_QUEUE) return fail(res, 503, 'queue_full', 'the queue is full, try again in a few minutes', { 'Retry-After': '120' });
        const lim = (l => (hold ? l.peek(owner) : l(owner)))(key ? limits.donor : limits.free);   // a held upload spends its slot when it is started
        const rate = { 'X-RateLimit-Limit': lim.limit, 'X-RateLimit-Remaining': lim.remaining };
        if (!lim.ok) return limited(res, lim, rate);
        const job = { id: crypto.randomUUID(), status: hold ? 'uploaded' : 'queued', ...opts, donor: !!key, owner, where: place(req) };
        job.file = path.join(TMP, job.id);
        let n = 0;
        uploading++;
        try {
          await pipeline(req, async function* (src) {
            for await (const c of src) { n += c.length; if (n > MAX_BYTES) throw oops('file_too_large', 'file is larger than 100 MB', 413); yield c; }
          }, fs.createWriteStream(job.file));
          if (!n) throw oops('empty_body', 'send the audio file as the request body');
        } catch (e) {
          fs.rmSync(job.file, { force: true });
          if (!e.shown) throw e;   // a full disk, or the caller hung up
          return fail(res, e.status, e.code, e.message, rate);
        } finally { uploading--; }
        jobs.set(job.id, job);
        if (hold) {
          // ponytail: one waiting upload per caller, so repeated uploads cannot fill the disk. They can still burn bandwidth; rate-limit uploads if that is abused.
          for (const j of held) if (j.owner === owner) { jobs.delete(j.id); fs.rmSync(j.file, { force: true }); }
          job.held = Date.now();
          return send(res, 202, view(job), 'application/json', rate);
        }
        enqueue(queue, job);
        count('jobs', 1, owner); if (job.donor) count('donorJobs');
        const body = view(job);
        pump();
        return send(res, 202, body, 'application/json', rate);
      }

      const go = /^\/api\/jobs\/([\w-]+)\/start$/.exec(p);
      if (go && req.method === 'POST') {
        const j = jobs.get(go[1]);
        if (!j) return fail(res, 404, 'not_found', 'no such upload (uploads that are not started are deleted after 10 minutes)');
        if (j.status !== 'uploaded') return fail(res, 409, 'already_started', 'this upload was already started');
        const opts = options(url.searchParams, j);
        const lim = (j.donor ? limits.donor : limits.free)(j.owner);
        const rate = { 'X-RateLimit-Limit': lim.limit, 'X-RateLimit-Remaining': lim.remaining };
        if (!lim.ok) return limited(res, lim, rate);
        Object.assign(j, { status: 'queued', ...opts });
        enqueue(queue, j);
        count('jobs', 1, j.owner); if (j.donor) count('donorJobs');
        const body = view(j);
        pump();
        return send(res, 200, body, 'application/json', rate);
      }

      // What the sidebar shows everyone: people on the site and the line. `wait` (seconds until a new file would start)
      // is only known when nothing is queued: a waiting file's length is not measured until its turn comes.
      // With the owner key (`npm run who`): the real figures, who is here and who is in line. Does not count as a visit.
      if (p === '/api/live' && req.method === 'GET' && isOwner(url)) {
        const job = j => ({ who: j.donor ? 'supporter' : j.owner, where: j.where, language: j.language, status: j.status, ...(j.status === 'processing' && j.started != null && { progress: Math.round(j.progress * 100) + '%' }) });
        return send(res, 200, { active: presence(), shown: here.size + padding(),
          people: [...here].map(([who, v]) => ({ who, where: v.where, seen: Math.round((Date.now() - v.t) / 1000) + 's ago', files: queue.filter(j => j.owner === who).length + (running?.owner === who ? 1 : 0) })),
          jobs: [running, ...queue].filter(Boolean).map(job) }, 'application/json', { 'Cache-Control': 'no-store' });
      }
      if (p === '/api/live' && req.method === 'GET') return send(res, 200, { active: presence(ip(req), Date.now(), 40e3, place(req)) + padding(), transcribing: running ? 1 : 0,
        waiting: new Set(queue.map(j => j.owner)).size, files: queue.length, ...(running && !queue.length && { wait: eta(running) }) },
        'application/json', { 'Cache-Control': 'no-store' });

      const one = /^\/api\/jobs\/([\w-]+)$/.exec(p);
      if (one && req.method === 'GET') {
        const format = url.searchParams.get('format') || 'json', wait = Number(url.searchParams.get('wait') || 0);
        if (format !== 'json' && !Object.hasOwn(FILES, format)) return fail(res, 400, 'bad_format', `format must be one of json, ${Object.keys(FILES).join(', ')}`);
        if (!Number.isInteger(wait) || wait < 0 || wait > MAX_WAIT) return fail(res, 400, 'bad_wait', `wait must be a whole number of seconds, up to ${MAX_WAIT}`);
        const file = FILES[format], ready = j => settledJob(j) || (file && j.status === 'done');   // a file needs only the transcript, not the paragraphs or summary
        const until = Date.now() + wait * 1000;
        let gone = false; res.on('close', () => { gone = true; });
        // ponytail: looks four times a second. Wake waiters from pump() and polish() instead if thousands ever wait at once.
        while (!gone && jobs.has(one[1]) && !ready(jobs.get(one[1])) && Date.now() < until) await sleep(250);
        if (gone) return;
        const j = jobs.get(one[1]);
        if (!j) return fail(res, 404, 'not_found', 'no such job (results are dropped one hour after they finish)');
        if (!file) return send(res, 200, view(j));
        if (j.status === 'error') return fail(res, 409, j.code, j.error);
        if (j.status !== 'done') return fail(res, 409, 'not_ready', 'the transcript is not ready yet');
        return send(res, 200, file[1](j.result), file[0]);
      }
      if (one && req.method === 'DELETE') {
        const j = jobs.get(one[1]);
        if (!j) return fail(res, 404, 'not_found', 'no such job');
        jobs.delete(j.id);
        const i = queue.indexOf(j);
        if (i >= 0) queue.splice(i, 1);
        if (i >= 0 || j.status === 'uploaded') fs.rmSync(j.file, { force: true });
        if (running === j) j.procs?.forEach(c => c.kill());     // cancelled mid-run: stop working on it now; transcribe()'s finally deletes the audio
        return send(res, 200, { ok: true });
      }

      if (p === '/api/usage' && req.method === 'GET') {
        const key = bearer(req);
        if (key && !isDonorKey(key)) return fail(res, 401, 'unknown_key', 'unknown API key');
        const { limit, remaining, resetAt } = (key ? limits.donor : limits.free).peek(key || ip(req));
        return send(res, 200, { limit, remaining, resetAt, supporter: !!key });
      }

      // Live meetings, for supporters. The key opens a meeting; after that its random id is what gives access to it.
      if (p === '/api/meetings' && req.method === 'POST') {
        const key = bearer(req);
        if (!key || !isDonorKey(key)) return fail(res, 401, 'key_needed', 'live meetings need a supporter key');
        const b = parseBody(await readBody(req)), language = b.language || 'auto';
        if (!LANGS.includes(language)) return fail(res, 400, 'bad_language', `language must be one of ${LANGS.join(', ')}`);
        if (meeting && meeting.owner === key && !meeting.pages.size) await endMeeting(meeting);   // their own, left behind by a closed tab
        if (meeting) return fail(res, 409, 'meeting_busy', 'another meeting is being captioned right now');
        const m = startMeeting(key, { language, mixed: !!b.mixed, answers: b.answers !== false, notes: String(b.notes || '').trim().slice(0, 4000) });
        return send(res, 201, { id: m.id, answers: m.answers });
      }
      const meet = /^\/api\/meetings\/([\w-]+)\/(audio|events|end)$/.exec(p);
      if (meet) {
        const m = meeting?.id === meet[1] ? meeting : null;
        if (!m) return fail(res, 404, 'meeting_over', 'this meeting is over');
        if (meet[2] === 'events' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
          m.pages.add(res); res.on('close', () => { m.pages.delete(res); m.seen = Date.now(); });
          res.write(': hello\n\n');
          for (const l of m.lines) res.write(`event: line\ndata: ${JSON.stringify(l)}\n\n`);   // a page that lost its connection gets everything again
          for (const a of m.said) res.write(`event: answer\ndata: ${JSON.stringify(a)}\n\n`);
          return;
        }
        if (meet[2] === 'audio' && req.method === 'POST') {
          const src = url.searchParams.get('src'), at = Number(url.searchParams.get('at'));
          if (!['you', 'others'].includes(src) || !Number.isInteger(at) || at < 0 || at > MEETING_MAX * HZ) return fail(res, 400, 'bad_audio', 'bad audio');
          const b = await readBody(req, 1 << 20);
          if (m.over) return fail(res, 404, 'meeting_over', 'this meeting is over');
          feed(m, src, at, new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~1))));
          return send(res, 200, { ok: true });
        }
        if (meet[2] === 'end' && req.method === 'POST') return send(res, 200, await endMeeting(m));
      }

      if (req.method === 'POST' && p === '/api/claim') {
        // The key goes to the donor's inbox and never into the answer, which is the same, and as quick, whether or not there
        // was a donation: otherwise anyone could take a key, or find out who donated, by knowing an email.
        if (!MAIL_KEY || !MAIL_FROM) return fail(res, 503, 'mail_off', 'keys cannot be sent by email right now');
        const tooMany = lim => fail(res, 429, 'rate_limited', 'too many attempts, try again later', { 'Retry-After': lim.retryAfter }, { retryAfter: lim.retryAfter });
        const lim = limits.claim(ip(req));
        if (!lim.ok) return tooMany(lim);
        const { email, lang } = parseBody(await readBody(req));
        if (typeof email !== 'string' || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email) || email.length > 254) return fail(res, 400, 'bad_email', 'enter a valid email');
        const per = limits.mail(emailHash(email));
        if (!per.ok) return tooMany(per);
        const key = claim(email);
        if (key) mailKey(email.trim(), key, lang).catch(e => console.error('mail:', e.message));
        return send(res, 202, { ok: true });
      }

      if (req.method === 'POST' && p === '/api/bmc-webhook') {
        const raw = await readBody(req, 262144);
        if (!verifySig(raw, req.headers['x-signature-sha256'] || req.headers['x-bmc-signature'], env.BMC_WEBHOOK_SECRET)) return fail(res, 401, 'bad_signature', 'bad signature');
        const ev = parseBody(raw);
        const email = ev.data?.supporter_email;
        if (typeof email === 'string' && email.includes('@')) /refund/i.test(ev.type || '') ? revoke(email) : grant(email);
        return send(res, 200, { ok: true });
      }

      if (['/api/transcribe', '/api/meetings', '/api/claim', '/api/bmc-webhook'].includes(p))
        return fail(res, 405, 'method_not_allowed', 'this endpoint only accepts POST', { Allow: 'POST' });
      fail(res, 404, 'not_found', 'not found');
    } catch (e) {
      if (res.destroyed || res.socket?.destroyed) return;   // the caller hung up
      if (!e.shown) console.error('request:', e.message);
      if (res.headersSent) return void res.destroy();
      e.shown ? fail(res, e.status, e.code, e.message, e.status === 413 ? { Connection: 'close' } : {}) : fail(res, 500, 'server_error', 'something went wrong on the server');
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // One odd request must not take down everyone's waiting jobs (they live in memory): log it and keep serving.
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));   // so 'exit' runs and a meeting's engine is stopped too
  process.on('uncaughtException', e => console.error('uncaught:', e));
  process.on('unhandledRejection', e => console.error('unhandled:', e));
  setInterval(() => {
    const now = Date.now();
    for (const [id, j] of jobs) {
      if (j.finished && now - j.finished > RESULT_TTL && !(j.polish && j.status === 'done' && !['done', 'failed'].includes(j.polish.status))) jobs.delete(id);
      if (j.status === 'uploaded' && now - j.held > HOLD_TTL) { jobs.delete(id); fs.rmSync(j.file, { force: true }); }
    }
    for (const l of Object.values(limits)) l.sweep(now);
  }, 60e3).unref();
  // Always 127.0.0.1, never *:port. The Cloudflare tunnel is the only way in.
  const server = createServer();
  server.requestTimeout = 30 * 60e3;   // Node stops at 5 minutes: too short for 90 MB on a slow connection
  server.listen(PORT, '127.0.0.1', () => console.log(`transcribe on http://127.0.0.1:${server.address().port} (engine: ${USE_MLX ? 'mlx-whisper' : 'whisper.cpp'})`));
}
