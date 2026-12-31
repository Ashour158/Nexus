import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { expect, it, vi } from 'vitest';
import puppeteer from 'puppeteer-core';
import { generatePDF } from './pdf-generator.js';

vi.mock('puppeteer-core', () => ({ default: { launch: vi.fn() } }));

it('gives the browser a private writable profile and removes it on startup failure', async () => {
  const launch = vi.mocked(puppeteer.launch);
  const homes: string[] = [];
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    launch.mockImplementation(async options => {
      const home = options?.env?.XDG_CONFIG_HOME;
      if (home && isAbsolute(home) && existsSync(home) && options?.env?.XDG_CACHE_HOME === home) homes.push(home);
      throw new Error('Chromium launch failure');
    });
    for (let attempt = 0; attempt < 2; ++attempt) {
      await expect(generatePDF('<p>Quote</p>')).rejects.toMatchObject({ code: 'PDF_RENDER_FAILED' });
    }
    expect(new Set(homes).size).toBe(2);
    expect(homes.some(home => existsSync(home))).toBe(false);
  } finally {
    launch.mockReset();
    log.mockRestore();
  }
});
