// Turns apps/web/public/_headers into nginx lines for the `web` image (M15-B1), so the image serves exactly the security
// headers the repository already declares, from one source: change _headers, and the next image follows.
//
//   node tools/images/web-headers.ts apps/web/public/_headers <out-dir>
//
// Writes <out-dir>/all.conf (the block "/*": every answer) and <out-dir>/t.conf (the block "/t/*": the tracking script,
// added to all.conf there). A block for any other path stops the build: nginx would not apply it, and a header that is
// silently missing is worse than a failed build. A value nginx cannot hold as it is ($, ", \) stops the build too.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILE_OF_PATH: Record<string, string> = { '/*': 'all.conf', '/t/*': 't.conf' };

export function nginxHeaderFiles(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trimEnd();
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const where = `_headers line ${index + 1}`;
    if (!/^\s/.test(line)) {
      const file = FILE_OF_PATH[line];
      if (!file) throw new Error(`${where}: the path "${line}" has no place in the web image (tools/images)`);
      if (out.has(file)) throw new Error(`${where}: the path "${line}" is given twice`);
      current = [];
      out.set(file, current);
      continue;
    }
    if (!current) throw new Error(`${where}: a header before any path`);
    const m = /^\s+([A-Za-z0-9-]+):\s*(.+)$/.exec(line);
    if (!m) throw new Error(`${where}: not "Name: value"`);
    const [, name, value] = m as unknown as [string, string, string];
    if (/["\\$\p{Cc}]/u.test(value))
      throw new Error(`${where}: the value of ${name} has a sign nginx would change`);
    current.push(`add_header ${name} "${value}" always;`);
  }
  for (const [path, file] of Object.entries(FILE_OF_PATH))
    if (!out.get(file)?.length) throw new Error(`_headers: no headers for "${path}"`);
  return out;
}

if (import.meta.main) {
  const [source, outDir] = process.argv.slice(2);
  if (!source || !outDir) {
    console.error('usage: node tools/images/web-headers.ts <_headers file> <out-dir>');
    process.exit(2);
  }
  const files = nginxHeaderFiles(readFileSync(source, 'utf8'));
  mkdirSync(outDir, { recursive: true });
  for (const [file, lines] of files) writeFileSync(join(outDir, file), `${lines.join('\n')}\n`);
  console.log(`web-headers: ${[...files].map(([f, l]) => `${f} ${l.length}`).join(', ')}`);
}
