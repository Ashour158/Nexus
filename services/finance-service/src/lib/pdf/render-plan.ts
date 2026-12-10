import { textDirection, type TextDirection } from './document-locale.js';
import { containsUnrepresentableText, renderRevenueDocumentHtml } from './html-document.js';
import type { BrowserRenderer, BrowserFailureReason } from './browser-renderer.js';
import { BrowserRenderError } from './browser-renderer.js';
import type { RevenueDocumentModel } from './revenue-document.js';

/**
 * Which renderer prints a document, and what to say when the better one is not
 * available.
 *
 * The in-process writer is the default: no browser, deterministic bytes, works in
 * a container with nothing installed. It prints ASCII only. So two kinds of
 * document go to document-service's Chromium instead:
 *
 *   1. a document whose locale is right-to-left, where the layout itself has to
 *      mirror and the labels are not English;
 *   2. a document carrying text the in-process writer would print as `?` — an
 *      English invoice for a customer whose name is Arabic, for instance. That
 *      is a limit of the renderer, not a guess about the reader's language.
 *
 * If the browser is missing or fails, the document still comes back: printed
 * in-process, with `degraded` set so the caller can tell the reader rather than
 * handing them a blank page or an error.
 */

export type RendererName = 'browser' | 'in-process';

export type DegradedReason = BrowserFailureReason;

export type BrowserTrigger = 'rtl-locale' | 'unrepresentable-text';

export interface RenderDecision {
  renderer: RendererName;
  direction: TextDirection;
  trigger?: BrowserTrigger;
  degraded?: DegradedReason;
}

export interface RenderResult extends RenderDecision {
  pdf: Buffer;
  locale: string;
}

export interface RenderDependencies {
  /** Chromium-backed renderer; null when document-service is not configured. */
  browser?: BrowserRenderer | null;
  /** The in-process writer. */
  inProcess: (model: RevenueDocumentModel) => Buffer;
  /** Defaults to true. Set false to keep every non-RTL document in-process. */
  routeUnrepresentableToBrowser?: boolean;
}

export function decideRender(
  model: RevenueDocumentModel,
  locale: string,
  options: { browserConfigured: boolean; routeUnrepresentableToBrowser?: boolean }
): RenderDecision {
  const direction = textDirection(locale);
  const routeNonAscii = options.routeUnrepresentableToBrowser ?? true;

  const trigger: BrowserTrigger | undefined =
    direction === 'rtl'
      ? 'rtl-locale'
      : routeNonAscii && containsUnrepresentableText(model)
        ? 'unrepresentable-text'
        : undefined;

  if (!trigger) return { renderer: 'in-process', direction };
  if (!options.browserConfigured) {
    return {
      renderer: 'in-process',
      direction,
      trigger,
      degraded: 'browser-not-configured',
    };
  }
  return { renderer: 'browser', direction, trigger };
}

/** Non-PDF or empty output from the browser is treated as a failure, not a document. */
function usablePdf(bytes: Buffer | Uint8Array | undefined): boolean {
  if (!bytes || bytes.length < 5) return false;
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
}

export async function renderRevenueDocumentWithFallback(
  model: RevenueDocumentModel,
  locale: string,
  deps: RenderDependencies
): Promise<RenderResult> {
  const decision = decideRender(model, locale, {
    browserConfigured: !!deps.browser,
    routeUnrepresentableToBrowser: deps.routeUnrepresentableToBrowser,
  });

  if (decision.renderer === 'browser' && deps.browser) {
    try {
      const html = renderRevenueDocumentHtml(model, { locale });
      const pdf = await deps.browser.render(html);
      if (usablePdf(pdf)) {
        return { ...decision, pdf: Buffer.from(pdf), locale };
      }
      return fallback(decision, 'browser-bad-response', deps, model, locale);
    } catch (err) {
      const reason: DegradedReason =
        err instanceof BrowserRenderError ? err.reason : 'browser-failed';
      return fallback(decision, reason, deps, model, locale);
    }
  }

  return { ...decision, pdf: deps.inProcess(model), locale };
}

function fallback(
  decision: RenderDecision,
  degraded: DegradedReason,
  deps: RenderDependencies,
  model: RevenueDocumentModel,
  locale: string
): RenderResult {
  return {
    renderer: 'in-process',
    direction: decision.direction,
    trigger: decision.trigger,
    degraded,
    pdf: deps.inProcess(model),
    locale,
  };
}
