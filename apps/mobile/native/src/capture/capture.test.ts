import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assertCapture, MAX_FILE_BYTES, type QueueItem } from '../sync/model';
import { captureText, gpsCheckIn, elapsed, pendingItems, queueSummary } from './model';
import { clearTemp, persistMedia, preparePhoto } from './media';

const state = vi.hoisted(() => ({
  files: new Map<string, number>(),
  truncated: false,
  resize: vi.fn(),
  outputs: [] as string[],
}));

vi.mock('../sync', () => import('../sync/model'));
vi.mock('expo-file-system', () => {
  class Directory {
    uri: string;
    constructor(root: { uri: string }, name: string) { this.uri = root.uri + '/' + name; }
    create() {}
  }
  class File {
    uri: string;
    constructor(root: Directory | string, name?: string) {
      this.uri = typeof root === 'string' ? root : root.uri + '/' + name;
    }
    get exists() { return state.files.has(this.uri); }
    get size() { return state.files.get(this.uri) ?? 0; }
    copy(target: File) { state.files.set(target.uri, this.size - Number(state.truncated)); }
    delete() { state.files.delete(this.uri); }
  }
  return { File, Directory, Paths: { document: { uri: 'file:///app' }, cache: { uri: 'file:///cache/' } } };
});
vi.mock('expo-image-manipulator', () => ({
  SaveFormat: { JPEG: 'jpeg' },
  ImageManipulator: {
    manipulate: () => ({
      resize: state.resize,
      renderAsync: async () => ({ saveAsync: async () => ({ uri: state.outputs.shift() }), release() {} }),
      release() {},
    }),
  },
}));

describe('field entry', () => {
  it('limits the site name to visits and keeps the original note lines', () => {
    expect(captureText('visit', ' Discuss terms\nConfirm Friday ', ' Cairo ')).toBe('Visit at Cairo\nDiscuss terms\nConfirm Friday');
    expect(captureText('note', ' Follow up ', ' Cairo ')).toBe('Follow up');
    expect(captureText('photo', '  ', ' Cairo ')).toBe('');
    expect(captureText('visit', '', '  ')).toBe('');
  });

  it('formats recorder time in minutes and seconds', () => {
    expect(elapsed(89_999)).toBe('01:29');
    expect(elapsed(90_000)).toBe('01:30');
  });

  it('separates conflicts from failures and excludes settled entries', () => {
    const rows = ['failed', 'conflict', 'synced', 'discarded', 'queued', 'sending'].map(status => ({ status } as QueueItem));
    const pending = pendingItems(rows);
    expect(pending.map(row => row.status)).toEqual(['failed', 'conflict', 'queued', 'sending']);
    expect(queueSummary(pending)).toEqual({ waiting: 2, failed: 1, conflicts: 1 });
  });
});

describe('offline media', () => {
  const uri = 'file:///cache/input';
  beforeEach(() => {
    state.files.clear();
    state.files.set(uri, 100);
    state.truncated = false;
    state.resize.mockClear();
    state.outputs = [];
  });

  it.each([
    ['voice', 'audio/mp4', 'm4a'],
    ['photo', 'image/jpeg', 'jpg'],
  ] as const)('saves a durable %s compatible with the sync queue', async (kind, mimeType, extension) => {
    const file = await persistMedia('uuid', { uri, fileSize: 100, mimeType });
    expect(file.uri).toBe('file:///app/field-captures/uuid.' + extension);
    assertCapture({ id: 'uuid', entity: 'contact', entityId: 'c-2', text: '', createdAt: 1, kind, ...file });
    await clearTemp(uri);
    await clearTemp(file.uri);
    expect([...state.files.keys()]).toEqual([file.uri]);
  });

  it('removes partial copies and retains the original for retry', async () => {
    state.truncated = true;
    await expect(persistMedia('job', { uri, fileSize: 100, mimeType: 'audio/mp4' })).rejects.toThrow(/completely/);
    expect([...state.files.keys()]).toEqual([uri]);
  });

  it('refuses oversized files without leaving a durable copy', async () => {
    state.files.set(uri, MAX_FILE_BYTES + 1);
    await expect(persistMedia('job', { uri, fileSize: MAX_FILE_BYTES + 1, mimeType: 'audio/mp4' })).rejects.toThrow(/too large/);
    expect([...state.files.keys()]).toEqual([uri]);
  });

  it('shrinks a portrait photo until it fits and removes all unused cache files', async () => {
    state.outputs = ['file:///cache/large', 'file:///cache/small'];
    state.files.set('file:///cache/large', MAX_FILE_BYTES + 1);
    state.files.set('file:///cache/small', MAX_FILE_BYTES);
    const media = await preparePhoto({ uri, width: 2000, height: 3000 });
    expect(state.resize).toHaveBeenLastCalledWith({ height: 1024, width: null });
    expect(media).toEqual({ uri: 'file:///cache/small', fileSize: MAX_FILE_BYTES, mimeType: 'image/jpeg' });
    expect([...state.files.keys()]).toEqual([media.uri]);
  });
});

it('allows a manual visit without location permission and only requests coordinates on consent', async () => {
  const device = {
    requestForegroundPermissionsAsync: vi.fn().mockResolvedValueOnce({ granted: false }).mockResolvedValue({ granted: true }),
    getCurrentPositionAsync: vi.fn().mockResolvedValueOnce({ coords: { latitude: 30.05, longitude: 31.1 } }).mockRejectedValue(new Error()),
  };
  expect(await gpsCheckIn(device)).toBe('');
  expect(device.getCurrentPositionAsync).not.toHaveBeenCalled();
  expect(captureText('visit', '', 'HQ')).toBe('Visit at HQ');
  expect(await gpsCheckIn(device)).toBe('GPS 30.05000, 31.10000');
  expect(await gpsCheckIn(device)).toBe('');
});
