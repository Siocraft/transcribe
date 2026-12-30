#!/usr/bin/env node
// Stand-in for the speaker diarizer in the end-to-end tests: two voices in two.m4a (known by its length, which no other
// fixture shares), one voice in everything else. Prints what sherpa-onnx prints.
import fs from 'node:fs';
const seconds = (fs.statSync(process.argv.at(-1)).size - 44) / 32000;
console.log('0.031 -- 2.800 speaker_00');
if (seconds > 9 && seconds < 20) console.log('2.950 -- 6.000 speaker_01');
