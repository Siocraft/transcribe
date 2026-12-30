// Files over 100 MB and the cut editor, in a real browser: the shrinking is the real thing, on audio made here.
import fs from 'node:fs';
import { test, expect, LOCALES, sign } from './helpers.mjs';

// 16-bit stereo WAV at 48 kHz: a tone wherever loud(second) says so, digital silence elsewhere
function wav(file, secs, loud) {
  const RATE = 48000, sec = Buffer.alloc(RATE * 4), h = Buffer.alloc(44);
  for (let i = 0; i < RATE; i++) { const v = Math.round(9000 * Math.sin(i / 17)); sec.writeInt16LE(v, i * 4); sec.writeInt16LE(v, i * 4 + 2); }
  h.write('RIFF', 0); h.writeUInt32LE(36 + secs * RATE * 4, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(secs * RATE * 4, 40);
  const quiet = Buffer.alloc(RATE * 4), fd = fs.openSync(file, 'w');
  fs.writeSync(fd, h); for (let s = 0; s < secs; s++) fs.writeSync(fd, loud(s) ? sec : quiet); fs.closeSync(fd);
}
// what the page sends to the server
const uploads = page => { const sent = []; page.on('request', q => { if (q.url().includes('/api/transcribe')) sent.push(q); }); return sent; };
const finish = async (page, T) => {
  await page.click('#go');
  await expect(page.locator('#mTitle')).toHaveText(T.readyTitle, { timeout: 40e3 });   // one transcription at a time: other tests may be ahead
  await page.locator('#modal [data-close]').first().click();
};
const markWithKeys = async (page, startPresses) => { await page.click('#cAdd'); for (let i = 0; i < startPresses; i++) await page.locator('#cA').press('ArrowLeft'); };

for (const [lang, L] of Object.entries(LOCALES)) {
  const T = L.T;
  test.describe(`${lang} big files`, () => {
    test.beforeEach(async ({ page }) => { await page.goto(L.home); });

    test('a file over 100 MB is made smaller, uploaded, and keeps its original times', async ({ page }, info) => {
      const f = info.outputPath('big.wav'); wav(f, 600, s => s < 2 || (s >= 102 && s < 130));   // silence from 0:02 to 1:42, and from 2:10 to the end
      expect(fs.statSync(f).size).toBeGreaterThan(100 * 1024 * 1024);
      const sent = uploads(page);
      await page.setInputFiles('#file', f);
      await expect(page.locator('#prep')).toBeVisible();
      await expect(page.locator('#go')).toBeDisabled();
      await expect(page.locator('#pTag')).toHaveText(T.uploadedTag, { timeout: 45e3 });
      await expect(page.locator('#pTitle')).toHaveText(/^110 MB .* \d\.\d MB$/);
      await expect(page.locator('#pFacts')).toContainText('10:00');
      expect(sent).toHaveLength(1);                                                // the original never left the browser
      await finish(page, T);
      await expect(page.locator('#segs time')).toHaveText(['00:00', '01:42']);     // the stand-in's second line is at 3 s of the shortened file
      await expect(page.locator('#segs .gap')).toHaveText([/1 min \d+ s/, /7 min \d+ s/]);
      await expect(page.locator('#docMeta')).toContainText(T.origTimes);
      await expect(page.locator('#lib .row')).toContainText('10:00');
      await expect(page.locator('#prep')).toBeHidden();
      await expect(page.locator('#status')).toHaveText(T.noFile);
    });

    test('a small file gets its long silence shortened too, without a panel', async ({ page }, info) => {
      const f = info.outputPath('small.wav'); wav(f, 40, s => s < 2 || s >= 32);
      const sent = uploads(page);
      await page.setInputFiles('#file', f);
      await expect(page.locator('#status')).toHaveText(new RegExp(T.uploadedQuiet.split('{s}')[0] + '30 s'));
      await expect(page.locator('#drop')).toBeVisible();
      expect(sent).toHaveLength(1);
      expect(await page.evaluate(() => made.blob.size)).toBeLessThan(100e3);
      await finish(page, T);
      await expect(page.locator('#segs time')).toHaveText(['00:00', '00:32']);
    });

    test('cancel while it is being made smaller', async ({ page }, info) => {
      const f = info.outputPath('big.wav'); wav(f, 600, () => true);
      const sent = uploads(page);
      await page.setInputFiles('#file', f);
      await expect(page.locator('#prep')).toBeVisible();
      await page.click('#pCancel');
      await expect(page.locator('#drop')).toBeVisible();
      await expect(page.locator('#status')).toHaveText(T.noFile);
      await page.waitForTimeout(1500);
      expect(sent).toHaveLength(0);
    });

    test('cut a part out of a small file, reload mid-job, and the times still match', async ({ page, request }, info) => {
      const f = info.outputPath('small.wav'); wav(f, 90, () => true);
      const sent = uploads(page);
      await page.setInputFiles('#file', f);
      await expect(page.locator('#status')).toHaveText(T.uploaded);
      const old = await page.evaluate(() => up.id);
      await page.click('#cut');
      await expect(page.locator('#cutter')).toBeVisible();
      await expect(page.locator('#cSave')).toBeDisabled();
      await markWithKeys(page, 60);                                                // from the middle third back to the start
      await expect(page.locator('#cT0')).toHaveText('00:00');
      await page.click('#cDel');
      await expect(page.locator('#cList li')).toHaveCount(1);
      await expect(page.locator('#cFacts')).toContainText('01:00');
      await expect(page.locator('#cFacts')).toContainText('00:30');
      await page.click('#cSave');
      await expect(page.locator('#pTitle')).toHaveText(T.cutsSaved);
      await expect(page.locator('#pTag')).toHaveText(T.uploadedTag);
      expect(sent).toHaveLength(2);
      expect((await request.get('/api/jobs/' + old)).status()).toBe(404);       // the uncut upload is gone from the server
      await page.click('#go');
      await expect.poll(() => page.evaluate(() => localStorage.getItem('pending'))).not.toBeNull();
      await page.reload();
      await expect(page.locator('#mTitle')).toHaveText(T.readyTitle, { timeout: 40e3 });   // one transcription at a time: other tests may be ahead
      await page.locator('#modal [data-close]').first().click();
      await expect(page.locator('#segs time')).toHaveText(['01:00', '01:03']);
      await expect(page.locator('#segs .gap.cut')).toHaveText(T.gapCut.replace('{n}', '1 min').replace('{a}', '00:00').replace('{b}', '01:00'));
    });

    test('drag to mark, move an edge, put a part back, leave without saving', async ({ page }, info) => {
      const f = info.outputPath('small.wav'); wav(f, 100, () => true);
      const sent = uploads(page);
      await page.setInputFiles('#file', f);
      await expect(page.locator('#status')).toHaveText(T.uploaded);
      await page.click('#cut');
      await expect(page.locator('#cutter')).toBeVisible();
      const box = await page.locator('#cZoom').boundingBox(), at = p => [box.x + box.width * p, box.y + 40];
      const drag = async (a, b) => { await page.mouse.move(...at(a)); await page.mouse.down(); await page.mouse.move(...at((a + b) / 2)); await page.mouse.move(...at(b)); await page.mouse.up(); };
      await drag(0.2, 0.4);
      await expect(page.locator('#cT0')).toHaveText(/00:(19|20)/);
      await expect(page.locator('#cLen')).toHaveText(/^(19|20|21) s$/);
      await drag(0.4, 0.6);                                                        // grabs the end edge
      await expect(page.locator('#cLen')).toHaveText(/^(39|40|41) s$/);
      await page.click('#cPlay');
      await expect(page.locator('#cPill')).toHaveClass(/playing/);                  // also proves the security policy lets the file play
      await page.click('#cPlay');
      await expect(page.locator('#cPill')).not.toHaveClass(/playing/);
      await page.click('#cDel');
      await expect(page.locator('#cSave')).toBeEnabled();
      await page.locator('#cList button').click();
      await expect(page.locator('#cSave')).toBeDisabled();
      await page.click('#cCancel');
      await expect(page.locator('#drop')).toBeVisible();
      await expect(page.locator('#go')).toBeEnabled();                             // the first upload is still good
      expect(sent).toHaveLength(1);
    });

    // stand-ins for the shrinking, to reach the two dead ends without hours of audio
    const fake = (page, body) => page.route('**/public/shrink.js*', r => r.fulfill({ contentType: 'text/javascript', body: `export const restore = s => s; export async function shrink() { ${body} }` }));
    test('still over 3 hours: see how much to cut, or use the first 3 hours', async ({ page }, info) => {
      await fake(page, `return { blob: new Blob(['x']), duration: 15000, left: 13085, removed: [{ start: 100, end: 2015, kind: 'quiet' }], peaks: Array(60000).fill(.2), overAt: 12714 };`);
      const f = info.outputPath('long.wav'); wav(f, 600, () => false);
      await page.setInputFiles('#file', f);
      await expect(page.locator('#pTitle')).toHaveText(T.overTitle);
      await expect(page.locator('#pText')).toContainText('39 min');
      await expect(page.locator('#go')).toHaveText(T.cutParts);
      await page.click('#go');
      await expect(page.locator('#cutter')).toBeVisible();
      await expect(page.locator('#cNeedT')).toHaveText(T.needCut.replace('{x}', '39 min').replace('{h}', 3));
      await expect(page.locator('#cFacts')).toContainText(T.outOf.replace('{a}', '3:38:05').replace('{b}', '3:00:00'));
      await expect(page.locator('#cutter .offer')).toBeVisible();
      await page.evaluate(() => markPart(5000, 8600)); await page.click('#cDel');            // an hour out
      await expect(page.locator('#cNeed')).toHaveClass('fits');
      await expect(page.locator('#cutter .offer')).toBeHidden();
      await page.click('#cCancel');
      await page.click('#pFirst');
      await expect(page.locator('#pTag')).toHaveText(T.uploadedTag);
      await expect(page.locator('#pFacts')).toContainText(T.youRemoved);
    });
    test('over 3 hours: a supporter claims the key and the whole recording continues', async ({ page, request }, info) => {
      const email = `long-${lang}@example.com`, event = JSON.stringify({ type: 'donation.created', data: { supporter_email: email } });
      await page.route('**/public/shrink.js*', r => r.fulfill({ contentType: 'text/javascript', body: `export const restore = s => s; export async function shrink(f, { limit }) {
        window.asked = [...(window.asked || []), limit];
        return { blob: new Blob(['x']), duration: 15000, left: 13085, removed: [{ start: 100, end: 2015, kind: 'quiet' }], peaks: Array(60000).fill(.2), overAt: limit < 13085 ? 12714 : null }; }` }));
      const f = info.outputPath('long.wav'); wav(f, 600, () => false);
      const sent = uploads(page);
      await page.setInputFiles('#file', f);
      await page.click('#prep .offer .btn');
      await expect(page.locator('#mTitle')).toHaveText(T.payTitle);
      await request.post('/api/bmc-webhook', { data: event, headers: { 'content-type': 'application/json', 'x-signature-sha256': sign(event) } });
      await page.fill('#email', email);
      await page.click('#claim button');
      await expect(page.locator('#modal')).toBeHidden();
      await expect(page.locator('#pTag')).toHaveText(T.uploadedTag);
      expect(await page.evaluate(() => window.asked)).toEqual([3 * 3600 - 1, 8 * 3600 - 1]);
      expect(sent).toHaveLength(1);
      expect(sent[0].headers().authorization).toMatch(/^Bearer tr_/);
      await expect(page.locator('#pFacts')).not.toContainText(T.youRemoved);
    });
    test('a browser that cannot do it says what to do', async ({ page }, info) => {
      await fake(page, `throw new Error('unsupported');`);
      const f = info.outputPath('big.wav'); wav(f, 600, () => false);
      const sent = uploads(page);
      await page.setInputFiles('#file', f);
      await expect(page.locator('#pTitle')).toHaveText(T.badTitle);
      await expect(page.locator('#pOther')).toBeVisible();
      await expect(page.locator('#goRow')).toBeHidden();
      expect(sent).toHaveLength(0);
    });
  });
}
