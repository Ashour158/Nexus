import { getDocument } from 'unpdf/pdfjs';
import { importedLayout, type Section } from './quote-layout';

// Read text only, one page at a time. No viewer, original file, annotations,
// attachments or interactive PDF actions enter the quote template.
export async function readPdf(buffer: ArrayBuffer) {
  if (buffer.byteLength > 5_000_000 || new TextDecoder().decode(buffer.slice(0, 5)) !== '%PDF-') {
    throw new Error('Select a PDF up to 5 MB.');
  }
  const task = getDocument({
    data: new Uint8Array(buffer), stopAtErrors: true, useWasm: false,
    useSystemFonts: true, disableFontFace: true, verbosity: 0,
  });
  try {
    const pdf = await task.promise.catch(() => {
      throw new Error('Use a valid PDF without a password.');
    });
    if (pdf.numPages > 20) throw new Error('Use a PDF of up to 20 pages.');
    const sections: Section[] = [];
    let size = 0;
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const { items } = await page.getTextContent();
      const before = sections.length;
      let line = '';
      let height = 0;
      const flush = () => {
        const text = line.trim();
        if (text) {
          if (sections.length >= 100) throw new Error('Reduce the PDF to 100 lines or fewer.');
          if (/^\{\{\s*lineItems\s*\}\}$/.test(text)) sections.push({ kind: 'products', text: '' });
          else sections.push({ kind: height >= 18 ? 'h1' : height >= 14 ? 'h2' : 'p', text });
        }
        line = '';
        height = 0;
      };
      for (const item of items) {
        if (!('str' in item)) continue;
        size += item.str.length;
        if (size > 131072) throw new Error('Reduce the PDF to 128 KiB of text.');
        line += item.str;
        height = Math.max(height, item.height);
        if (item.hasEOL) flush();
      }
      flush();
      if (before === sections.length) throw new Error('Page ' + n + ' has no readable text. Remove blank pages or run OCR first.');
      page.cleanup();
    }
    return importedLayout(sections);
  } finally {
    await task.destroy();
  }
}
