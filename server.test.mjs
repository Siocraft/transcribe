// node server.test.mjs: the logic that guards limits, keys and the queue. No framework.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcribe-test-'));
Object.assign(process.env, { DONORS_FILE: path.join(dir, 'donors.json'), TMP_DIR: path.join(dir, 'up'), BMC_WEBHOOK_SECRET: 's3cret', STATS_FILE: path.join(dir, 'stats.json'), ADMIN_KEY: 'adm1n', RESEND_API_KEY: '', MAIL_FROM: '' });
const { cutter, settled, echoes, questions, parseAnswer, relevant, limiter, verifySig, enqueue, grant, claim, revoke, buildPages, createServer, eta, sameWords, tidySummary, unstutter, calm, chunks, joinParas, reflow, count, pool, parts, parseEngineJson, presence, padding, parseTurns, sentences, bySpeaker, turnsOf, FILES, flag, options } = await import('./server.mjs');

// rate limiter: 3 per hour, then blocked, then free again once the window slides
const take = limiter(3, 1000);
assert.deepEqual([take('a', 0).ok, take('a', 1).ok, take('a', 2).ok, take('a', 3).ok], [true, true, true, false]);
assert.equal(take('a', 500).retryAfter, 1);
assert.equal(take('b', 3).ok, true);            // other callers are unaffected
assert.equal(take.peek('c', 0).ok, true); assert.equal(take.peek('c', 0).remaining, 3);   // peeking spends nothing
assert.equal(take.peek('a', 500).ok, false);
assert.equal(take('a', 1001).ok, true);         // first hit expired

// live meetings: a stream is cut where people pause, and every sample keeps its time
const tone = (s, v = 8000) => Int16Array.from({ length: s * 16000 }, (_, i) => v * Math.sin(i / 5));
{
  const c = cutter(), out = [];
  for (const p of [tone(1, 20), tone(2), tone(1, 20), tone(1), tone(1, 20)]) for (let i = 0; i < p.length; i += 3000) out.push(...c.push(p.subarray(i, i + 3000)));   // odd sizes on purpose
  assert.equal(out.length, 2);
  assert.ok(Math.abs(out[0].start - 0.7) < 0.05 && Math.abs(out[1].start - 3.7) < 0.1, 'starts just before the sound: ' + out.map(u => u.start));
  assert.equal(c.open(), null);                    // quiet: nothing is being said
  assert.equal(c.end, 6 * 16000);
  c.push(tone(1)); assert.ok(c.open()); assert.equal(c.flush().length, 1); assert.equal(c.flush().length, 0);
  assert.equal(c.skip(20 * 16000).length, 0); c.push(tone(1)); assert.ok(Math.abs(c.open().start - 20) < 0.05);   // a gap in the audio moves the clock
  const long = cutter(), cut = long.push(tone(30));
  assert.ok(cut.length >= 2 && cut.every(u => u.pcm.length <= 12.1 * 16000), 'someone who never pauses is still captioned');
}
assert.equal(settled('So the beta', 'So the beta opens'), 'So the beta'.length);
assert.equal(settled('So the better', 'So, the beta opens'), 'So, the'.length);   // punctuation may still change; a different word is not settled
assert.equal(echoes({ start: 1, end: 3, text: 'the beta opens in May' }, { start: 1.2, end: 3.1, text: 'The beta opens in May.' }), true);
assert.equal(echoes({ start: 9, end: 10, text: 'the beta opens in May' }, { start: 1, end: 3, text: 'The beta opens in May.' }), false);
assert.equal(echoes({ start: 1, end: 3, text: 'I will call Marta' }, { start: 1, end: 3, text: 'The beta opens in May.' }), false);
assert.deepEqual(questions('Good. How much is 10.8 times 3? Really? ¿Cuándo abre la beta?'), ['How much is 10.8 times 3?', '¿Cuándo abre la beta?']);
assert.equal(parseAnswer('SKIP\nnothing', []), null);
assert.equal(parseAnswer('MEETING 00:42', ['00:42']), null);   // still being written
assert.deepEqual(parseAnswer('MEETING 00:42\nJanuary 14\nsaid before', ['00:42']), { from: 'meeting', at: '00:42', text: 'January 14', more: '' });
assert.equal(parseAnswer('MEETING 09:99\nJanuary 14', ['00:42']), null);   // a time that does not exist: made up
assert.equal(parseAnswer('NOTES\n100 GB', [], false), null);   // there were no notes
for (const t of ['This information is not provided in the captions.', 'I am not sure.', 'No se menciona en los subtítulos.', 'Unknown']) assert.equal(parseAnswer('GENERAL\n' + t, []), null, t);
for (const t of ['Canberra', 'It cannot be larger than 100 MB', 'Request too large', 'No, 32.4']) assert.ok(parseAnswer('GENERAL\n' + t, []), t);
assert.deepEqual(parseAnswer('NOTES - 4,200 dollars.\nFor the launch.', [], true), { from: 'notes', text: '4,200 dollars.', more: 'For the launch.' });
{
  const lines = Array.from({ length: 300 }, (_, i) => ({ text: i === 5 ? 'The budget is four thousand dollars.' : 'Something else that was said, number ' + i }));
  const got = relevant(lines, 'What is the budget?', 2000);
  assert.ok(got.includes(lines[5]) && got.includes(lines[299]) && got.length < 60);   // an old line that matters, and the latest ones
  assert.deepEqual(got, lines.filter(l => got.includes(l)));                          // in the order they were said
}

// live captions into paragraphs: a new one at a change of speaker, after a pause over 2 s, or at a sentence end once it is long
{
  const { group } = await import('./public/live.js');
  const say = (src, start, end, text) => ({ src, start, end, text }), shape = lines => group(lines).map(g => [g.src, g.lines.map(l => l.start)]);
  assert.deepEqual(shape([say('tab', 0, 1, 'a'), say('tab', 3, 4, 'b'), say('mic', 4, 5, 'c'), say('mic', 7.1, 8, 'd')]), [['tab', [0, 3]], ['mic', [4]], ['mic', [7.1]]]);   // a pause of exactly 2 s does not split
  const long = 'x'.repeat(401);
  assert.deepEqual(shape([say('mic', 0, 1, long + '.'), say('mic', 1, 2, 'b')]), [['mic', [0]], ['mic', [1]]]);
  assert.deepEqual(shape([say('mic', 0, 1, long), say('mic', 1, 2, 'b')]), [['mic', [0, 1]]]);   // long, but in the middle of a sentence
  const late = [say('mic', 2, 3, 'b'), say('mic', 0, 1, 'a')];
  assert.deepEqual(shape(late), [['mic', [0, 2]]]); assert.equal(late[0].start, 2);   // sorted, without touching the caller's list
}

// webhook signature: hex or base64 of HMAC-SHA256(raw body), nothing else
const body = Buffer.from('{"type":"donation.created","data":{"supporter_email":"Ana@Example.com"}}');
const mac = crypto.createHmac('sha256', 's3cret').update(body).digest();
assert.equal(verifySig(body, mac.toString('hex'), 's3cret'), true);
assert.equal(verifySig(body, mac.toString('base64'), 's3cret'), true);
assert.equal(verifySig(body, mac.toString('hex'), 'other'), false);
assert.equal(verifySig(body, undefined, 's3cret'), false);
assert.equal(verifySig(body, mac.toString('hex'), ''), false);   // no secret configured: reject everything

// donor keys: stable per email, case-insensitive, email never stored in the clear
const key = grant('Ana@Example.com');
assert.match(key, /^tr_[0-9a-f]{48}$/);
assert.equal(grant('ana@example.com '), key);
assert.equal(claim('ANA@example.com'), key);
assert.equal(claim('bob@example.com'), null);
assert.ok(!fs.readFileSync(process.env.DONORS_FILE, 'utf8').toLowerCase().includes('ana@'));
revoke('ana@example.com');
assert.equal(claim('ana@example.com'), null);

// queue: donors go behind earlier donors and ahead of every free job
const q = [];
for (const [id, donor] of [['f1', false], ['d1', true], ['f2', false], ['d2', true]]) enqueue(q, { id, donor });
assert.deepEqual(q.map(j => j.id), ['d1', 'd2', 'f1', 'f2']);

// time left: a guess from audio length at first, then the job's real pace
assert.equal(eta({}), undefined);                                             // still converting: no estimate yet
assert.equal(eta({ started: 0, seconds: 600, progress: 0 }, 0), 27);         // 3 s load + 600 s * 0.04
assert.equal(eta({ started: 0, seconds: 600, progress: 0.25 }, 10e3), 30);   // 25% took 10 s, so 30 s to go
assert.equal(eta({ started: 0, seconds: 5, progress: 0 }, 60e3), 1);         // never zero or negative while still running

// readable paragraphs: the cleanup may touch case, punctuation and breaks, never a word
assert.equal(sameWords('so yesterday i was there and she said yes', 'So, yesterday I was there.\n\nAnd she said: "Yes!"'), true);
assert.equal(sameWords('let us move on', "Let's move on."), false);           // a contraction is a changed word
assert.equal(sameWords('it cost $40,000', 'It cost $40,000.'), true);
assert.equal(sameWords('fuimos a méxico', 'Fuimos a Mexico.'), false);         // so is a dropped accent
assert.equal(sameWords('esa secuencia De De De cosas', 'Esa secuencia de cosas.'), true);    // a stutter may go
assert.equal(sameWords('esa secuencia de cosas pues', 'Esa secuencia de cosas.'), false);    // a filler word may not
assert.equal(sameWords('one two three', 'One three two.'), false);
assert.equal(unstutter('Antes de De comenzar, esa secuencia de de de cosas. No, no. Call 5 5 5 now'), 'Antes de comenzar, esa secuencia de cosas. No. Call 5 5 5 now');
assert.deepEqual(calm([{ text: 'Lo que me gustaría' }, { text: 'Es darle.' }, { text: 'Pero no' }, { text: 'I think' }, { text: 'NASA dijo' }, { text: 'Y ya' }]).map(s => s.text),
  ['Lo que me gustaría', 'es darle.', 'Pero no', 'I think', 'NASA dijo', 'y ya']);
assert.deepEqual(chunks([{ text: 'a'.repeat(700) }, { text: 'b'.repeat(700) }, { text: 'c' }]).map(c => c.length), [700, 702]);
assert.deepEqual(joinParas([['One. Two', 'three'], ['four.', 'Five.'], ['Six.']]), ['One. Two', 'three four.', 'Five.', 'Six.']);
assert.deepEqual(reflow(['Aaa. Bbb. Ccc.', 'Short one.'], 9), ['Aaa. Bbb.', 'Ccc.', 'Short one.']);   // long paragraphs split at sentence ends only
assert.deepEqual(reflow(['no sentence end here at all'], 5), ['no sentence end here at all']);
assert.deepEqual(await pool([30, 10, 20], async (ms, i) => { await new Promise(r => setTimeout(r, ms)); return i; }, 2), [0, 1, 2]);   // parallel, but results stay in order
assert.deepEqual(parts('aaaa bbbb cccc', 9), ['aaaa bbbb', 'cccc']);       // cut at a space, nothing lost
assert.deepEqual(parts('x'.repeat(25), 10).map(s => s.length), [10, 10, 5]);   // even with no space to cut at

assert.deepEqual(parts('S1 aa bb\nS2 cc dd', 12), ['S1 aa bb', 'S2 cc dd']);   // at a line end when one is near

// speakers: phantom voices go, a line is split where the speaker changes, and one voice means no labels
const turns = parseTurns('Started\n0.031 -- 5.000 speaker_03\n5.100 -- 9.000 speaker_00\n9.000 -- 9.100 speaker_07\n10.0 -- 60.0 speaker_03\n');
assert.deepEqual(turns.map(t => t.who), ['speaker_03', 'speaker_00', 'speaker_03']);
const tok = (text, from, to) => ({ text: Buffer.from(text).toString('latin1'), offsets: { from: from * 1000, to: to * 1000 } });
const line = tokens => ({ text: tokens.filter(t => !t.text.startsWith('[_')).map(t => t.text).join(''), tokens });
const talk = line([tok('[_BEG_]', 0, 0), tok(' ¿Cuesta', 0, 1), tok(' 3.', 1, 2), tok('5?', 2, 4), tok(' Sí', 5.2, 6), tok('.', 6, 6), tok(' Está', 6, 7), tok(' bien.', 7, 8)]);
assert.deepEqual(sentences(talk).map(s => [s.start, s.end, s.text]), [[0, 4, '¿Cuesta 3.5?'], [5.2, 6, 'Sí.'], [6, 8, 'Está bien.']]);   // 3.5 is not a sentence end
assert.deepEqual(sentences({ ...talk, text: 'something else' }), []);                        // pieces that do not add up: the line stays whole
const seg = { start: 0, end: 8.5, text: '¿Cuesta 3.5? Sí. Está bien.', sentences: sentences(talk) };
assert.deepEqual(bySpeaker([seg, { start: 9.5, end: 9.9, text: 'Ya.' }], turns), [{ start: 0, end: 4, text: '¿Cuesta 3.5?', speaker: 1 },
  { start: 5.2, end: 8.5, text: 'Sí. Está bien.', speaker: 2 }, { start: 9.5, end: 9.9, text: 'Ya.', speaker: 1 }]);   // nobody heard at 9.5: the nearest voice
for (const t of [[], turns.slice(0, 1)]) assert.deepEqual(bySpeaker([seg], t), [{ start: 0, end: 8.5, text: seg.text }]);
assert.deepEqual(turnsOf([{ speaker: 1 }, { speaker: 1 }, { speaker: 2 }, { speaker: 1 }]).map(t => [t.speaker, t.segments.length]), [[1, 2], [2, 1], [1, 1]]);
assert.equal(turnsOf([{ text: 'a' }, { text: 'b' }]).length, 1);

// usage: the same caller counts once a day, a new day starts a new count, and no caller id reaches the file
const d1 = new Date('2026-01-01T10:00:00Z'), d2 = new Date('2026-01-02T10:00:00Z');
count('jobs', 1, '203.0.113.7', d1); count('jobs', 1, '203.0.113.7', d1);
assert.deepEqual([count('jobs', 1, '198.51.100.2', d1).users, count('jobs', 0, undefined, d1).jobs], [2, 3]);
assert.equal(count('jobs', 1, '203.0.113.7', d2).users, 1);
assert.ok(!fs.readFileSync(process.env.STATS_FILE, 'utf8').includes('203.0.113'));

// shrinking: pauses over 2 s keep half a second, shorter ones stay whole, cuts go, and every time maps back to the original
{
  const { trimmer, original, restore, seconds, RATE } = await import('./public/shrink.js');
  const audio = (...parts) => Float32Array.from(parts.flatMap(([secs, loud]) => Array.from({ length: secs * RATE }, (_, i) => (loud ? 0.3 * Math.sin(i / 5) : 0.0005 * Math.sin(i)))));
  const run = (samples, cuts) => { let kept = 0; const t = trimmer(f => { kept += f.length; }, cuts); for (let i = 0; i < samples.length; i += 1000) t.push(samples.subarray(i, i + 1000)); t.end(); return { ...t, removed: t.removed, kept: kept / RATE }; };
  const near = (a, b) => assert.ok(Math.abs(a - b) < 0.03, `${a} is not ${b}`);
  const a = run(audio([3, 1], [1.5, 0], [3, 1], [10, 0], [3, 1]));       // speech 0-3, 4.5-7.5, 17.5-20.5
  assert.equal(a.removed.length, 1);                                      // the 1.5 s pause is untouched
  near(a.removed[0].start, 7.76); near(a.removed[0].end, 17.26); near(a.kept, 20.5 - 9.5); assert.equal(a.peaks.length, 82);
  near(original(5, a.removed), 5); near(original(8.2, a.removed), 17.7);
  near(original(7.76, a.removed), 17.26); near(original(7.76, a.removed, true), 7.76);   // on the join: after it, or before it
  const [s1, s2] = restore([{ start: 4.5, end: 7.8, text: 'a' }, { start: 7.6, end: 10.9, text: 'b' }], a.removed);
  near(s1.end, 7.76); near(s2.start, 17.26); near(s2.end, 20.4);         // neither line reaches into the silence
  const b = run(audio([10, 1]), [[2, 5]]);
  assert.deepEqual(b.removed.map(g => g.kind), ['cut']); near(seconds(b.removed), 3); near(b.kept, 7); near(original(3, b.removed), 6);
  const c = run(audio([3, 1], [10, 0], [3, 1]), [[6, 8]]);                // a cut inside a silence: both, in order, never counted twice
  assert.deepEqual(c.removed.map(g => g.kind), ['quiet', 'cut', 'quiet']); assert.ok(c.removed.every((g, i, all) => !i || g.start >= all[i - 1].end - 1e-6));
  near(c.kept + seconds(c.removed), 16);
  assert.equal(run(audio([1, 0], [0, 0])).removed.length, 0);
}

// presence: two callers count as two, the same one twice as one, and a caller who stops asking is forgotten
assert.deepEqual([presence('a', 0), presence('b', 1000), presence('a', 2000), presence('b', 43000), presence(undefined, 90000)], [1, 2, 2, 1, 0]);

// padding: off unless asked for, and between half the setting and all of it when on
assert.equal(padding(0, 0), 0);
for (let t = 1; t < 50; t++) { const n = padding(t * 30e3, 20); assert.ok(n >= 10 && n <= 20, 'padding ' + n); }

// engine output: Python's NaN/Infinity scores must not break parsing, and the spoken words must not be touched
const eng = parseEngineJson('{"segments": [{"text": " To Infinity, and NaN: NaN, they said", "avg_logprob": NaN, "x": -Infinity, "y": [1, 2]}], "language": "en"}');
assert.equal(eng.segments[0].avg_logprob, null);
assert.equal(eng.segments[0].x, null);
assert.equal(eng.segments[0].text, ' To Infinity, and NaN: NaN, they said');

// summary format: whatever the model does with titles and bullets, one shape goes out
assert.equal(tidySummary('Intro **sentence**.\n\n\n\nPeople:\n• Ana: copy by Wednesday\n### Decisions:\n- Cut the animations\n- Ana: note that this line is not a title:'),
  'Intro sentence.\n\n## People\n- Ana: copy by Wednesday\n## Decisions\n- Cut the animations\n- Ana: note that this line is not a title:');

// pages: every page renders with no placeholder left, and each has its language pair
const pages = buildPages();
assert.ok(pages.size >= 12);
for (const [p, html] of pages) {
  assert.ok(!/\{\{\w+\}\}/.test(html), `unfilled placeholder in ${p}: ${html.match(/\{\{\w+\}\}/)}`);
  assert.ok(html.includes('hreflang="es"') && html.includes('hreflang="en"'), `no hreflang pair on ${p}`);
}

// i18n: both locales define the same strings, and every translated server error still exists in the server
const { strings } = JSON.parse(fs.readFileSync(new URL('./pages.json', import.meta.url), 'utf8'));
const keys = l => Object.keys(strings[l]).filter(k => k !== 'errors').sort();
assert.deepEqual(keys('es'), keys('en'));
const src = fs.readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');
for (const e of Object.keys(strings.es.errors)) assert.ok(src.includes(`'${e}'`), `stale error translation: ${e}`);
assert.ok(pages.get('/').includes('<html lang="en">') && pages.get('/es').includes('<html lang="es">'));

{
// options: 0 and false are off; /start keeps what it does not mention
const q = s => new URLSearchParams(s);
assert.deepEqual(['a', 'a=', 'a=1', 'a=true', 'a=0', 'a=false', 'a=FALSE', 'b=1'].map(s => flag(q(s), 'a')), [true, true, true, true, false, false, false, false]);
const up = options(q('polish=1&summary=1&language=pt&prompt=Ana%0ALuz'));
assert.deepEqual([up.language, up.prompt, up.polish.paras, up.polish.summary], ['pt', 'Ana Luz', true, true]);
const go = options(q('polish=0'), up);
assert.deepEqual([go.language, go.prompt, go.polish.paras, go.polish.summary], ['pt', 'Ana Luz', false, true]);
assert.equal(options(q('polish=0&summary=0&prompt='), up).polish, undefined);
assert.throws(() => options(q('language=xx')), { code: 'bad_language', status: 400 });
assert.throws(() => options(q('prompt=' + 'a'.repeat(501))), { code: 'prompt_too_long' });
}

// subtitles: times roll over cleanly, and text cannot break the format
{
const talk = { segments: [{ start: 59.9996, end: 3599.9999, text: 'a < b --> c & d' }, { start: 36000.5, end: 36001, text: 'end', speaker: 2 }] };
assert.equal(FILES.srt[1](talk), '1\n00:01:00,000 --> 01:00:00,000\na < b --> c & d\n\n2\n10:00:00,500 --> 10:00:01,000\nSpeaker 2: end\n');
assert.equal(FILES.vtt[1](talk), 'WEBVTT\n\n00:01:00.000 --> 01:00:00.000\na &lt; b --&gt; c &amp; d\n\n10:00:00.500 --> 10:00:01.000\n<v Speaker 2>end\n');
assert.equal(FILES.txt[1](talk), 'a < b --> c & d\nSpeaker 2: end\n');
}

// http: the trust boundary. Real server on a random port, no whisper needed for these.
const server = createServer().listen(0, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const post = (p, b, headers = {}) => fetch(base + p, { method: 'POST', body: b, headers });
assert.equal((await fetch(base + '/es/')).status, 200);
assert.equal((await fetch(base + '/sitemap.xml')).status, 200);
assert.equal((await fetch(base + '/public/../server.mjs')).status, 404);
assert.equal((await fetch(base + '/public/%2e%2e%2fserver.mjs')).status, 404);
assert.equal((await post('/api/transcribe?language=xx', 'x')).status, 400);
assert.equal((await post('/api/transcribe', 'x', { authorization: 'Bearer nope' })).status, 401);
assert.equal((await post('/api/transcribe', '')).status, 400);                    // empty body
assert.equal((await post('/api/bmc-webhook', body)).status, 401);                 // unsigned
assert.equal((await post('/api/bmc-webhook', body, { 'x-signature-sha256': mac.toString('hex') })).status, 200);
const claimed = await post('/api/claim', JSON.stringify({ email: 'ana@example.com' }));   // no mail service set up: refused, never answered with the key
assert.equal(claimed.status, 503); assert.ok(!(await claimed.text()).includes('tr_')); assert.match(claim('ana@example.com'), /^tr_/);
// what is the caller's fault is a 4xx with a code
const meet = b => post('/api/meetings', b, { authorization: 'Bearer ' + claim('ana@example.com') });
for (const b of ['{', 'null', '3']) { const r = await meet(b); assert.equal(r.status, 400); assert.equal((await r.json()).code, 'bad_json'); }
assert.equal((await meet('x'.repeat(70000))).status, 413);
// what is not is a 500 that gives nothing away
fs.renameSync(process.env.TMP_DIR, process.env.TMP_DIR + '-gone');
const broken = await post('/api/transcribe', 'x', { 'cf-connecting-ip': '10.9.9.9' });
assert.deepEqual([broken.status, await broken.json()], [500, { error: 'something went wrong on the server', code: 'server_error' }]);
fs.renameSync(process.env.TMP_DIR + '-gone', process.env.TMP_DIR);
assert.equal((await fetch(base + '/api/jobs/nope')).status, 404);
// upload now, start later: a held upload waits, a newer one from the same caller replaces it, and it starts exactly once
const h1 = await (await post('/api/transcribe?hold=1', 'not audio')).json();
assert.equal(h1.status, 'uploaded');
const h2 = await (await post('/api/transcribe?hold=1', 'not audio')).json();
assert.equal((await fetch(base + '/api/jobs/' + h1.id)).status, 404);          // replaced, and its file is gone
assert.equal(fs.readdirSync(process.env.TMP_DIR).filter(f => f === h1.id).length, 0);
assert.equal((await post(`/api/jobs/${h2.id}/start?language=xx`, '')).status, 400);
const started = await post(`/api/jobs/${h2.id}/start?language=es`, '');
assert.equal(started.status, 200);
assert.ok(['queued', 'processing'].includes((await started.json()).status));
assert.equal((await post(`/api/jobs/${h2.id}/start`, '')).status, 409);
assert.equal((await post('/api/jobs/nope/start', '')).status, 404);
assert.equal((await fetch(base + '/api/bmc-webhook')).status, 405);
const now = await (await fetch(base + '/api/live')).json();                     // this test is the only caller; nothing is in line
assert.deepEqual([now.active, now.waiting, now.files, now.transcribing < 2], [1, 0, 0, true]);
assert.equal((await fetch(base + '/stats')).status, 404);                        // owner page is invisible without the key
assert.equal((await fetch(base + '/stats?key=wrong')).status, 404);
assert.match(await (await fetch(base + '/stats?key=adm1n')).text(), /Transcribe usage/);
const pre = await fetch(base + '/api/transcribe', { method: 'OPTIONS' });          // other sites' pages may call the API
assert.equal(pre.status, 204); assert.equal(pre.headers.get('access-control-allow-origin'), '*');
assert.equal((await fetch(base + '/api/claim', { method: 'OPTIONS' })).headers.get('access-control-allow-origin'), null);   // opened in a browser: say POST only, not "not found"
server.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log('ok');
