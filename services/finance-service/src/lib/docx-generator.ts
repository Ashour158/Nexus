import { precision } from './settlement-engine.js';
type ZipEntry = {
  name: string;
  data: Buffer;
};

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let j = 0; j < 8; j += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[i] = c >>> 0;
}

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(date.getFullYear(), 1980);
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { dosDate, dosTime };
}

function createZip(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const { dosDate, dosTime } = dosDateTime();

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, end]);
}

function xml(value: unknown) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function money(value: unknown, currency: string) {
  const n = Number(value ?? 0);
  return `${currency} ${new Intl.NumberFormat('en-US', { minimumFractionDigits: precision(currency), maximumFractionDigits: precision(currency) }).format(n)}`;
}

function paragraph(text: unknown, style?: string) {
  const styleXml = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : '';
  return `<w:p>${styleXml}<w:r><w:t xml:space="preserve">${xml(text)}</w:t></w:r></w:p>`;
}

function tableCell(text: unknown) {
  return `<w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/></w:tcPr>${paragraph(text)}</w:tc>`;
}

function tableRow(cells: unknown[]) {
  return `<w:tr>${cells.map((cell) => tableCell(cell)).join('')}</w:tr>`;
}

// Convert validated, field-expanded layout text. Never copy imported XML,
// relationships or embedded objects into the exported package.
function layoutParagraphs(html: string): string {
  const parts: string[] = [];
  let style = '';
  let row: string[] | undefined;
  let cell = false;
  let text = '';
  function flush() {
    if (text.trim()) parts.push(paragraph(text.trim(), style));
    style = '';
    text = '';
  }
  for (const token of html.split(/(<[^>]*>)/)) {
    if (!token.startsWith('<')) {
      text += token.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"')
        .replaceAll('&#39;', "'").replaceAll('&amp;', '&');
      continue;
    }
    const tag = token.toLowerCase().replace(/[\s<>/]/g, '');
    if (['span','strong','small','b','i','em'].includes(tag)) continue;
    const closing = token.startsWith('</');
    if (tag === 'table') {
      flush();
      parts.push(closing ? '</w:tbl>' : '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/></w:tblPr>');
      continue;
    }
    if (tag === 'tr') {
      if (closing && row) parts.push(tableRow(row));
      row = closing ? undefined : [];
      continue;
    }
    if (row && (tag === 'td' || tag === 'th')) {
      if (closing) row.push(text);
      text = '';
      cell = !closing;
      continue;
    }
    if (cell) {
      if (closing || tag === 'br') text += ' ';
      continue;
    }
    flush();
    if (token.startsWith('</')) continue;
    if (tag === 'h1') style = 'Heading1';
    if (['h2', 'h3', 'h4'].includes(tag)) style = 'Heading2';
    if (tag === 'li') text = '• ';
  }
  flush();
  return parts.join('');
}
export function buildQuoteDocxBuffer(quote: Record<string, unknown>, layout?: string): Buffer {
  const currency = String(quote.currency ?? 'USD');
  const lineItems = Array.isArray(quote.lineItems) ? (quote.lineItems as Array<Record<string, unknown>>) : [];
  const rows = [
    tableRow(['Item', 'Description', 'Qty', 'Unit', 'Discount', 'Total']),
    ...lineItems.map((line) => {
      const qty = Number(line.quantity ?? 1);
      const unit = Number(line.unitPrice ?? 0);
      const total = Number(line.total ?? qty * unit);
      return tableRow([
        line.productName ?? line.name ?? line.productId ?? 'Line item',
        line.description ?? line.notes ?? '',
        qty,
        money(unit, currency),
        `${line.discountPercent ?? 0}%`,
        money(total, currency),
      ]);
    }),
  ].join('');

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${layout ? layoutParagraphs(layout) : `${paragraph('Nexus CRM Enterprise Quote Package', 'Title')}
    ${paragraph(`Quote: ${quote.quoteNumber ?? '-'}`)}
    ${paragraph(`Version: ${quote.version ?? '-'}`)}
    ${paragraph(`Expires: ${String(quote.expiresAt ?? quote.validUntil ?? '-').slice(0, 10)}`)}
    ${paragraph(quote.name ?? 'Quote', 'Heading1')}
    ${paragraph(`Account: ${quote.accountId ?? '-'} | Deal: ${quote.dealId ?? '-'}`)}
    <w:tbl>
      <w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/></w:tblBorders></w:tblPr>
      ${rows}
    </w:tbl>
    ${paragraph(`Subtotal: ${money(quote.subtotal, currency)}`)}
    ${paragraph(`Discount: ${money(quote.discountAmount ?? quote.discountTotal, currency)}`)}
    ${paragraph(`Tax: ${money(quote.taxAmount ?? quote.taxTotal, currency)}`)}
    ${paragraph(`Total: ${money(quote.total, currency)}`, 'Heading2')}
    ${paragraph('Terms', 'Heading2')}
    ${paragraph(quote.terms ?? '')}
    ${paragraph('Notes', 'Heading2')}
    ${paragraph(quote.notes ?? '')}
`}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr>
  </w:body>
</w:document>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:rFonts w:ascii="Aptos" w:hAnsi="Aptos"/><w:sz w:val="22"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:rPr><w:b/><w:color w:val="005BAF"/><w:sz w:val="36"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>
</w:styles>`;

  const now = new Date().toISOString();
  return createZip([
    {
      name: '[Content_Types].xml',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`),
    },
    {
      name: '_rels/.rels',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`),
    },
    { name: 'word/document.xml', data: Buffer.from(documentXml) },
    { name: 'word/styles.xml', data: Buffer.from(stylesXml) },
    {
      name: 'word/_rels/document.xml.rels',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`),
    },
    {
      name: 'docProps/core.xml',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${xml(quote.quoteNumber ?? 'Quote')}</dc:title>
  <dc:creator>Nexus CRM</dc:creator>
  <cp:lastModifiedBy>Nexus CRM</cp:lastModifiedBy>
  <dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>
</cp:coreProperties>`),
    },
    {
      name: 'docProps/app.xml',
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Nexus CRM</Application></Properties>`),
    },
  ]);
}
