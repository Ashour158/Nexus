/**
 * Client for document-service's HTML to PDF endpoint.
 *
 * Chromium lives in exactly one image in the estate (document-service). Finance
 * asks it to print the documents that need a real text engine — right-to-left
 * scripts and characters the in-process writer cannot represent — and keeps
 * printing everything else itself.
 *
 * Every failure mode is a typed error, never an exception that reaches the
 * route: the caller falls back to the in-process renderer and marks the document
 * degraded. A document download must not 500 because a browser is cold.
 */

export type BrowserFailureReason =
  | 'browser-not-configured'
  | 'browser-unavailable'
  | 'browser-timeout'
  | 'browser-failed'
  | 'browser-bad-response';

export class BrowserRenderError extends Error {
  constructor(
    readonly reason: BrowserFailureReason,
    message: string
  ) {
    super(message);
    this.name = 'BrowserRenderError';
  }
}

export interface BrowserRenderer {
  render(html: string): Promise<Buffer>;
}

export interface DocumentServiceRendererOptions {
  baseUrl: string;
  serviceToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 8000;

/** A PDF stream always starts with `%PDF-`; anything else is a proxy error page. */
export function looksLikePdf(body: Uint8Array): boolean {
  if (body.length < 5) return false;
  return (
    body[0] === 0x25 && // %
    body[1] === 0x50 && // P
    body[2] === 0x44 && // D
    body[3] === 0x46 && // F
    body[4] === 0x2d // -
  );
}

export function createDocumentServiceRenderer(
  options: DocumentServiceRendererOptions
): BrowserRenderer {
  const base = options.baseUrl.replace(/\/$/, '');
  const endpoint = (base.endsWith('/api/v1') ? base : base + '/api/v1') +
    '/internal/documents/html-to-pdf';
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async render(html: string): Promise<Buffer> {
      let response: Response;
      try {
        response = await doFetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-service-token': options.serviceToken,
          },
          body: JSON.stringify({ html }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const name = (err as { name?: string })?.name;
        if (name === 'TimeoutError' || name === 'AbortError') {
          throw new BrowserRenderError('browser-timeout', 'document-service timed out');
        }
        throw new BrowserRenderError(
          'browser-unavailable',
          (err as Error)?.message ?? 'document-service unreachable'
        );
      }

      if (!response.ok) {
        throw new BrowserRenderError(
          'browser-failed',
          'document-service answered ' + response.status
        );
      }

      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!looksLikePdf(bytes)) {
        throw new BrowserRenderError('browser-bad-response', 'response was not a PDF');
      }
      return Buffer.from(bytes);
    },
  };
}

/**
 * Builds the renderer from the environment, or returns null when the deployment
 * has not wired document-service. Null is a supported state: documents still
 * render in-process and are marked degraded when that loses text.
 */
export function documentServiceRendererFromEnv(
  env: NodeJS.ProcessEnv = process.env
): BrowserRenderer | null {
  const baseUrl = env.DOCUMENT_SERVICE_URL?.trim();
  const serviceToken = env.INTERNAL_SERVICE_TOKEN?.trim();
  if (!baseUrl || !serviceToken) return null;
  return createDocumentServiceRenderer({ baseUrl, serviceToken });
}
