// Live meetings, start to finish, with a recording played into Chromium's fake microphone.
// One meeting runs at a time on the server, so these run one after another.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, LOCALES, REAL, fx } from './helpers.mjs';

const wav = path.join(os.tmpdir(), `transcribe-mic-${process.pid}.wav`);
const ffmpeg = process.env.FFMPEG_BIN || (fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg');
if (!fs.existsSync(wav)) execFileSync(ffmpeg, ['-v', 'error', '-y', ...(REAL ? [] : ['-t', '1.5']), '-i', fx('en.m4a'), '-af', 'apad=pad_dur=1.2', '-ar', '48000', '-ac', '1', wav]);
test.describe.configure({ mode: 'default' });
test.use({ permissions: ['microphone'], launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--use-file-for-fake-audio-capture=' + wav] } });
test.afterAll(() => fs.rmSync(wav, { force: true }));

const SAY = { en: { beta: 'The beta opens on January 14.', q: 'When did we say the beta opens?', a: 'January 14' }, es: { beta: 'Es una prueba: la beta abre el 14 de enero.', q: '¿Cuándo dijimos que abre la beta?', a: 'El 14 de enero' } };
async function supporter(page, request) {
  const { createHmac } = await import('node:crypto');
  const raw = JSON.stringify({ type: 'donation.created', data: { supporter_email: 'live@example.com' } });
  await request.post('/api/bmc-webhook', { data: raw, headers: { 'Content-Type': 'text/plain', 'x-signature-sha256': createHmac('sha256', 'e2e-secret').update(raw).digest('hex') } });
  const { key } = await (await request.post('/api/claim', { data: { email: 'live@example.com' } })).json();
  await page.addInitScript(k => localStorage.setItem('apiKey', k), key);
  return key;
}
const begin = async (page, L, from = 'room') => {
  await page.goto(L.home);
  await page.click('#mode [data-m=live]');
  await page.click(`#langs [data-l="${L.speech}"]:not([data-mixed])`);
  await page.check(`[name=from][value=${from}]`);
  await page.click('#lGo');
  await expect(page.locator('#meet')).toBeVisible();
};

for (const [lang, L] of Object.entries(LOCALES)) {
  if (REAL && lang === 'es') continue;   // the recording is in English
  test(`${lang}: captions and an answer arrive, and the meeting is saved with its answers and summary`, async ({ page, request }) => {
    await supporter(page, request);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await begin(page, L);
    if (REAL) await expect(page.locator('#mList')).toContainText(L.says);
    else {
      await expect(page.locator('#mList')).toContainText(SAY[lang].beta);
      await expect(page.locator('.ans h3')).toHaveText(SAY[lang].a);
      await expect(page.locator('#mList mark')).toHaveText(SAY[lang].q);
      await expect(page.locator('.ans .src')).toHaveText(L.T.fromMeeting.replace('{t}', '00:00'));
      await expect(page.locator('#mList b')).toHaveCount(0);                       // one microphone: nobody is named
    }
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/live-${lang}.png` });
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('transcripts'))?.[0].segments.length ?? 0)).toBeGreaterThan(0);   // saved while it runs
    await page.click('#mEnd');
    await expect(page.locator('#meet')).toBeHidden();
    await expect(page.locator('#doc')).toBeVisible();
    await expect(page.locator('#segs')).toContainText(REAL ? L.says : SAY[lang].beta);
    if (!REAL) { await page.click('#vAns'); await expect(page.locator('#segs')).toContainText(SAY[lang].a); }
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/doc-${lang}.png` });
    await page.click('#view [data-v=summary]');
    await expect(page.locator('#segs .wait')).toHaveCount(0);
    if (!REAL) await expect(page.locator('#segs')).toContainText(L.stubSummary);
    await page.reload();
    await expect(page.locator('#lib .row')).toHaveCount(1);
    expect(errors).toEqual([]);
  });
}

test('a call names the two sides, pause stops the sound, and a second meeting has to wait', async ({ page, request }) => {
  test.skip(REAL, 'needs the scripted engine');
  const key = await supporter(page, request);
  await page.addInitScript(() => {   // headless Chromium has no tab to share: a second copy of the microphone stands in for the call
    navigator.mediaDevices.getDisplayMedia = () => navigator.mediaDevices.getUserMedia({ audio: true });
  });
  await begin(page, LOCALES.en, 'call');
  await expect(page.locator('#mList b').first()).toBeVisible();
  const again = await request.post('/api/meetings', { headers: { Authorization: 'Bearer ' + key }, data: {} });
  expect(again.status()).toBe(409);
  await page.click('#mPause');
  await expect(page.locator('#mState')).toHaveText('Paused');
  await page.waitForTimeout(800);
  let sent = 0; page.on('request', r => { if (r.url().includes('/audio')) sent++; });
  await page.waitForTimeout(1200);
  expect(sent).toBe(0);
  await page.click('#mPause');
  await expect.poll(() => sent).toBeGreaterThan(0);
  await page.click('#mEnd');
  await expect(page.locator('#segs')).toContainText(/(You|Others): /);
});

test('without a supporter key the page says so and the server refuses', async ({ page, request }) => {
  await page.goto('/');
  await page.click('#mode [data-m=live]');
  await expect(page.locator('#lMsg')).toHaveText(LOCALES.en.T.needKey);
  await page.click('#lGo');
  await expect(page.locator('#modal')).toBeVisible();
  expect((await request.post('/api/meetings', { data: {} })).status()).toBe(401);
});

test('phone: only the microphone is offered, and nothing is wider than the screen', async ({ page, request }) => {
  test.skip(REAL, 'layout only');
  await page.setViewportSize({ width: 390, height: 844 });
  await supporter(page, request);
  await page.addInitScript(() => { delete MediaDevices.prototype.getDisplayMedia; });
  await page.goto('/');
  await page.click('#mode [data-m=live]');
  await expect(page.locator('#lFrom')).toBeHidden();
  await page.click('#lGo');
  await expect(page.locator('.ans h3')).toBeVisible();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/phone.png` });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.click('#mEnd');
  await expect(page.locator('#doc')).toBeVisible();
});
