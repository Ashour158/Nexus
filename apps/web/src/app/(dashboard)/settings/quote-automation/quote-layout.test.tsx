import { Blob as NodeBlob } from 'node:buffer';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { buildPreviewDocxBuffer } from '@/lib/server/quote-document-preview';
import { LayoutDesigner } from './layout-designer';
import { exportWord, importWord, layoutError, parseLayout, serialize } from './quote-layout';

afterEach(() => { vi.unstubAllGlobals(); });

it('imports the body of a Word file as editable, escaped fields', async () => {
  vi.stubGlobal('Blob', NodeBlob);
  const file = buildPreviewDocxBuffer({ quoteNumber: '{{quoteNumber}}', name: '<script>X</script>' });
  const body = await importWord(Uint8Array.from(file).buffer);
  expect(body).toContain('{{quoteNumber}}');
  expect(body).toContain('&lt;script&gt;X&lt;/script&gt;');
  expect(serialize(parseLayout(body)!)).toBe(body);
});

it('rejects external relationships, entity declarations and excessive expanded sizes before parsing', async () => {
  vi.stubGlobal('Blob', NodeBlob);
  for (const pattern of ['TargetMode="External"', '<!DOCTYPE', 'oversized']) {
    const file = buildPreviewDocxBuffer({ name: 'Placeholder for a malformed document' });
    if (pattern === 'oversized') {
      file.writeUInt32LE(20_000_000, 22);
      file.writeUInt32LE(20_000_000, file.indexOf(Buffer.from([80,75,1,2])) + 24);
    } else {
      file.write(pattern, file.indexOf('Placeholder for a malformed document'));
    }
    await expect(importWord(Uint8Array.from(file).buffer)).rejects.toThrow();
  }
});
it('rejects invalid archives and never treats advanced HTML as visual blocks', async () => {
  await expect(importWord(new ArrayBuffer(12))).rejects.toThrow();
  expect(parseLayout('<p onclick="run()">X</p>')).toBeNull();
});

it('supports inserting fields, reordering sections and previewing a document', () => {
  function Test() {
    const [body, change] = useState('<h1>{{quoteNumber}}</h1>');
    return <LayoutDesigner body={body} language="en" change={change} />;
  }
  render(<Test />);
  fireEvent.click(screen.getByText('+ Add section'));
  fireEvent.change(screen.getByLabelText('Append field 2'), { target: { value: 'total' } });
  fireEvent.click(screen.getByLabelText('Move up 2'));
  expect((screen.getByLabelText('Section 1') as HTMLTextAreaElement).value).toBe('{{total}}');
  fireEvent.click(screen.getByText('Preview'));
  expect(screen.getByText('1,050')).toBeTruthy();
  expect(screen.getByText('Q-1024')).toBeTruthy();
});

it('round trips editable Word headings, escaped text and product markers', async () => {
  vi.stubGlobal('Blob', NodeBlob);
  const body = '<h1>{{quoteNumber}}</h1><h2>A &amp; B</h2>{{lineItems}}<p>{{terms}}</p>';
  expect(await importWord(exportWord(body, 'en'))).toEqual(body);
  expect(() => exportWord('<div>custom HTML</div>', 'en')).toThrow();
});

it('flags unsupported template fields and markup before saving', () => {
  const base = '<h1>{{quoteNumber}}</h1>';
  expect(layoutError(base + '{{lineItems}}<p>{{paymentTerms}}</p>')).toBe('');
  expect(layoutError(base + '{{clientEmail}}')).toContain('clientEmail');
  expect(layoutError(base + '{{name}')).toContain('braces');
  expect(layoutError(base + '<img>')).toContain('formatting');
  expect(layoutError(base + '{{name}}'.repeat(64))).toContain('64');
});

it('keeps editable grid cells, empty amounts and escaped labels across Word imports', async () => {
  vi.stubGlobal('Blob', NodeBlob);
  const body = '<table><tr><td>{{quoteNumber}}</td><td>A &amp; B</td></tr><tr><td></td><td>{{total}}</td></tr></table>';
  expect(layoutError(body)).toBe('');
  expect(await importWord(exportWord(body, 'en'))).toBe(body);
  expect(parseLayout('<table><tr><td>A</td></tr><tr><td>B</td><td>C</td></tr></table>')).toBeNull();
});

it('edits, previews and removes financial table rows', () => {
  function Test() {
    const [body, change] = useState('<h1>{{quoteNumber}}</h1>');
    return <LayoutDesigner body={body} language="en" change={change} />;
  }
  render(<Test />);
  fireEvent.click(screen.getByText('+ Table'));
  fireEvent.change(screen.getByLabelText('Row 1 column 1'), { target: { value: 'Base price' } });
  fireEvent.click(screen.getByText('Add column'));
  fireEvent.click(screen.getByText('Add row'));
  expect(screen.getByLabelText('Row 4 column 3')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Remove row 2'));
  fireEvent.click(screen.getByText('Preview'));
  expect(screen.getByText('Base price')).toBeTruthy();
  expect(screen.getByText('USD 1,050')).toBeTruthy();
  expect(screen.queryByText('Tax')).toBeNull();
});

it('ignores PDF reader readiness messages and terminates after receiving the layout', async () => {
  const { importLayout } = await import('./import-layout');
  const terminate = vi.fn();
  vi.stubGlobal('Worker', class {
    terminate = terminate;
    onmessage!: (event: { data: unknown }) => void;
    postMessage() {
      this.onmessage({ data: { action: 'ready' } });
      this.onmessage({ data: { body: '<p>{{quoteNumber}}</p>' } });
    }
  });
  expect(await importLayout(new (await import('node:buffer')).File(['pdf'], 'test.pdf') as unknown as File))
    .toBe('<p>{{quoteNumber}}</p>');
  expect(terminate).toHaveBeenCalledOnce();
});

it('leaves room for the automatic quote reference and refuses invalid Word fields', async () => {
  const { importedLayout } = await import('./quote-layout');
  expect(() => importedLayout(Array(100).fill({ kind: 'p', text: 'Body' }))).toThrow(/100 sections/);
  expect(() => exportWord('<p>{{quoteNumber}} {{unknown}}</p>', 'en')).toThrow(/unknown/);
});
