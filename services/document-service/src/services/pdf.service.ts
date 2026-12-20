import puppeteer from 'puppeteer';

import { NexusError } from '@nexus/service-utils';

let running = 0;
export async function htmlToPdf(html: string): Promise<Buffer> {
  if (Buffer.byteLength(html, 'utf8') > 2 * 1024 * 1024) {
    throw new NexusError('DOCUMENT_TOO_LARGE', 'PDF input exceeds the size limit.', 413);
  }
  if (running >= 2) throw new NexusError('RENDERER_BUSY', 'PDF capacity reached. Retry later.', 503);
  running++;
  try {
    return await render(html);
  } finally {
    running--;
  }
}

async function render(html: string): Promise<Buffer> {
  const browser = await puppeteer.launch({
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
    headless: true,
    timeout: 10_000,
    protocolTimeout: 15_000,
  });
  try {
    const page = await browser.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request', request => {
      const localImage = request.resourceType() === 'image' && /^data:image\/(?:png|gif|jpeg|webp);base64,/i.test(request.url());
      void (localImage ? request.continue() : request.abort()).catch(() => undefined);
    });
    const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:">';
    await page.setContent(csp + html, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    const pdf = await page.pdf({
      format: 'A4',
      timeout: 15_000,
      printBackground: true,
      margin: { top: '20mm', right: '15mm', bottom: '20mm', left: '15mm' },
    });
    return Buffer.from(pdf);
  } finally {
    await browser.close();
  }
}
