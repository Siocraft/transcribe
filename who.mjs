// `npm run who`: the real people on the site and the line, asked from the running server with the owner key.
// `npm run who:live`: the same, redrawn every 2 seconds until Ctrl+C.
import { Console } from 'node:console';
import { Writable } from 'node:stream';
const { PORT = 3015, ADMIN_KEY } = process.env, live = process.argv.includes('live');
if (!ADMIN_KEY) { console.error('Set ADMIN_KEY in .env first.'); process.exit(1); }

// The whole screen as one string, so it can be written in one go.
async function frame() {
  let out = '';
  const c = new Console(new Writable({ write(chunk, _, done) { out += chunk; done(); } }));
  const res = await fetch(`http://127.0.0.1:${PORT}/api/live?key=${encodeURIComponent(ADMIN_KEY)}`).catch(() => null);
  if (!res?.ok) c.log(res ? `The server answered ${res.status}: wrong ADMIN_KEY, or it needs a restart to get this route.` : 'The server is not running.');
  else {
    const r = await res.json();
    c.log(`${new Date().toLocaleTimeString()}  On the site now: ${r.active} real (the page shows ${r.shown})`);
    if (r.people.length) c.table(r.people);
    c.log(`Being transcribed or in line: ${r.jobs.length}`);
    if (r.jobs.length) c.table(r.jobs);
  }
  return out;
}

if (!live) process.stdout.write(await frame());
else {
  // No flicker: nothing is erased before drawing. Each frame goes to the top-left and overwrites the last one line by
  // line (\x1b[K clears the rest of each line, \x1b[J what is left below), on the terminal's alternate screen.
  const draw = async () => process.stdout.write('\x1b[H' + (await frame() + '\nCtrl+C to stop').replaceAll('\n', '\x1b[K\n') + '\x1b[K\x1b[J');
  process.stdout.write('\x1b[?1049h\x1b[?25l');                                     // alternate screen, cursor hidden
  process.on('SIGINT', () => { process.stdout.write('\x1b[?25h\x1b[?1049l'); process.exit(0); });   // put the terminal back
  await draw();
  setInterval(draw, 2000);
}
