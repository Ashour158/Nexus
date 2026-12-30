import { importWord } from './quote-layout';

export async function importLayout(file: File): Promise<string> {
  const word = /\.docx$/i.test(file.name);
  const pdf = /\.pdf$/i.test(file.name);
  if ((!word && !pdf && !/\.html?$/i.test(file.name)) || !file.size || file.size > (word || pdf ? 5_000_000 : 131072)) {
    throw new Error('Select a DOCX or PDF up to 5 MB or HTML up to 128 KiB.');
  }
  const buffer = await file.arrayBuffer();
  if (word) return importWord(buffer);
  if (!pdf) return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  const worker = new Worker(new URL('./pdf-layout.worker.ts', import.meta.url), { type: 'module' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('PDF took too long to read. Use a smaller document.')), 15_000);
      // PDF.js also posts its own worker readiness handshake.
      worker.onmessage = ({ data }) => {
        if (typeof data?.error === 'string') reject(new Error(data.error));
        else if (typeof data?.body === 'string') resolve(data.body);
      };
      worker.onerror = () => reject(new Error('PDF reader unavailable. Try again or import a Word document.'));
      worker.postMessage(buffer, [buffer]);
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}
