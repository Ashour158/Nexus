import { checkArchive } from '@/components/import/office-archive';

export type Section = { kind: 'h1' | 'h2' | 'p' | 'products' | 'table'; text: string; rows?: string[][] };
const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function tableMarkup(rows: string[][]) {
  return '<table>' + rows.map(row => '<tr>' + row.map(cell => '<td>' + escape(cell) + '</td>').join('') + '</tr>').join('') + '</table>';
}

function regularGrid(rows: string[][]) {
  return rows.length > 0 && rows.length <= 30 && rows.every(row =>
    row.length > 0 && row.length <= 8 && row.length === rows[0]?.length);
}

export function serialize(sections: Section[]): string {
  return sections.map(({ kind, text, rows }) => kind === 'products' ? '{{lineItems}}' :
    kind === 'table' ? tableMarkup(rows ?? []) : '<' + kind + '>' + escape(text) + '</' + kind + '>').join('');
}

const decode = (text: string) => text.replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');

// Only enable visual editing when switching modes is lossless.
export function parseLayout(body: string): Section[] | null {
  const sections: Section[] = [];
  for (const match of body.matchAll(/<(h1|h2|p)>([^<]*)<\/\1>|\{\{lineItems\}\}|<table>((?:<tr>(?:<td>[^<]*<\/td>)+<\/tr>)+)<\/table>/g)) {
    if (match[3]) {
      const rows = Array.from(match[3].matchAll(/<tr>(.*?)<\/tr>/gs), row =>
        Array.from(row[1]!.matchAll(/<td>([^<]*)<\/td>/g), cell => decode(cell[1]!)));
      if (!regularGrid(rows)) return null;
      sections.push({ kind: 'table', text: '', rows });
    } else {
      sections.push(match[1] ? { kind: match[1] as Section['kind'], text: decode(match[2]!) }
        : { kind: 'products', text: '' });
    }
  }
  return serialize(sections) === body ? sections : null;
}

export async function importWord(buffer: ArrayBuffer) {
  const xml = await checkArchive(buffer, 'docx');
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const body = doc.getElementsByTagNameNS(word, 'body')[0];
  if (doc.querySelector('parsererror') || !body || doc.documentElement.localName !== 'document' ||
      doc.documentElement.namespaceURI !== word || body.parentElement !== doc.documentElement) {
    throw new Error('Invalid Word document.');
  }
  if (['del', 'ins', 'moveFrom', 'moveTo', 'fldSimple', 'fldChar', 'instrText', 'txbxContent', 'altChunk'].some(
    name => body.getElementsByTagNameNS(word, name).length,
  )) throw new Error('Accept or reject tracked changes and convert Word fields and text boxes to plain text.');
  const sections: Section[] = [];
  const textOf = (node: Element) => Array.from(node.getElementsByTagNameNS(word, 't'), t => t.textContent).join('');
  for (const paragraph of Array.from(body.children)) {
    if (paragraph.localName === 'sectPr') continue;
    if (sections.length >= 100) throw new Error('Use up to 100 sections.');
    if (paragraph.localName === 'tbl') {
      if (['tbl', 'gridSpan', 'vMerge', 'hMerge'].some(name => paragraph.getElementsByTagNameNS(word, name).length)) {
        throw new Error('Split merged cells and remove nested tables before importing.');
      }
      const rows = Array.from(paragraph.getElementsByTagNameNS(word, 'tr'), row =>
        Array.from(row.getElementsByTagNameNS(word, 'tc'), cell =>
          Array.from(cell.getElementsByTagNameNS(word, 'p'), textOf).join(' ')));
      if (!regularGrid(rows)) throw new Error('Use rectangular tables of up to 30 rows by 8 columns.');
      sections.push({ kind: 'table', text: '', rows });
      continue;
    }
    if (paragraph.localName !== 'p') throw new Error('Use paragraphs and tables in the document body.');
    if (paragraph.getElementsByTagNameNS(word, 'p').length) throw new Error('Remove nested text boxes.');
    const text = Array.from(paragraph.getElementsByTagNameNS(word, 't'), node => node.textContent).join('').trim();
    if (!text) continue;
    if (sections.length >= 100) throw new Error('Use up to 100 paragraphs.');
    const style = paragraph.getElementsByTagNameNS(word, 'pStyle')[0]?.getAttributeNS(word, 'val');
    if (text === '{{lineItems}}') sections.push({ kind: 'products', text: '' });
    else sections.push({ kind: style === 'Heading1' || style === 'Title' ? 'h1' : style === 'Heading2' ? 'h2' : 'p', text });
  }
  return importedLayout(sections);
}

export function importedLayout(sections: Section[]) {
  if (!sections.length) throw new Error('Add text to the main body of your document.');
  if (!serialize(sections).includes('{{quoteNumber}}')) sections.unshift({ kind: 'h1', text: 'Quote {{quoteNumber}}' });
  if (sections.length > 100) throw new Error('Leave room for the quote number within 100 sections.');
  const layout = serialize(sections);
  if (new TextEncoder().encode(layout).length > 131072) throw new Error('Shorten the document to 128 KiB of text.');
  return layout;
}

// A small stored ZIP for the three fixed OpenXML parts. No user-controlled
// paths, embedded assets, macros or external relationships.
function wordPackage(document: string) {
  const encode = (text: string) => new TextEncoder().encode(text);
  const parts = [
    { name: '[Content_Types].xml', xml: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
    { name: '_rels/.rels', xml: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: 'word/document.xml', xml: document },
  ].map(({ name, xml }) => ({ name: encode(name), data: encode(xml) }));
  const start = parts.reduce((n, p) => n + 30 + p.name.length + p.data.length, 0);
  const end = parts.reduce((n, p) => n + 46 + p.name.length, start);
  const bytes = new Uint8Array(end + 22);
  const view = new DataView(bytes.buffer);
  const put = (pos: number, value: number) => view.setUint32(pos, value, true);
  const short = (pos: number, value: number) => view.setUint16(pos, value, true);
  let offset = 0;
  let central = start;
  for (const { name, data } of parts) {
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    put(offset, 0x04034b50);
    short(offset + 4, 20);
    short(offset + 12, 33);
    put(offset + 14, crc ^ 0xffffffff);
    put(offset + 18, data.length);
    put(offset + 22, data.length);
    short(offset + 26, name.length);
    bytes.set(name, offset + 30);
    bytes.set(data, offset + 30 + name.length);
    put(central, 0x02014b50);
    short(central + 4, 20);
    bytes.set(bytes.subarray(offset + 4, offset + 30), central + 6);
    put(central + 42, offset);
    bytes.set(name, central + 46);
    central += 46 + name.length;
    offset += 30 + name.length + data.length;
  }
  put(end, 0x06054b50);
  short(end + 8, parts.length);
  short(end + 10, parts.length);
  put(end + 12, end - start);
  put(end + 16, start);
  return bytes.buffer;
}

export function exportWord(body: string, language: string) {
  const sections = parseLayout(body);
  if (!sections || !sections.length || sections.length > 100 || !body.includes('{{quoteNumber}}') ||
      new TextEncoder().encode(body).length > 131072) {
    throw new Error('Include a quote number and 1 to 100 visual sections within 128 KiB.');
  }
  const issue = layoutError(body);
  if (issue) throw new Error(issue);
  const paragraphs = sections.map(({ kind, text, rows }) => {
    if (kind === 'table' && rows) {
      const grid = rows[0]!.map(() => '<w:gridCol/>').join('');
      return '<w:tbl><w:tblGrid>' + grid + '</w:tblGrid>' + rows.map(row =>
        '<w:tr>' + row.map(cell => '<w:tc><w:p><w:r><w:t xml:space="preserve">' + escape(cell) +
          '</w:t></w:r></w:p></w:tc>').join('') + '</w:tr>').join('') + '</w:tbl>';
    }
    const style = kind === 'h1' ? 'Heading1' : kind === 'h2' ? 'Heading2' : 'Normal';
    const content = kind === 'products' ? '{{lineItems}}' : escape(text);
    const formatting = kind === 'h1' ? '<w:b/><w:sz w:val="36"/>' : kind === 'h2' ? '<w:b/><w:sz w:val="28"/>' : '';
    return '<w:p><w:pPr><w:pStyle w:val="' + style + '"/>' + (language === 'ar' ? '<w:bidi/>' : '') +
      '</w:pPr><w:r><w:rPr>' + formatting + '</w:rPr><w:t xml:space="preserve">' + content + '</w:t></w:r></w:p>';
  });
  return wordPackage('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraphs.join('') + '<w:sectPr/></w:body></w:document>');
}

const fields = new Set(['quoteNumber', 'name', 'currency', 'subtotal', 'discountAmount', 'taxAmount', 'total',
  'expiresAt', 'validUntil', 'version', 'terms', 'paymentTerms', 'notes', 'lineItems']);

export function layoutError(body: string) {
  if (new TextEncoder().encode(body).length > 131072) return 'Reduce the layout to 128 KiB before saving.';
  if ((parseLayout(body)?.length ?? 0) > 100) return 'Use up to 100 sections.';
  if (!body.includes('{{quoteNumber}}')) return 'Add the quote number before saving.';
  const text = body.replace(/<\/?(?:h[1-4]|p|div|span|b|i|em|strong|small|table|thead|tbody|tr|th|td|ul|ol|li|hr|br)\s*\/?>/gi, '');
  if (text.includes('<') || body.includes('\0')) return 'Remove unsupported formatting, links or attributes from the layout.';
  let count = 0;
  const unsupported = new Set<string>();
  const rest = body.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_, key: string) => {
    count++;
    if (!fields.has(key)) unsupported.add(key);
    return '';
  });
  if (count > 64) return 'Use up to 64 quote fields.';
  if (unsupported.size) return 'Replace unsupported fields before saving. ' + Array.from(unsupported).join(', ');
  if (rest.includes('{{') || rest.includes('}}')) return 'Check the opening and closing braces around fields.';
  return '';
}
