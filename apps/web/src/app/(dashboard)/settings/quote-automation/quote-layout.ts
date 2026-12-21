import { checkArchive } from '@/components/import/office-archive';

export type Section = { kind: 'h1' | 'h2' | 'p' | 'products'; text: string };
const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function serialize(sections: Section[]): string {
  return sections.map(({ kind, text }) => kind === 'products' ? '{{lineItems}}' :
    '<' + kind + '>' + escape(text) + '</' + kind + '>').join('');
}

// Only enable visual editing when switching modes is lossless.
export function parseLayout(body: string): Section[] | null {
  const sections: Section[] = [];
  for (const match of body.matchAll(/<(h1|h2|p)>([^<]*)<\/\1>|\{\{lineItems\}\}/g)) {
    sections.push(match[1] ? { kind: match[1] as Section['kind'],
      text: match[2]!.replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&') }
      : { kind: 'products', text: '' });
  }
  return serialize(sections) === body ? sections : null;
}

export async function importWord(buffer: ArrayBuffer) {
  const xml = await checkArchive(buffer, 'docx');
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const body = doc.getElementsByTagNameNS(word, 'body')[0];
  if (doc.querySelector('parsererror') || !body || doc.documentElement.localName !== 'document') {
    throw new Error('Invalid Word document.');
  }
  const sections: Section[] = [];
  for (const paragraph of Array.from(body.getElementsByTagNameNS(word, 'p'))) {
    if (paragraph.getElementsByTagNameNS(word, 'p').length) throw new Error('Remove nested text boxes.');
    const text = Array.from(paragraph.getElementsByTagNameNS(word, 't'), node => node.textContent).join('').trim();
    if (!text) continue;
    if (sections.length >= 100) throw new Error('Use up to 100 paragraphs.');
    const style = paragraph.getElementsByTagNameNS(word, 'pStyle')[0]?.getAttributeNS(word, 'val');
    if (text === '{{lineItems}}') sections.push({ kind: 'products', text: '' });
    else sections.push({ kind: style === 'Heading1' || style === 'Title' ? 'h1' : style === 'Heading2' ? 'h2' : 'p', text });
  }
  if (!sections.length) throw new Error('Add text to the main body of your document.');
  if (!sections.some(s => s.text.includes('{{quoteNumber}}'))) sections.unshift({ kind: 'h1', text: 'Quote {{quoteNumber}}' });
  const layout = serialize(sections);
  if (new TextEncoder().encode(layout).length > 131072) throw new Error('Shorten the document to 128 KiB of text.');
  return layout;
}
