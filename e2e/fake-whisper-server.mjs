#!/usr/bin/env node
// Stand-in for whisper-server in the end-to-end tests: each finished utterance is the next line of a short script, and
// an utterance still being spoken is the start of that line. The server asks for a wider window on the final pass.
import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const SCRIPT = { en: ['The beta opens on January 14.', 'When did we say the beta opens?', 'Thank you, that is all for today.'],
  es: ['Es una prueba: la beta abre el 14 de enero.', '¿Cuándo dijimos que abre la beta?', 'Gracias, eso es todo por hoy.'] };
let n = 0;
http.createServer((req, res) => {
  const parts = [];
  req.on('data', c => parts.push(c));
  req.on('end', () => {
    const form = Buffer.concat(parts).toString('latin1'), field = k => new RegExp(`name="${k}"\\r\\n(?:[^\\r]+\\r\\n)*\\r\\n([^\\r]*)`).exec(form)?.[1];
    const lines = SCRIPT[field('language')] || SCRIPT.en, last = Number(field('audio_ctx')) >= 768, line = lines[Math.min(n, 2)];
    if (last) n++;
    res.end(JSON.stringify({ language: field('language') === 'es' ? 'spanish' : 'english', segments: [{ text: ' ' + (last ? line : line.split(' ').slice(0, 3).join(' ')), no_speech_prob: 0, avg_logprob: -0.1 }] }));
  });
}).listen(port, '127.0.0.1');
