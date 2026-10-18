// Dev helper: pretty-print a section of a Stitch export for reference.
// Usage: node scripts/extract-modal.mjs <html-file> <start-id> [end-id]
import fs from 'node:fs';

const [file, startId, endId = 'snapdom-sandbox'] = process.argv.slice(2);
const html = fs.readFileSync(file, 'utf8');
const start = html.indexOf(`id="${startId}"`);
const end = html.indexOf(`id="${endId}"`, start);
const chunk = html.slice(Math.max(0, start), end > start ? end : start + 20000);
const pretty = chunk
  .replace(/></g, '>\n<')
  .replace(/(class|style)="[^"]{80,}"/g, (m) => `${m.slice(0, 60)}…"`);
console.log(`--- ${file} :: ${startId} (${pretty.length} chars) ---`);
console.log(pretty);
