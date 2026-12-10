/**
 * Minimal PDF writer — no browser, no native dependency, no Chromium in the
 * image.
 *
 * Why this exists: quote and invoice PDFs were rendered by launching headless
 * Chromium through puppeteer and printing an HTML template. That works on a
 * developer machine and is fragile everywhere else — the container needs a
 * matching Chromium build, a failed launch is a 500 on a customer-facing
 * document, and none of it can be asserted in CI, so no test ever checked that
 * an invoice PDF was valid at all.
 *
 * This writer emits a valid PDF 1.4 file directly: one page tree, one content
 * stream per page, the two standard Courier faces (fixed pitch, so layout maths
 * is exact without font metrics), an xref table and a trailer. Output is
 * deterministic byte-for-byte for the same input, which makes it testable.
 *
 * It is deliberately small: text, rules, filled rectangles, page breaks. The
 * branded HTML/puppeteer path stays available for marketing-grade layouts; this
 * is the path that must never fail.
 */

export type PdfFontName = 'regular' | 'bold';

export interface PdfTextOptions {
  font?: PdfFontName;
  size?: number;
  /** Character spacing in points; used for letter-spaced headings. */
  charSpacing?: number;
  /** Fill colour. Always emitted, so a filled band above cannot tint the text. */
  color?: PdfRgb;
}

export interface PdfRgb {
  r: number;
  g: number;
  b: number;
}

export interface PdfMeta {
  title?: string;
  author?: string;
  subject?: string;
  creator?: string;
}

/** Standard US Letter and ISO A4 in points (1pt = 1/72in). */
export const PAGE_SIZES = {
  A4: { width: 595.28, height: 841.89 },
  LETTER: { width: 612, height: 792 },
} as const;

export type PageSizeName = keyof typeof PAGE_SIZES;

/**
 * Courier is monospaced at 600/1000 em for every glyph, so a character is
 * exactly `0.6 × fontSize` wide. That is the whole reason layout here can be
 * exact without embedding metrics tables.
 */
export const COURIER_CHAR_WIDTH_RATIO = 0.6;

/** Near-black ink used for all body text unless a caller asks for another colour. */
export const DEFAULT_TEXT_COLOR: PdfRgb = { r: 0.12, g: 0.15, b: 0.19 };

export function textWidth(text: string, size: number): number {
  return text.length * size * COURIER_CHAR_WIDTH_RATIO;
}

export function fitText(text: string, maxWidth: number, size: number): string {
  const maxChars = Math.max(1, Math.floor(maxWidth / (size * COURIER_CHAR_WIDTH_RATIO)));
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, 1);
  return text.slice(0, maxChars - 1) + '\u2026';
}

export function wrapText(text: string, maxWidth: number, size: number): string[] {
  const maxChars = Math.max(1, Math.floor(maxWidth / (size * COURIER_CHAR_WIDTH_RATIO)));
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? current + ' ' + word : word;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    if (word.length <= maxChars) {
      current = word;
    } else {
      // Hard-break a single long token (a URL, an SKU) rather than overflow it.
      let rest = word;
      while (rest.length > maxChars) {
        lines.push(rest.slice(0, maxChars));
        rest = rest.slice(maxChars);
      }
      current = rest;
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [''];
}

/**
 * PDF strings are parenthesised literals: `\`, `(` and `)` must be escaped and
 * anything outside the printable ASCII range is replaced rather than emitted as
 * a broken byte sequence. Keeping content ASCII also keeps the file readable to
 * a naive text extractor in tests.
 */
export function escapePdfText(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '\\') out += '\\\\';
    else if (char === '(') out += '\\(';
    else if (char === ')') out += '\\)';
    else if (char === '\r') continue;
    else if (char === '\n') out += ' ';
    else if (code >= 32 && code <= 126) out += char;
    else if (code === 0x2014 || code === 0x2013) out += '-';
    else if (code === 0x2018 || code === 0x2019) out += "'";
    else if (code === 0x201c || code === 0x201d) out += '"';
    else if (code === 0x2026) out += '...';
    else if (code <= 0xff) out += '?';
    else out += '?';
  }
  return out;
}

interface PageState {
  ops: string[];
}

export class PdfWriter {
  private readonly pages: PageState[] = [];
  private readonly width: number;
  private readonly height: number;
  private readonly meta: PdfMeta;

  constructor(opts: { pageSize?: PageSizeName; meta?: PdfMeta } = {}) {
    const size = PAGE_SIZES[opts.pageSize ?? 'A4'];
    this.width = size.width;
    this.height = size.height;
    this.meta = opts.meta ?? {};
  }

  get pageWidth(): number {
    return this.width;
  }

  get pageHeight(): number {
    return this.height;
  }

  get pageCount(): number {
    return this.pages.length;
  }

  addPage(): void {
    this.pages.push({ ops: [] });
    this.activePage = this.pages.length - 1;
  }

  /** Direct subsequent drawing at an existing page (footers, page numbers). */
  setPage(index: number): void {
    if (index < 0 || index >= this.pages.length) {
      throw new Error('Page ' + index + ' does not exist');
    }
    this.activePage = index;
  }

  private activePage = -1;

  private current(): PageState {
    if (this.pages.length === 0) this.addPage();
    if (this.activePage < 0 || this.activePage >= this.pages.length) {
      this.activePage = this.pages.length - 1;
    }
    return this.pages[this.activePage] as PageState;
  }

  /** PDF coordinates grow upward; callers think top-down, so `y` is from the top. */
  private flipY(y: number): number {
    return this.height - y;
  }

  text(x: number, y: number, value: string, opts: PdfTextOptions = {}): void {
    const size = opts.size ?? 10;
    const font = opts.font === 'bold' ? '/F2' : '/F1';
    const spacing = opts.charSpacing ? ' ' + opts.charSpacing + ' Tc' : '';
    // The fill colour is set on every text run: PDF fill colour is part of the
    // graphics state, so without this the text after a filled band inherits the
    // band's light colour and prints almost invisible.
    this.current().ops.push(
      colorOp(opts.color ?? DEFAULT_TEXT_COLOR, true) +
        ' BT ' +
        font +
        ' ' +
        size +
        ' Tf' +
        spacing +
        ' 1 0 0 1 ' +
        round(x) +
        ' ' +
        round(this.flipY(y)) +
        ' Tm (' +
        escapePdfText(value) +
        ') Tj ET'
    );
  }

  textRight(xRight: number, y: number, value: string, opts: PdfTextOptions = {}): void {
    const size = opts.size ?? 10;
    this.text(xRight - textWidth(value, size), y, value, opts);
  }

  textCenter(xCenter: number, y: number, value: string, opts: PdfTextOptions = {}): void {
    const size = opts.size ?? 10;
    this.text(xCenter - textWidth(value, size) / 2, y, value, opts);
  }

  line(x1: number, y1: number, x2: number, y2: number, opts: { width?: number; color?: PdfRgb } = {}): void {
    const color = opts.color ?? { r: 0.75, g: 0.78, b: 0.82 };
    this.current().ops.push(
      round(opts.width ?? 0.5) +
        ' w ' +
        colorOp(color, false) +
        ' ' +
        round(x1) +
        ' ' +
        round(this.flipY(y1)) +
        ' m ' +
        round(x2) +
        ' ' +
        round(this.flipY(y2)) +
        ' l S'
    );
  }

  rect(
    x: number,
    y: number,
    w: number,
    h: number,
    opts: { fill?: PdfRgb; stroke?: PdfRgb; lineWidth?: number } = {}
  ): void {
    const parts: string[] = [];
    if (opts.fill) parts.push(colorOp(opts.fill, true));
    if (opts.stroke) parts.push(colorOp(opts.stroke, false));
    parts.push(round(opts.lineWidth ?? 0.5) + ' w');
    parts.push(
      round(x) + ' ' + round(this.flipY(y + h)) + ' ' + round(w) + ' ' + round(h) + ' re'
    );
    if (opts.fill && opts.stroke) parts.push('B');
    else if (opts.fill) parts.push('f');
    else parts.push('S');
    this.current().ops.push(parts.join(' '));
  }

  /** Serialise to a complete PDF file. */
  build(): Buffer {
    if (this.pages.length === 0) this.addPage();

    const objects: string[] = [];
    const push = (body: string): number => {
      objects.push(body);
      return objects.length;
    };

    // Fonts are standard 14 base fonts: no embedding, no font file in the PDF.
    const fontRegular = push(
      '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>'
    );
    const fontBold = push(
      '<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>'
    );

    const pageObjectNumbers: number[] = [];
    const contentObjectNumbers: number[] = [];

    // Reserve the page and content object numbers first so the page tree can be
    // written in one pass and the /Kids array is correct.
    const pagesPlaceholder = push('');

    for (const page of this.pages) {
      const stream = page.ops.join('\n');
      const contentNumber = push(
        '<< /Length ' + Buffer.byteLength(stream, 'latin1') + ' >>\nstream\n' + stream + '\nendstream'
      );
      contentObjectNumbers.push(contentNumber);
      const pageNumber = push(''); // filled in below, needs the content ref
      pageObjectNumbers.push(pageNumber);
    }

    pageObjectNumbers.forEach((pageNumber, index) => {
      objects[pageNumber - 1] =
        '<< /Type /Page /Parent ' +
        pagesPlaceholder +
        ' 0 R /MediaBox [0 0 ' +
        round(this.width) +
        ' ' +
        round(this.height) +
        '] /Resources << /Font << /F1 ' +
        fontRegular +
        ' 0 R /F2 ' +
        fontBold +
        ' 0 R >> >> /Contents ' +
        contentObjectNumbers[index] +
        ' 0 R >>';
    });

    objects[pagesPlaceholder - 1] =
      '<< /Type /Pages /Count ' +
      pageObjectNumbers.length +
      ' /Kids [' +
      pageObjectNumbers.map((n) => n + ' 0 R').join(' ') +
      '] >>';

    const catalogNumber = push('<< /Type /Catalog /Pages ' + pagesPlaceholder + ' 0 R >>');
    const infoNumber = push(
      '<< /Title (' +
        escapePdfText(this.meta.title ?? '') +
        ') /Author (' +
        escapePdfText(this.meta.author ?? '') +
        ') /Subject (' +
        escapePdfText(this.meta.subject ?? '') +
        ') /Creator (' +
        escapePdfText(this.meta.creator ?? 'Nexus') +
        ') /Producer (Nexus PDF writer) >>'
    );

    let out = '%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n';
    const offsets: number[] = [];
    objects.forEach((body, index) => {
      offsets.push(Buffer.byteLength(out, 'latin1'));
      out += index + 1 + ' 0 obj\n' + body + '\nendobj\n';
    });

    const xrefOffset = Buffer.byteLength(out, 'latin1');
    out += 'xref\n0 ' + (objects.length + 1) + '\n';
    out += '0000000000 65535 f \n';
    for (const offset of offsets) {
      out += String(offset).padStart(10, '0') + ' 00000 n \n';
    }
    out +=
      'trailer\n<< /Size ' +
      (objects.length + 1) +
      ' /Root ' +
      catalogNumber +
      ' 0 R /Info ' +
      infoNumber +
      ' 0 R >>\nstartxref\n' +
      xrefOffset +
      '\n%%EOF\n';

    return Buffer.from(out, 'latin1');
  }
}

function round(value: number): string {
  return (Math.round(value * 1000) / 1000).toString();
}

function colorOp(color: PdfRgb, fill: boolean): string {
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  return (
    round(clamp(color.r)) +
    ' ' +
    round(clamp(color.g)) +
    ' ' +
    round(clamp(color.b)) +
    (fill ? ' rg' : ' RG')
  );
}
