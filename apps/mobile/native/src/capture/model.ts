import type { Capture, QueueItem } from '../sync';

export interface CaptureTarget {
  entity: Capture['entity'];
  entityId: string;
  label: string;
  baseUpdatedAt?: string;
}

export const kindLabel = { visit: 'Visit', note: 'Note', photo: 'Photo', voice: 'Voice' } as const;
export const recordLabel = { account: 'Account', deal: 'Deal', contact: 'Contact', lead: 'Prospect' } as const;

export function elapsed(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}

export function captureText(kind: Capture['kind'], note: string, place: string) {
  const location = kind === 'visit' && place.trim() ? 'Visit at ' + place.trim() : '';
  return [location, note.trim()].filter(Boolean).join('\n');
}

export function pendingItems(rows: QueueItem[]) {
  return rows.filter(item => item.status !== 'synced' && item.status !== 'discarded');
}

export function queueSummary(rows: QueueItem[]) {
  return {
    conflicts: rows.filter(row => row.status === 'conflict').length,
    failed: rows.filter(row => row.status === 'failed').length,
    waiting: rows.filter(row => row.status === 'sending' || row.status === 'queued').length,
  };
}

export async function gpsCheckIn(location: {
  requestForegroundPermissionsAsync(): Promise<{ granted: boolean }>;
  getCurrentPositionAsync(): Promise<{ coords: { latitude: number; longitude: number } }>;
}) {
  try {
    if (!(await location.requestForegroundPermissionsAsync()).granted) return '';
    const { coords } = await location.getCurrentPositionAsync();
    return 'GPS ' + coords.latitude.toFixed(5) + ', ' + coords.longitude.toFixed(5);
  } catch {
    return '';
  }
}
