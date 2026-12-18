import { Unzip, UnzipInflate, zipSync } from 'fflate';
import * as XLSX from 'xlsx';

export function readWorkbook(buffer: ArrayBuffer) {
  const data = new Uint8Array(buffer);
  const reject = (): never => {
    throw Error('ملف Excel غير آمن أو تالف أو تجاوز حدود الموارد');
  };
  if (data.length > 5242880 || data[0] !== 80 || data[1] !== 75 || data[2] !== 3 || data[3] !== 4)
    reject();
  // Count actual expansion rather than trusting ZIP sizes. Rebuild the archive from inspected entries.
  const parts: Record<string, Uint8Array> = Object.create(null);
  let expanded = 0,
    files = 0,
    done = 0;
  const stream = new Unzip((file) => {
    if (
      ++files > 256 ||
      file.name.includes('..') ||
      file.name.includes('\\') ||
      file.name.startsWith('/') ||
      !/^(xl\/|_rels\/|docProps\/|\[Content_Types\]\.xml$)/.test(file.name) ||
      /vbaProject|externalLinks|embeddings|macrosheets|activeX|\.bin$/i.test(file.name) ||
      file.name in parts ||
      (file.originalSize || 0) > 25 * 1024 * 1024 ||
      ![0, 8].includes(file.compression)
    )
      reject();
    const blocks: Uint8Array[] = [];
    let length = 0;
    file.ondata = (err, chunk, last) => {
      if (err || (expanded += chunk.length) > 25 * 1024 * 1024) reject();
      blocks.push(chunk);
      length += chunk.length;
      if (last) {
        const full = new Uint8Array(length);
        let offset = 0;
        for (const b of blocks) {
          full.set(b, offset);
          offset += b.length;
        }
        if (/\.(xml|rels)$/i.test(file.name)) {
          const xml = new TextDecoder('utf-8', { fatal: true }).decode(full);
          if (
            /<!DOCTYPE|<!ENTITY|<(?:\w+:)?f[\s/>]|TargetMode\s*=\s*["']External|<Override\b[^>]*macroEnabled/i.test(
              xml,
            )
          )
            reject();
        }
        parts[file.name] = full;
        done++;
      }
    };
    file.start();
  });
  stream.register(UnzipInflate);
  for (let i = 0; i < data.length; i += 8192)
    stream.push(data.subarray(i, i + 8192), i + 8192 >= data.length);
  if (
    files !== done ||
    !parts['xl/workbook.xml'] ||
    !parts['[Content_Types].xml'] ||
    !parts['_rels/.rels']
  )
    reject();
  const book = XLSX.read(zipSync(parts, { level: 0 }), {
    type: 'array',
    cellFormula: true,
    cellHTML: false,
  });
  if (book.SheetNames.length !== 1) reject();
  const sheet = book.Sheets[book.SheetNames[0]];
  const range = XLSX.utils.decode_range(sheet['!ref'] || 'A1');
  if (range.e.r > 5000 || range.e.c >= 32 || (range.e.r + 1) * (range.e.c + 1) > 100000) reject();
  for (const [address, cell] of Object.entries(sheet)) {
    if (address.startsWith('!')) continue;
    const pos = XLSX.utils.decode_cell(address);
    if (pos.r > 5000 || pos.c >= 32 || cell.f || cell.F || cell.l || cell.t === 'e') reject();
  }
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
  const headers = (matrix[0] || []).map((v) => String(v).trim());
  if (!headers.length || new Set(headers).size !== headers.length || headers.filter(h => ['العنوان', 'title', 'Title'].includes(h)).length !== 1)
    reject();
  return { matrix, rows: XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '', header: headers, range: range.s.r + 1 }) };
}
