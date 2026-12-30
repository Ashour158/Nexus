// @vitest-environment node
import { expect, it } from 'vitest';
import { readPdf } from './pdf-layout';
import { layoutError, parseLayout, serialize } from './quote-layout';

function pdf(content: string) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let data = '%PDF-1.4\n';
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  objects.forEach((obj, i) => {
    xref += String(data.length).padStart(10, '0') + ' 00000 n \n';
    data += (i+1) + ' 0 obj\n' + obj + '\nendobj\n';
  });
  return Uint8Array.from(Buffer.from(data + xref + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + data.length + '\n%%EOF')).buffer;
}

it('converts a PDF into editable headings, escaped paragraphs and quote products', async () => {
  const doc = pdf('BT /F1 20 Tf 50 750 Td (Quote {{quoteNumber}}) Tj /F1 12 Tf 0 -30 Td (A & <B>) Tj 0 -20 Td ({{lineItems}}) Tj ET');
  const body = await readPdf(doc);
  expect(body).toBe('<h1>Quote {{quoteNumber}}</h1><p>A &amp; &lt;B&gt;</p>{{lineItems}}');
  expect(layoutError(body)).toBe('');
  expect(serialize(parseLayout(body)!)).toBe(body);
});

it('requires text on every page and rejects bad uploads', async () => {
  await expect(readPdf(pdf(''))).rejects.toThrow(/OCR/);
  await expect(readPdf(new ArrayBuffer(1))).rejects.toThrow(/PDF/);
  await expect(readPdf(new ArrayBuffer(5_000_001))).rejects.toThrow(/PDF/);
});
