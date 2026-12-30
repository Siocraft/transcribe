// Live meetings: records the microphone (and the call's tab), sends the sound as it happens, shows the captions and
// answers that come back. Loaded only when the Live meeting tab is opened. The same file is the audio worklet.
const HZ = 16000;

if (globalThis.registerProcessor) registerProcessor('pcm', class extends AudioWorkletProcessor {
  constructor() { super(); this.out = new Int16Array(HZ / 4); this.n = 0; this.sum = 0; this.count = 0; this.left = sampleRate / HZ; }
  process([input]) {   // all channels mixed to one, 16 kHz, 16-bit, a quarter of a second at a time
    if (!input.length) return true;
    for (let i = 0; i < input[0].length; i++) {
      let v = 0; for (const ch of input) v += ch[i];
      this.sum += v / input.length; this.count++;
      if (--this.left > 0) continue;   // ponytail: averages neighbours when the browser gives another rate; it is 1:1 where 16 kHz is allowed
      this.out[this.n++] = Math.max(-1, Math.min(1, this.sum / this.count)) * 32767;
      this.left += sampleRate / HZ; this.sum = this.count = 0;
      if (this.n === this.out.length) { this.port.postMessage(this.out); this.n = 0; }
    }
    return true;
  }
});

const stop = stream => stream?.getTracks().forEach(t => t.stop());
const shareTab = async () => {
  let s;
  try { s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 1 }, audio: { suppressLocalAudioPlayback: false }, systemAudio: 'include', selfBrowserSurface: 'exclude' }); } catch { throw new Error('noShare'); }
  if (!s.getAudioTracks().length) { stop(s); throw new Error('noTabAudio'); }
  return s;
};
// Lines in the order they were said, joined into paragraphs: a new one at a change of speaker, after a pause of 2 s,
// or at a sentence end once it is long enough. The same rules as the Paragraphs view.
export function group(lines) {
  const out = [];
  for (const l of [...lines].sort((a, b) => a.start - b.start)) {
    const g = out.at(-1), prev = g?.lines.at(-1);
    if (g && g.src === l.src && l.start - prev.end <= 2 && !(g.size > 400 && /[.?!…]$/.test(prev.text))) { g.lines.push(l); g.size += l.text.length; }
    else out.push({ src: l.src, lines: [l], size: l.text.length });
  }
  return out;
}

// o: { T, el, clock, key, call, language, mixed, answers, notes, source(answer), save(item), ended(item or null, why) }
export async function start(o) {
  const { T, el, clock } = o, root = document.querySelector('#meet'), $ = s => root.querySelector(s);
  let tab = null, mic = null;
  if (o.call) tab = await shareTab();   // first: the browser only allows it right after the click
  try { mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); } catch { stop(tab); throw new Error('noMic'); }
  let r, res;
  try {
    res = await fetch('/api/meetings', { method: 'POST', headers: { Authorization: 'Bearer ' + o.key }, body: JSON.stringify({ language: o.language, mixed: o.mixed, answers: o.answers, notes: o.notes }) });
    r = await res.json();
  } catch { r = { error: '' }; }
  if (!res?.ok) { stop(tab); stop(mic); throw Object.assign(new Error('server'), { server: r.error, status: res?.status }); }

  const url = '/api/meetings/' + r.id, at = Date.now(), name = T.meetingName.replace('{t}', new Date(at).toLocaleTimeString(document.documentElement.lang, { hour: 'numeric', minute: '2-digit' }));
  const lines = new Map(), answers = new Map(), gone = new Set(), srcs = {};
  let paused = false, over = false, lost = false, ran = 0, since = Date.now(), two = !!tab, pip = null, lock = null;
  const elapsed = () => ran + (paused || over ? 0 : Date.now() - since);

  // ---- sound out ----
  let ctx; try { ctx = new AudioContext({ sampleRate: HZ }); ctx.createMediaStreamSource(mic); } catch { ctx = new AudioContext(); }   // Firefox wants the device's own rate
  try { await ctx.audioWorklet.addModule(import.meta.url); } catch (e) { stop(tab); stop(mic); navigator.sendBeacon(url + '/end'); throw e; }   // do not leave an empty meeting holding the place
  ctx.resume();
  function listen(src, stream) {
    srcs[src]?.node.disconnect();
    const node = new AudioWorkletNode(ctx, 'pcm', { numberOfOutputs: 0 }), s = srcs[src] = { stream, node, q: [], sent: null, sending: false };
    ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(node);
    // Driven by the sound itself, not by timers: browsers slow timers down in a hidden tab, and this one is hidden during a call.
    node.port.onmessage = e => { if (paused || over) return; s.sent ??= Math.round(elapsed() * HZ / 1000); s.q.push(e.data); send(src, s); };
  }
  async function send(src, s) {
    if (s.sending) return;
    s.sending = true;
    while (s.q.length) {
      const part = s.q.slice(0, 40), body = new Int16Array(part.reduce((n, p) => n + p.length, 0));   // up to 10 s: what piled up while offline goes in pieces
      let i = 0; for (const p of part) { body.set(p, i); i += p.length; }
      try {
        const x = await fetch(`${url}/audio?src=${src}&at=${s.sent}`, { method: 'POST', body });
        if (x.status === 404) { if (!over) finish(null, 'meetingOver'); break; }
        if (x.status >= 500) throw new Error();
        s.q.splice(0, part.length); s.sent += body.length;   // the position goes with every request, so sending one twice does no harm
        if (lost) { lost = false; state(); }
      } catch { lost = true; state(); await new Promise(y => setTimeout(y, 1000)); if (over === 'done') break; }
    }
    s.sending = false;
  }
  const drained = async () => { const t = Date.now(); while (Object.values(srcs).some(s => s.q.length || s.sending) && Date.now() - t < 8000) await new Promise(y => setTimeout(y, 50)); };
  const hush = () => { for (const [src, s] of Object.entries(srcs)) if (s.sent != null) { s.q.push(new Int16Array(HZ * 0.7)); send(src, s); } };   // a moment of silence, so the words before a pause are finished

  // ---- captions and answers in ----
  const ev = new EventSource(url + '/events');
  ev.addEventListener('line', e => {
    const l = JSON.parse(e.data);
    l.gone ? lines.delete(l.id) : lines.set(l.id, l);
    note(''); draw();
    if (l.done) o.save(item());   // every finished line is saved at once, so a crash or a closed tab loses nothing
  });
  ev.addEventListener('answer', e => {
    const a = JSON.parse(e.data);
    if (gone.has(a.id)) return;
    a.gone ? answers.delete(a.id) : answers.set(a.id, a);
    drawAnswers(); draw();
    if (a.done) o.save(item());
  });
  ev.addEventListener('trouble', () => note(T.trouble));
  ev.onopen = () => { lost = false; state(); };
  ev.onerror = () => { if (over) return; if (ev.readyState === 2) return finish(null, 'meetingOver'); lost = true; state(); };

  // ---- what is on screen ----
  const caps = $('#mCaps'), list = $('#mList');
  function state() {
    $('#mState').textContent = over ? T.isSaving : lost ? T.isLost : paused ? T.isPaused : T.isLive;
    root.classList.toggle('still', paused || !!over || lost);
    const b = $('#mPause'); b.classList.toggle('off', paused); b.dataset.tip = paused ? T.resume : T.pause; b.setAttribute('aria-label', b.dataset.tip);
    $('#mEnd').disabled = b.disabled = !!over;
  }
  const tick = () => { $('#mClock').textContent = clock(elapsed() / 1000); };
  function note(text, again) { if (!again && $('#mAgain').hidden === false) return; $('#mNote').hidden = !text; $('#mNoteT').textContent = text; $('#mAgain').hidden = !again; }
  function draw() {
    const stuck = caps.scrollHeight - caps.scrollTop - caps.clientHeight < 80, gs = group(lines.values()), asked = [...answers.values()];
    $('#mWait').hidden = gs.length > 0;
    gs.forEach((g, i) => {
      const key = g.lines[0].id, sig = JSON.stringify([g.lines.map(l => [l.text, l.done, l.sure]), asked.filter(a => g.lines.some(l => l.id === a.line)).map(a => a.q)]);
      let p = [...list.children].find(c => c.dataset.k === key);
      if (!p) { p = el('div', { className: 'say' + (two && g.src === 'you' ? ' mine' : '') }, el('div', {}, two ? el('b', {}, T[g.src]) : '', el('time', {}, clock(g.lines[0].start))), el('p')); p.dataset.k = key; }
      if (list.children[i] !== p) list.insertBefore(p, list.children[i] || null);
      if (p.dataset.s === sig) return;
      p.dataset.s = sig;
      p.lastChild.replaceChildren(...g.lines.flatMap(l => {
        if (!l.done) return [l.text.slice(0, l.sure), el('span', { className: 'soft' }, l.text.slice(l.sure)), el('i', { className: 'caret' }), ' '];
        const q = asked.find(a => a.line === l.id && l.text.includes(a.q))?.q, k = q ? l.text.indexOf(q) : 0;
        return q ? [l.text.slice(0, k), el('mark', {}, q), l.text.slice(k + q.length) + ' '] : [l.text + ' '];
      }));
    });
    while (list.children.length > gs.length) list.lastChild.remove();
    if (stuck) caps.scrollTop = caps.scrollHeight;   // follow along, unless the reader scrolled back
  }
  function drawAnswers() {
    const box = $('#mAnswers'), all = [...answers.values()].reverse();
    $('#mListen').hidden = all.some(a => !a.done);
    $('#mMore').hidden = all.length < 2;
    for (const c of [...box.children]) if (!answers.has(c.dataset.k)) c.remove();
    all.forEach((a, i) => {
      let c = [...box.children].find(x => x.dataset.k === a.id);
      if (!c) {
        c = document.querySelector('#mCard').content.firstElementChild.cloneNode(true); c.dataset.k = a.id;
        c.querySelector('.copy').onclick = async e => {
          const b = e.currentTarget, now = answers.get(a.id);
          try { await (pip || window).navigator.clipboard.writeText(`${now.q}\n${now.text}${now.more ? '\n' + now.more : ''}`); } catch { return; }
          b.classList.add('done'); b.dataset.tip = T.copied; setTimeout(() => { b.classList.remove('done'); b.dataset.tip = T.copyAns; }, 1800);
        };
        c.querySelector('.drop-it').onclick = () => { gone.add(a.id); answers.delete(a.id); drawAnswers(); draw(); o.save(item()); };
        c.querySelector('.src').onclick = () => { const l = [...lines.values()].find(x => clock(x.start) === answers.get(a.id)?.at), g = l && group(lines.values()).find(x => x.lines.includes(l)); [...list.children].find(x => x.dataset.k === g?.lines[0].id)?.scrollIntoView({ block: 'center' }); };
      }
      if (box.children[i] !== c) box.insertBefore(c, box.children[i] || null);
      c.classList.toggle('busy-a', !a.text); c.classList.toggle('new', i === 0);
      c.querySelector('.q').textContent = a.q; c.querySelector('h3').textContent = a.text; c.querySelector('.more').textContent = a.more || '';
      const s = c.querySelector('.src'); s.textContent = a.text ? o.source(a) : T.answering; s.disabled = a.from !== 'meeting'; s.classList.toggle('warn', a.from === 'general');
    });
  }

  function item(end) {
    const ls = end?.lines || [...lines.values()].filter(l => l.done).sort((a, b) => a.start - b.start), as = (end?.answers || [...answers.values()].filter(a => a.done)).filter(a => !gone.has(a.id));
    if (!ls.length) return null;
    const who = l => (two ? T[l.src] + ': ' : '');
    return { id: r.id, name, at, language: end?.language || (o.language === 'auto' ? document.documentElement.lang : o.language), duration: Math.round(Math.max(...ls.map(l => l.end))),
      segments: ls.map(l => ({ start: l.start, end: l.end, text: who(l) + l.text })), paragraphs: group(ls).map(g => who(g) + g.lines.map(l => l.text).join(' ')),
      answers: as.map(({ q, text, more, from, at: when, start: s }) => ({ q, text, more, from, at: when, start: s })), polish: end?.summary || undefined };
  }
  async function finish(end, why) {
    over = 'done'; ran = elapsed(); clearInterval(timer); ev.close();
    for (const s of Object.values(srcs)) stop(s.stream);
    ctx.close(); lock?.release().catch(() => {}); onbeforeunload = null;
    removeEventListener('pagehide', leave); document.removeEventListener('visibilitychange', awake);
    pip?.close(); root.hidden = true; document.body.classList.remove('meeting');
    o.ended(item(end), why);
  }

  // ---- controls ----
  $('#mPause').onclick = () => { if (!paused) hush(); ran = elapsed(); paused = !paused; since = Date.now(); if (!paused) for (const s of Object.values(srcs)) s.sent = Math.max(s.sent ?? 0, Math.round(ran * HZ / 1000)); state(); };
  $('#mEnd').onclick = async () => {
    ran = elapsed(); over = 'ending'; state();
    await drained();
    let end = null;
    try { const x = await fetch(url + '/end', { method: 'POST' }); if (x.ok) end = await x.json(); } catch {}
    if (over !== 'done') finish(end);
  };
  $('#mMore').onclick = e => { const all = root.classList.toggle('all'); e.currentTarget.textContent = all ? T.fewer : T.earlier; };
  // The floating window shows this same view: the element moves there and comes back when the window closes.
  $('#mFloat').hidden = !window.documentPictureInPicture;
  $('#mFloat').onclick = async () => {
    if (pip) return pip.close();
    try { pip = await documentPictureInPicture.requestWindow({ width: 440, height: 740 }); } catch { return; }
    pip.document.documentElement.lang = document.documentElement.lang;
    pip.document.title = name;
    for (const s of document.querySelectorAll('style')) pip.document.head.append(s.cloneNode(true));
    const home = document.querySelector('#mAway'), b = $('#mFloat');
    home.hidden = false; root.classList.add('mini'); b.dataset.tip = T.unfloat; b.setAttribute('aria-label', T.unfloat);
    pip.document.body.append(root); caps.scrollTop = caps.scrollHeight;
    home.querySelector('button').onclick = () => pip?.close();
    pip.addEventListener('pagehide', () => { pip = null; home.hidden = true; root.classList.remove('mini'); b.dataset.tip = T.float; b.setAttribute('aria-label', T.float); home.before(root); caps.scrollTop = caps.scrollHeight; });
  };
  const watch = () => { srcs.others.stream.getAudioTracks()[0].onended = () => { if (!over) note(T.tabGone, true); }; };
  $('#mAgain').onclick = async () => { try { listen('others', await shareTab()); watch(); $('#mAgain').hidden = true; note(''); } catch (e) { note(T[e.message], true); } };
  const leave = () => navigator.sendBeacon(url + '/end');   // the tab is closing: free the engine for the next meeting
  const awake = async () => { if (!document.hidden) lock = await navigator.wakeLock?.request('screen').catch(() => null); };   // a phone on the table must not lock

  // ---- go ----
  list.replaceChildren(); $('#mAnswers').replaceChildren(); $('#mName').textContent = name; $('#mSide').hidden = !r.answers;
  root.classList.remove('all', 'mini'); $('#mAgain').hidden = true; note(''); $('#mMore').textContent = T.earlier;
  document.body.classList.add('meeting'); root.hidden = false; scrollTo(0, 0); $('#mName').focus();
  onbeforeunload = e => e.preventDefault(); addEventListener('pagehide', leave); document.addEventListener('visibilitychange', awake); awake();
  since = Date.now(); const timer = setInterval(tick, 500); tick(); state(); draw(); drawAnswers();
  listen('you', mic); if (tab) { listen('others', tab); watch(); }
}
