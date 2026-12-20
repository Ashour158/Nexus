import * as XLSX from 'xlsx';

const maxBytes = 5_000_000;
const maxExpanded = 16_000_000;
const invalid = () => new Error('Use a plain, unencrypted XLSX workbook with one visible worksheet.');

// Restrict the ZIP subset before handing it to the workbook parser. Check
// actual expanded bytes too: archive size declarations alone are untrusted.
async function checkArchive(buffer: ArrayBuffer) {
  const view = new DataView(buffer);
  const u16 = (n: number) => view.getUint16(n, true);
  const u32 = (n: number) => view.getUint32(n, true);
  const end = buffer.byteLength - 22;
  if (end < 0 || buffer.byteLength > maxBytes || u32(end) !== 0x06054b50 ||
      u32(end + 4) || u16(end + 20)) throw invalid();
  const count = u16(end + 10);
  const start = u32(end + 16);
  if (!count || count > 100 || u16(end + 8) !== count || start + u32(end + 12) !== end) throw invalid();
  const names = new Set<string>();
  let offset = start;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (u32(offset) !== 0x02014b50) throw invalid();
    const local = u32(offset + 42);
    const method = u16(offset + 10);
    const compressed = u32(offset + 20);
    const expanded = u32(offset + 24);
    const length = u16(offset + 28);
    const flags = u16(offset + 8);
    const payload = local + 30 + length + u16(local + 28);
    if (u32(local) !== 0x04034b50 || (flags & ~0x806) || flags !== u16(local + 6) ||
        ![0, 8].includes(method) || method !== u16(local + 8) ||
        compressed !== u32(local + 18) || expanded !== u32(local + 22) ||
        payload + compressed > start || u16(local + 26) !== length) throw invalid();
    const decode = (at: number) => new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(buffer, at, length));
    const name = decode(offset + 46);
    if (name !== decode(local + 30) || names.has(name) || name.includes('..') ||
        !/^(?:[\w.[\]\-/ ]+\.(?:xml|rels)|[\w\-/]+\/)$/i.test(name) ||
        /externalLinks|embeddings|activeX|macrosheets/i.test(name)) throw invalid();
    names.add(name);
    total += expanded;
    if (total > maxExpanded) throw new Error('Workbook exceeds 16 MB when expanded.');
    const data = new Blob([buffer.slice(payload, payload + compressed)]).stream();
    const reader = (method === 8 ? data.pipeThrough(new DecompressionStream('deflate-raw')) : data).getReader();
    let size = 0;
    const decoder = new TextDecoder();
    let xml = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > expanded) {
        await reader.cancel();
        throw invalid();
      }
      xml += decoder.decode(chunk.value, { stream: true });
    }
    xml += decoder.decode();
    if (size !== expanded || /<!DOCTYPE|<!ENTITY|TargetMode\s*=\s*["']External/i.test(xml)) throw invalid();
    if (/<(?:\w+:)?f[\s/>]/i.test(xml)) throw new Error('Replace formulas with their text values.');
    offset += 46 + length + u16(offset + 30) + u16(offset + 32);
  }
  if (offset !== end || !names.has('xl/workbook.xml')) throw invalid();
}

export async function readWorkbook(buffer: ArrayBuffer) {
  await checkArchive(buffer);
  const book = XLSX.read(buffer, { type: 'array', cellFormula: true, cellHTML: false, cellText: false, sheetStubs: true });
  if (book.SheetNames.length !== 1 || book.Workbook?.Sheets?.[0]?.Hidden) throw invalid();
  const sheet = book.Sheets[book.SheetNames[0]!]!;
  if (!sheet?.['!ref'] || sheet['!merges']?.length) throw invalid();
  const range = XLSX.utils.decode_range(sheet['!ref']);
  if (range.s.r !== 0 || range.s.c !== 0 || range.e.r > 5000 || range.e.c >= 64) {
    throw new Error('Start at A1 and use up to 5,000 rows and 64 columns.');
  }
  const rows: string[][] = [];
  let chars = 0;
  for (let r = 0; r <= range.e.r; r++) {
    const cells = [];
    for (let c = 0; c <= range.e.c; c++) {
      const address = XLSX.utils.encode_cell({ r, c });
      const cell = sheet[address];
      if (cell && (cell.f || cell.F || cell.l || !['s', 'z'].includes(cell.t))) {
        throw new Error('Enter ' + address + ' as plain text to preserve the exact value.');
      }
      const value = String(cell?.v ?? '');
      chars += value.length + 3;
      if (chars > maxBytes || value.length > 32767) throw new Error('Worksheet is too large.');
      cells.push(value);
    }
    rows.push(cells);
  }
  return rows;
}

export function writeWorkbook(rows: string[][]) {
  const book = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  sheet['!cols'] = (rows[0] ?? []).map(() => ({ wch: 22 }));
  XLSX.utils.book_append_sheet(book, sheet, 'Records');
  return XLSX.write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}
