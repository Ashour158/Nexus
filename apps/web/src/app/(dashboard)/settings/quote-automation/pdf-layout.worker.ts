import { readPdf } from './pdf-layout';

self.onmessage = async (event: MessageEvent<ArrayBuffer>) => {
  try {
    self.postMessage({ body: await readPdf(event.data) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Cannot read this PDF.' });
  }
};
