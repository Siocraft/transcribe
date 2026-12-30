// The public API, without a browser: what a CLI or another app would do.
import { test, expect, REAL, LOCALES, audio, waitJob, keyFor, mailTo } from './helpers.mjs';

const post = (request, query, body, headers = {}) => request.post('/api/transcribe' + query, { data: body, headers: { 'content-type': 'application/octet-stream', ...headers } });

for (const [lang, L] of Object.entries(LOCALES)) {
  test(`${lang}: upload, poll, transcript`, async ({ request }) => {
    const res = await post(request, `?language=${L.speech}`, audio(L.file));
    expect(res.status()).toBe(202);
    expect(res.headers()['x-ratelimit-limit']).toBe('3');
    expect(res.headers()['x-ratelimit-remaining']).toBe('2');
    const { id, status } = await res.json();
    expect(['queued', 'processing']).toContain(status);
    const job = await waitJob(request, id);
    expect(job.status).toBe('done');
    expect(job.language).toBe(L.speech);
    expect(job.text).toMatch(L.says);
    expect(job.duration).toBeGreaterThan(3);
    expect(job.segments[0]).toMatchObject({ start: 0, text: expect.any(String) });
    expect(job.segments[0].end).toBeGreaterThan(0);

    expect((await request.delete('/api/jobs/' + id)).status()).toBe(200);   // forget it now rather than in an hour
    expect((await request.get('/api/jobs/' + id)).status()).toBe(404);
  });

  test(`${lang}: paragraphs and summary on request`, async ({ request }) => {
    const { id } = await (await post(request, `?language=${L.speech}&polish=1&summary=1`, audio(L.file))).json();
    const job = await waitJob(request, id, j => j.status === 'error' || (j.status === 'done' && !['queued', 'running'].includes(j.polish)));
    expect(job.polish).toBe('done');
    expect(job.paragraphs.join(' ')).toMatch(L.says);
    expect(job.summary.length).toBeGreaterThan(20);
    if (!REAL) expect(job.summary).toContain(L.stubSummary);   // the summary is in the transcript's language
  });
}

test('speakers on request: numbers on segments and paragraphs, none for a single voice', async ({ request }) => {
  const ended = j => j.status === 'error' || (j.status === 'done' && !['queued', 'running'].includes(j.polish));
  const job = async (query, file) => waitJob(request, (await (await post(request, '?language=en' + query, audio(file))).json()).id, ended);
  const two = await job('&speakers=1&polish=1', 'two.m4a');
  expect([...new Set(two.segments.map(s => s.speaker))]).toEqual([1, 2]);
  expect(two.paragraphSpeakers).toHaveLength(two.paragraphs.length);
  expect(new Set(two.paragraphSpeakers)).toEqual(new Set([1, 2]));
  for (const j of [await job('&speakers=1', 'en.m4a'), await job('', 'two.m4a')]) expect(j.segments.some(s => 'speaker' in s)).toBe(false);
});

test('upload now, start later', async ({ request }) => {
  const first = await (await post(request, '?hold=1', audio('en.m4a'))).json();
  expect(first.status).toBe('uploaded');
  const second = await (await post(request, '?hold=1', audio('es.m4a'))).json();
  expect((await request.get('/api/jobs/' + first.id)).status()).toBe(404);          // one waiting upload per caller: the newer replaces it
  expect((await request.post(`/api/jobs/${second.id}/start?language=xx`)).status()).toBe(400);
  const started = await request.post(`/api/jobs/${second.id}/start?language=es`);
  expect(started.status()).toBe(200);
  expect(started.headers()['x-ratelimit-remaining']).toBe('2');                      // the hourly slot is spent at start, not at upload
  expect((await request.post(`/api/jobs/${second.id}/start`)).status()).toBe(409);
  expect((await request.post('/api/jobs/nope/start')).status()).toBe(404);
  const job = await waitJob(request, second.id);
  expect(job.status).toBe('done');
  expect(job.text).toMatch(LOCALES.es.says);
});

test('cancel a running job, and the queue moves on', async ({ request }) => {
  const { id } = await (await post(request, '?language=en', audio('slow.m4a'))).json();
  await waitJob(request, id, j => j.status === 'processing');
  expect((await request.delete('/api/jobs/' + id)).status()).toBe(200);
  expect((await request.get('/api/jobs/' + id)).status()).toBe(404);
  const next = await (await post(request, '?language=en', audio('en.m4a'))).json();
  expect((await waitJob(request, next.id)).status).toBe('done');
});

test('a file that is not audio ends as an error, not a hang', async ({ request }) => {
  const { id } = await (await post(request, '', audio('not-audio.txt'))).json();
  const job = await waitJob(request, id);
  expect(job).toMatchObject({ status: 'error', error: 'could not read this file as audio' });
});

test('hourly limit: the fourth job is refused with a wait time', async ({ request }) => {
  for (let i = 0; i < 3; i++) expect((await post(request, '?hold=1', audio('en.m4a'))).status()).toBe(202);   // holding spends nothing
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await (await post(request, '', audio('en.m4a'))).json()).id);
  const res = await post(request, '', audio('en.m4a'));
  expect(res.status()).toBe(429);
  expect(Number(res.headers()['retry-after'])).toBeGreaterThan(3500);
  expect(await res.json()).toMatchObject({ error: 'limit of 3 transcriptions per hour reached', retryAfter: expect.any(Number) });
  expect((await post(request, '?hold=1', audio('en.m4a'))).status()).toBe(429);       // and a new upload is refused up front
  for (const id of ids) await request.delete('/api/jobs/' + id);
});

test('bad requests get clear answers', async ({ request }) => {
  expect((await post(request, '?language=xx', audio('en.m4a'))).status()).toBe(400);
  expect((await post(request, '', '')).status()).toBe(400);
  expect((await post(request, '', audio('en.m4a'), { authorization: 'Bearer not-a-key' })).status()).toBe(401);
  const get = await request.get('/api/transcribe');
  expect(get.status()).toBe(405);
  expect(get.headers().allow).toBe('POST');
  expect((await request.get('/api/jobs/nope')).status()).toBe(404);
  expect((await request.get('/api/nothing-here')).status()).toBe(404);
});

test('other websites may call the transcription API, but not the key endpoints', async ({ request }) => {
  const pre = await request.fetch('/api/transcribe', { method: 'OPTIONS' });
  expect(pre.status()).toBe(204);
  expect(pre.headers()['access-control-allow-origin']).toBe('*');
  expect(pre.headers()['access-control-allow-headers']).toContain('Authorization');
  expect((await request.get('/api/jobs/nope')).headers()['access-control-allow-origin']).toBe('*');
  expect((await request.fetch('/api/claim', { method: 'OPTIONS' })).headers()['access-control-allow-origin']).toBeUndefined();
});

test('subtitles and text files, with and without speakers', async ({ request }) => {
  const { id } = await (await post(request, '?language=en&speakers=1', audio('two.m4a'))).json();
  const early = await request.get(`/api/jobs/${id}?format=srt`);
  if (early.status() !== 200) { expect(early.status()).toBe(409); expect((await early.json()).code).toBe('not_ready'); }
  const get = f => request.get(`/api/jobs/${id}?wait=30&format=${f}`);
  const srt = await get('srt');
  expect(srt.headers()['content-type']).toBe('application/x-subrip; charset=utf-8');
  expect(await srt.text()).toMatch(/^1\n00:00:00,\d{3} --> 00:00:\d\d,\d{3}\nSpeaker 1: \S/);
  const vtt = await get('vtt');
  expect(vtt.headers()['content-type']).toContain('text/vtt');
  expect(await vtt.text()).toMatch(/^WEBVTT\n\n00:00:00\.\d{3} --> 00:00:\d\d\.\d{3}\n<v Speaker 1>\S/);
  expect(await (await get('txt')).text()).toMatch(/^Speaker 1: [^]*\nSpeaker 2: /);
  const bad = await get('docx');
  expect(bad.status()).toBe(400); expect((await bad.json()).code).toBe('bad_format');
});

test('wait: one request instead of polling, for everything that was asked for', async ({ request }) => {
  const { id } = await (await post(request, '?language=en&polish=1&summary=1', audio('en.m4a'))).json();
  const job = await (await request.get(`/api/jobs/${id}?wait=30`)).json();
  if (!REAL) { expect(job).toMatchObject({ status: 'done', polish: 'done' }); expect(job.summary).toBeTruthy(); expect(job.summaryError).toBeUndefined(); }
  expect(Date.parse(job.expiresAt)).toBeGreaterThan(Date.now() + 3500e3);
  for (const w of ['31', '-1', '1.5', 'x']) expect((await request.get(`/api/jobs/${id}?wait=${w}`)).status(), w).toBe(400);
  const held = await (await post(request, '?hold=1', audio('en.m4a'))).json(), t = Date.now();
  expect((await (await request.get(`/api/jobs/${held.id}?wait=1`)).json()).status).toBe('uploaded');   // time runs out: the job as it is
  expect(Date.now() - t).toBeGreaterThan(900);
  expect(Date.parse(held.expiresAt)).toBeLessThan(Date.now() + 601e3);
});

test('0 and false switch an option off, and /start changes only what it mentions', async ({ request }) => {
  const a = await (await post(request, '?language=en&hold=0&polish=0&summary=false', audio('en.m4a'))).json();
  expect(a.status).not.toBe('uploaded');
  expect((await (await request.get(`/api/jobs/${a.id}?wait=30`)).json()).polish).toBeUndefined();
  const b = await (await post(request, '?hold=1&polish=1&summary=1', audio('en.m4a'))).json();
  await request.post(`/api/jobs/${b.id}/start?language=en&polish=0`);
  const job = await waitJob(request, b.id, j => ['done', 'failed'].includes(j.polish));
  expect(job.paragraphs).toBeUndefined();
  expect(job.summary).toBeTruthy();
});

test('a prompt reaches the engine, more languages are accepted, and a failed summary says so', async ({ request }) => {
  test.skip(REAL, 'needs the stand-ins');
  const { id } = await (await post(request, `?language=fr&summary=1&polish=1&prompt=${encodeURIComponent('Zyx,\nsummary must fail')}`, audio('en.m4a'))).json();
  const job = await (await request.get(`/api/jobs/${id}?wait=30`)).json();
  expect(job).toMatchObject({ status: 'done', language: 'fr', polish: 'done', summaryError: expect.any(String) });
  expect(job.text).toContain('Zyx, summary must fail');
  expect(job.paragraphs.length).toBeGreaterThan(0);
  expect(job.summary).toBeUndefined();
  const long = await post(request, '?prompt=' + 'a'.repeat(501), audio('en.m4a'));
  expect(long.status()).toBe(400); expect((await long.json()).code).toBe('prompt_too_long');
});

test('errors carry a code, in the answer and in a failed job', async ({ request }) => {
  expect(await (await post(request, '?language=xx', 'x')).json()).toMatchObject({ code: 'bad_language', error: expect.any(String) });
  expect(await (await post(request, '', '')).json()).toMatchObject({ code: 'empty_body' });
  expect(await (await request.get('/api/jobs/nope')).json()).toMatchObject({ code: 'not_found' });
  const { id } = await (await post(request, '', audio('not-audio.txt'))).json();
  expect(await waitJob(request, id)).toMatchObject({ status: 'error', code: 'unreadable_audio' });
  const srt = await request.get(`/api/jobs/${id}?format=srt`);
  expect(srt.status()).toBe(409); expect((await srt.json()).code).toBe('unreadable_audio');   // not "not ready": it never will be
});

test('usage tells what is left without spending it', async ({ request }) => {
  const usage = async (headers = {}) => (await request.get('/api/usage', { headers })).json();
  expect(await usage()).toEqual({ limit: 3, remaining: 3, resetAt: null, supporter: false });
  await post(request, '', audio('en.m4a'));
  for (let i = 0; i < 2; i++) expect(await usage()).toMatchObject({ limit: 3, remaining: 2, resetAt: expect.stringMatching(/Z$/) });
  const key = await keyFor(request, 'usage@example.com');
  expect(await usage({ authorization: 'Bearer ' + key })).toMatchObject({ limit: 30, supporter: true });
  expect((await request.get('/api/usage', { headers: { authorization: 'Bearer nope' } })).status()).toBe(401);
  expect((await request.get('/api/usage')).headers()['access-control-allow-origin']).toBe('*');
});

test('claim: the same answer for everyone, and the key only by email', async ({ request }) => {
  const key = await keyFor(request, 'claim@example.com');
  const ask = email => request.post('/api/claim', { data: { email } });
  const [yes, no] = [await ask('claim@example.com'), await ask('stranger@example.com')];
  expect([yes.status(), await yes.text()]).toEqual([no.status(), await no.text()]);
  expect(await yes.text()).not.toContain('tr_');
  expect((await mailTo('claim@example.com')).auth).toBe('Bearer e2e-mail');
  expect(key).toMatch(/^tr_/);
  expect(await mailTo('stranger@example.com')).toBeNull();
  await ask('Claim@example.com');
  expect((await ask('claim@example.com')).status()).toBe(429);   // three emails an hour to one address, whatever its case
  for (const bad of ['no', 'a@b.co, c@d.co', 'x <a@b.co>']) expect((await ask(bad)).status(), bad).toBe(400);
});
