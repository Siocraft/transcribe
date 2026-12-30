// Makes a recording small enough to upload, in the browser: mono speech audio, long silences shortened, chosen parts cut.
// The audio library (Mediabunny, MPL-2.0, public/mediabunny.min.js) is loaded only when shrink() runs.
// The rest is plain functions, checked in server.test.mjs.
export const RATE = 16000;             // what Whisper listens to
export const PEAK = 0.25;              // seconds per waveform point
const FRAME = RATE / 50;               // 20 ms
const QUIET = 10 ** (-45 / 20);        // ponytail: fixed level. A noisy room is louder than this, so nothing is trimmed there; measure the noise floor if that matters
const LONG = 100, HEAD = 13, TAIL = 12;   // frames: pauses over 2 s become 0.26 s + 0.24 s

// Feed it mono samples in order; it calls emit() with the frames to keep and collects what was removed, in original seconds.
export function trimmer(emit, cuts = []) {
  const removed = [], peaks = [];
  let rest = new Float32Array(0), at = 0, held = [], quiet = 0, peak = 0, c = 0;
  const drop = (start, end, kind) => {
    const last = removed.at(-1);
    if (last?.kind === kind && start - last.end < 1e-6) last.end = end; else removed.push({ start, end, kind });
  };
  const flush = () => {   // the pause is over: keep all of it, or only its two ends
    const from = at - quiet;
    if (quiet > LONG) {
      drop((from + HEAD) * 0.02, (at - TAIL) * 0.02, 'quiet');
      held = [...held.slice(0, HEAD), ...held.slice(-TAIL)];
    }
    for (const f of held) emit(f);
    held = []; quiet = 0;
  };
  const frame = f => {
    let sum = 0;
    for (const v of f) sum += v * v;
    const level = Math.sqrt(sum / f.length), t = at * 0.02;
    peak = Math.max(peak, level);
    if ((at + 1) * 0.02 >= (peaks.length + 1) * PEAK) { peaks.push(peak); peak = 0; }
    while (c < cuts.length && t >= cuts[c][1]) c++;
    if (c < cuts.length && t >= cuts[c][0]) { flush(); drop(t, t + 0.02, 'cut'); }
    else if (level < QUIET) { held.push(f); quiet++; if (held.length > LONG) held.splice(HEAD, 1); }
    else { flush(); emit(f); }
    at++;
  };
  return {
    removed, peaks,
    get time() { return at * 0.02; },
    push(samples) {
      let all = samples;
      if (rest.length) { all = new Float32Array(rest.length + samples.length); all.set(rest); all.set(samples, rest.length); }
      let i = 0;
      for (; i + FRAME <= all.length; i += FRAME) frame(all.slice(i, i + FRAME));
      rest = all.slice(i);
    },
    end() { flush(); if (peak) peaks.push(peak); },
  };
}

// Where a moment of the shortened audio was in the original. On a join, `before` gives the moment before what was removed.
export function original(t, removed, before = false) {
  let shift = 0;
  for (const r of removed) {
    const join = r.start - shift;
    if (before ? t <= join + 1e-6 : t < join - 1e-6) break;
    shift += r.end - r.start;
  }
  return t + shift;
}
// Whisper's segments touch each other, so the first words after a removed part often "start" just before the join, and
// the last words before it "end" just after. A join in the first or last second of a segment counts as its edge.
export function restore(segments, removed) {
  const joins = []; let shift = 0;
  for (const r of removed) { joins.push(r.start - shift); shift += r.end - r.start; }
  return segments.map(s => {
    const near = joins.filter(j => j > s.start && j < s.end), len = s.end - s.start;
    const first = near.findLast(j => j - s.start <= Math.min(1, len / 2)), last = near.find(j => s.end - j < Math.min(1, len / 2));
    return { ...s, start: original(first ?? s.start, removed), end: original(last ?? s.end, removed, true) };
  });
}

export const seconds = removed => removed.reduce((n, r) => n + r.end - r.start, 0);

// Resolves to { blob, duration, left, removed, peaks, overAt }. Throws 'unsupported' when this browser cannot do it.
// `limit`: the file stops there (seconds of kept audio), and overAt is that moment in the original.
export async function shrink(file, { cuts = [], limit = Infinity, onProgress = () => {}, signal } = {}) {
  const M = await import('./mediabunny.min.js');
  const input = new M.Input({ source: new M.BlobSource(file), formats: M.ALL_FORMATS });
  let track, total;
  try { track = await input.getPrimaryAudioTrack(); total = await input.computeDuration(); } catch { throw new Error('unsupported'); }
  const opus = await M.canEncodeAudio('opus', { numberOfChannels: 1, sampleRate: RATE, quality: new M.Quality({ bitrate: 24000 }) });
  const rate = opus || limit > 3 * 3600 ? 24000 : 32000;   // AAC needs more to sound as good, but 8 hours of it would pass 100 MB
  const aac = !opus && await M.canEncodeAudio('aac', { numberOfChannels: 1, sampleRate: RATE, quality: new M.Quality({ bitrate: rate }) });
  if (!track || !(opus || aac)) throw new Error('unsupported');
  const target = new M.BufferTarget();
  const output = new M.Output({ format: opus ? new M.OggOutputFormat() : new M.Mp4OutputFormat(), target });

  let out = [], sent = 0, kept = 0, overAt = null;
  const trim = trimmer(f => { kept++; if (kept * 0.02 <= limit) out.push(f); else overAt ??= trim.time; }, cuts);
  const take = () => {   // the frames kept so far, as one sample
    if (!out.length) return null;
    const data = new Float32Array(out.length * FRAME);
    out.forEach((f, i) => data.set(f, i * FRAME));
    const s = new M.AudioSample({ data, format: 'f32', numberOfChannels: 1, sampleRate: RATE, timestamp: sent / RATE });
    sent += data.length; out = [];
    return s;
  };
  const conversion = await M.Conversion.init({
    input, output, tracks: 'primary', video: { discard: true },
    audio: {
      numberOfChannels: 1, sampleRate: RATE, codec: opus ? 'opus' : 'aac', quality: new M.Quality({ bitrate: rate }), forceTranscode: true,
      process(sample) {
        const data = new Float32Array(sample.numberOfFrames);
        sample.copyTo(data, { planeIndex: 0, format: 'f32' });
        trim.push(data);
        onProgress({ p: Math.min(trim.time / total, 1), total, removed: trim.removed, peaks: trim.peaks, bytes: kept * 0.02 * rate / 8 });
        return take();
      },
    },
  });
  if (!conversion.isValid) throw new Error('unsupported');
  signal?.addEventListener('abort', () => conversion.cancel());
  await conversion.execute();
  trim.end();   // a pause at the very end is held back until here; its last half second is not worth another encode
  const type = opus ? 'audio/ogg' : 'audio/mp4';
  return { blob: new Blob([target.buffer], { type }), duration: trim.time, left: kept * 0.02, removed: trim.removed, peaks: trim.peaks, overAt };
}
