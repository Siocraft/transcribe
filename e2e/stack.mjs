// Boots a private Transcribe for the end-to-end tests: its own port and temp data, nothing shared with a running service.
// Default: stand-ins for Whisper and the language model (fast, deterministic, runs anywhere).
// E2E_REAL=1: the real models, as configured on this machine.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcribe-e2e-'));
export const PORT = Number(process.env.E2E_PORT || 3115), MODEL_PORT = PORT + 1, MAIL_PORT = PORT + 2;
Object.assign(process.env, {
  ORIGIN: `http://127.0.0.1:${PORT}`, DONORS_FILE: path.join(dir, 'donors.json'), STATS_FILE: path.join(dir, 'stats.json'),
  TMP_DIR: path.join(dir, 'uploads'), ADMIN_KEY: 'e2e-admin', BMC_WEBHOOK_SECRET: 'e2e-secret',
  RESEND_API_KEY: 'e2e-mail', MAIL_FROM: 'Transcribe <keys@example.com>', MAIL_URL: `http://127.0.0.1:${MAIL_PORT}/emails`,
});
if (!process.env.FFMPEG_BIN && !fs.existsSync('/opt/homebrew/bin/ffmpeg')) process.env.FFMPEG_BIN = 'ffmpeg';   // Linux CI: from PATH

// Stand-in for Resend, in both modes: no test sends real email. GET /?to=address returns the last email to it.
const inbox = new Map();
http.createServer((req, res) => {
  if (req.method === 'GET') return res.end(JSON.stringify(inbox.get(new URL(req.url, 'http://x').searchParams.get('to')) || null));
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => { const m = JSON.parse(body); inbox.set(m.to[0].toLowerCase(), { ...m, auth: req.headers.authorization }); res.end('{"id":"1"}'); });
}).listen(MAIL_PORT, '127.0.0.1');

if (!process.env.E2E_REAL) {
  Object.assign(process.env, { ENGINE: '', WHISPER_ARGS: '', WHISPER_BIN: path.join(here, 'fake-whisper.mjs'), WHISPER_SERVER_BIN: path.join(here, 'fake-whisper-server.mjs'), OLLAMA_URL: `http://127.0.0.1:${MODEL_PORT}` });
  process.env.SPEAKERS_DIR = path.join(dir, 'speakers');
  fs.mkdirSync(path.join(dir, 'speakers/bin'), { recursive: true });
  fs.symlinkSync(path.join(here, 'fake-speakers.mjs'), path.join(dir, 'speakers/bin/sherpa-onnx-offline-speaker-diarization'));
  for (const f of ['segmentation.onnx', 'embedding.onnx']) fs.writeFileSync(path.join(dir, 'speakers', f), '');
  // Stand-in for Ollama's /api/chat. Cleanup: the same words, punctuated. Notes and summary: fixed text in the transcript's language.
  http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.url !== '/api/chat') return res.end('{}');   // /api/generate with no prompt: the server loading or releasing the model
      const [system, user] = JSON.parse(body).messages.map(m => m.content);
      if (system.startsWith('You sit in on a live meeting')) {   // streamed in pieces, like the real one; the time is that of the first caption
        if (!user.includes('Question')) return res.end('{}');   // the warm-up at the start of a meeting
        const es = /beta\?/.test(user), said = /^(\d\d:\d\d) /m.exec(user)[1];
        for (const content of ['MEET', `ING ${said}\n`, es ? 'El 14 de ' : 'January ', es ? 'enero' : '14']) res.write(JSON.stringify({ message: { content } }) + '\n');
        return res.end(JSON.stringify({ message: { content: '' }, done: true }) + '\n');
      }
      if (system.startsWith('You write a professional summary') && user.includes('summary must fail')) { res.writeHead(500); return res.end('{}'); }
      const es = /\b(esta|una|prueba|servicio|español)\b/i.test(user);
      const content = system.startsWith('You fix the punctuation') ? user[0].toUpperCase() + user.slice(1) + (/[.?!]$/.test(user) ? '' : '.')
        : system.startsWith('List the key points') ? (es ? '- Nota de prueba' : '- Test note')
        : user.includes('[S2]') ? '[S1] tests the service.\n\n## Action items\n- [S2] sends the report'
        : es ? 'Resumen de prueba en dos frases. Trata de una prueba del servicio.\n\n- Primer punto clave\n- Segundo punto clave'
          : 'Stand-in summary in two sentences. It is about a test of the service.\n\n- First key point\n- Second key point';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: { content } }));
    });
  }).listen(MODEL_PORT, '127.0.0.1');
}

const { createServer } = await import('../server.mjs');
createServer().listen(PORT, '127.0.0.1', () => console.log(`e2e stack on http://127.0.0.1:${PORT} (${process.env.E2E_REAL ? 'real models' : 'stand-ins'})`));
