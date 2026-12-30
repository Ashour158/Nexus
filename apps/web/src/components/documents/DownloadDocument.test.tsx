import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DownloadDocument } from './DownloadDocument';

const session = vi.hoisted(() => ({ accessToken: null as string | null }));
const storage = vi.hoisted(() => ({ storage: '/bff/storage' }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (source: typeof session) => unknown) => select(session),
}));
vi.mock('@/lib/api-client', () => ({ BASE_URLS: storage }));

const request = vi.fn<typeof fetch>();
const open = vi.fn((_blob: Blob) => 'blob:pilot-document');
const revoke = vi.fn();
const clicks: { url: string; filename: string }[] = [];
const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

beforeEach(() => {
  session.accessToken = null;
  storage.storage = '/bff/storage';
  clicks.length = 0;
  request.mockReset();
  open.mockClear();
  revoke.mockClear();
  vi.stubGlobal('fetch', request);
  Object.defineProperty(URL, 'createObjectURL', { value: open, configurable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: revoke, configurable: true });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicks.push({ url: this.href, filename: this.download });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalCreate) Object.defineProperty(URL, 'createObjectURL', originalCreate);
  else Reflect.deleteProperty(URL, 'createObjectURL');
  if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', originalRevoke);
  else Reflect.deleteProperty(URL, 'revokeObjectURL');
});

function start() {
  render(<DownloadDocument id="file/1" filename="folder/proposal.pdf" label="Download" />);
  const button = screen.getByRole('button', { name: 'Download' });
  fireEvent.click(button);
  return button;
}

function file() {
  return new Response('pilot bytes', { headers: { 'Content-Type': 'application/octet-stream; charset=binary' } });
}

it('downloads through the cookie session after a hard reload and supports middleware refresh redirects', async () => {
  request.mockResolvedValueOnce(file());
  const button = start();
  await waitFor(() => expect(clicks).toHaveLength(1));
  expect(button).toBeEnabled();
  expect(request).toHaveBeenCalledWith('/bff/storage/files/file%2F1/content', {
    cache: 'no-store', credentials: 'same-origin', mode: 'same-origin', redirect: 'follow',
  });
  const blob = open.mock.calls[0][0];
  // The root jsdom suite exposes FileReader on its Blob implementation.
  const contents = typeof blob.text === 'function' ? await blob.text() : await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
  expect(contents).toBe('pilot bytes');
  expect(clicks[0]).toEqual({ url: 'blob:pilot-document', filename: 'folder_proposal.pdf' });
});

it('keeps an in-memory token out of same-origin absolute URL requests', async () => {
  storage.storage = window.location.origin + '/bff/storage';
  session.accessToken = 'local-session';
  request.mockResolvedValueOnce(file());
  start();
  await waitFor(() => expect(clicks).toHaveLength(1));
  expect(request.mock.calls[0][1]?.headers).toBeUndefined();
});

it('allows a direct storage service only with a token, without cookies or redirects', async () => {
  storage.storage = 'https://storage.example.test/api/v1';
  session.accessToken = 'direct-session';
  request.mockResolvedValueOnce(file());
  start();
  await waitFor(() => expect(clicks).toHaveLength(1));
  expect(request).toHaveBeenCalledWith('https://storage.example.test/api/v1/files/file%2F1/content', {
    cache: 'no-store', credentials: 'omit', redirect: 'error', headers: { Authorization: 'Bearer direct-session' },
  });
});

it('blocks direct storage without credentials', async () => {
  storage.storage = 'https://storage.example.test/api/v1';
  start();
  expect(await screen.findByRole('alert')).toHaveTextContent('Sign in again');
  expect(request).not.toHaveBeenCalled();
});

it.each([
  [401, 'application/json', 'Sign in again'],
  [403, 'application/json', 'no longer have access'],
  [404, 'application/octet-stream', 'File unavailable'],
  [200, 'text/html', 'File unavailable'],
  [200, 'application/octet-stream-invalid', 'File unavailable'],
] as const)('refuses a %s %s response without creating a file', async (status, mime, message) => {
  request.mockResolvedValueOnce(new Response('blocked', { status, headers: { 'Content-Type': mime } }));
  const button = start();
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(button).toBeEnabled();
  expect(open).not.toHaveBeenCalled();
  expect(clicks).toHaveLength(0);
});

it('permits retry after a network error', async () => {
  request.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(file());
  const button = start();
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not download');
  fireEvent.click(button);
  await waitFor(() => expect(clicks).toHaveLength(1));
  expect(screen.queryByRole('alert')).toBeNull();
});
