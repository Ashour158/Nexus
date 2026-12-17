import * as TaskManager from 'expo-task-manager';
import * as Tasks from 'expo-background-task';
import * as SecureStore from 'expo-secure-store';
import { apiOrigin, sessions, type Session } from './api';
import { syncQueue } from './sync';

const TASK = 'nexus-field-sync-v1';
const KEY = 'nexus.field.session.v1';
export const auth = sessions({
  async read() {
    const raw = await SecureStore.getItemAsync(KEY);
    return raw ? JSON.parse(raw) as Session : null;
  },
  async write(value) {
    if (!value) return SecureStore.deleteItemAsync(KEY);
    await SecureStore.setItemAsync(KEY, JSON.stringify(value), {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
  },
}, () => apiOrigin(process.env.EXPO_PUBLIC_API_URL ?? '', __DEV__));

export async function syncActive(expected: Session) {
  const active = await auth.access();
  const { userId, workspace: { tenantId }, baseUrl, accessToken } = active;
  if (userId !== expected.userId || tenantId !== expected.workspace.tenantId || baseUrl !== expected.baseUrl) {
    throw Error('Workspace changed. Open the queue again.');
  }
  return syncQueue({ userId, tenantId }, { baseUrl, token: accessToken });
}

TaskManager.defineTask(TASK, async () => {
  try {
    const saved = await auth.restore();
    if (!saved) return Tasks.BackgroundTaskResult.Success;
    const result = await syncActive(saved);
    return result.failed ? Tasks.BackgroundTaskResult.Failed : Tasks.BackgroundTaskResult.Success;
  } catch { return Tasks.BackgroundTaskResult.Failed; }
});

export async function schedule(enabled: boolean) {
  if (!(await TaskManager.isAvailableAsync())) return false;
  const registered = await TaskManager.isTaskRegisteredAsync(TASK);
  if (!enabled) {
    if (registered) await Tasks.unregisterTaskAsync(TASK);
    return false;
  }
  if ((await Tasks.getStatusAsync()) !== Tasks.BackgroundTaskStatus.Available) return false;
  if (!registered) await Tasks.registerTaskAsync(TASK, { minimumInterval: 15 });
  return true;
}
