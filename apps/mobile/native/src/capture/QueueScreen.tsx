import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, FlatList, Image, StyleSheet, Text, View } from 'react-native';
import { listQueue, resolveConflict, retry, type Scope, type QueueItem } from '../sync';
import { Action, color, s } from './controls';
import { kindLabel, pendingItems, queueSummary, recordLabel } from './model';

export interface QueueProps {
  scope: Scope;
  onSync: () => Promise<void>;
  onCapture?: () => void;
}

const statusLabel = {
  sending: 'Sending', queued: 'Waiting', failed: 'Failed', conflict: 'Needs review',
  synced: 'Sent', discarded: 'Discarded',
};

export function QueueScreen(props: QueueProps) {
  return <Queue key={JSON.stringify([props.scope.tenantId, props.scope.userId])} {...props} />;
}

function Queue({ scope, onSync, onCapture }: QueueProps) {
  const { tenantId, userId } = scope;
  const [rows, setRows] = useState<QueueItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const serial = useRef(0);
  const running = useRef(false);
  const active = useRef(false);
  const summary = queueSummary(rows);

  const refresh = useCallback(async () => {
    const request = ++serial.current;
    try {
      const next = await listQueue({ tenantId, userId });
      if (!active.current || request !== serial.current) return;
      setRows(pendingItems(next));
      setReadError('');
    } catch {
      if (request === serial.current) setReadError('Could not load local entries. Pull down to retry.');
    } finally {
      if (request === serial.current) setLoading(false);
    }
  }, [tenantId, userId]);

  useEffect(() => {
    active.current = true;
    const initial = setTimeout(() => void refresh(), 0);
    const interval = setInterval(() => { if (!running.current) void refresh(); }, 5000);
    return () => { active.current = false; clearTimeout(initial); clearInterval(interval); };
  }, [refresh]);

  async function run(action: () => Promise<void>) {
    if (!active.current || running.current) return;
    running.current = true;
    setBusy(true);
    setActionError('');
    try {
      await action();
    } catch {
      setActionError('Could not complete this action. Check the entry and try again.');
    } finally {
      if (active.current) await refresh();
      running.current = false;
      setBusy(false);
    }
  }

  function decide(item: QueueItem, keep: boolean) {
    Alert.alert(
      keep ? item.kind === 'deal-edit' ? 'Apply your changes?' : item.match ? 'Link to this record?' : 'Send as a new entry?' : 'Discard this local entry?',
      keep ? item.kind === 'deal-edit' ? 'Your edited fields will replace the values on the reviewed deal.' : item.match ? 'Add this visit to ' + item.match.label + ' (' + item.match.id + '). No new lead will be created.' : 'Check the CRM first. If a previous send succeeded, sending again can create a duplicate. Existing CRM records will stay unchanged.'
        : 'This removes the pending copy and its attachment from this device. It does not delete anything already synced.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: keep ? item.kind === 'deal-edit' ? 'Apply changes' : item.match ? 'Link visit' : 'Queue new entry' : 'Discard',
          style: keep ? 'default' : 'destructive',
          onPress: () => void run(async () => {
            await resolveConflict(scope, item.id, keep ? 'keep-local' : 'use-server', item.match?.id);
            if (keep && active.current) await onSync();
          }),
        },
      ]
    );
  }

  return (
    <FlatList
      style={s.page} contentContainerStyle={styles.body} data={rows} keyExtractor={item => item.id}
      refreshing={!loading && busy} onRefresh={() => void run(onSync)}
      ListHeaderComponent={
        <View style={styles.header}>
          <View style={s.pair}>
            <Text accessibilityRole="header" style={[s.title, s.grow]}>Pending sync</Text>
            <Action label={busy ? 'Syncing…' : 'Sync now'} tone="secondary" unavailable={busy || loading}
              onPress={() => void run(onSync)} />
          </View>
          {loading ? <ActivityIndicator color={color.teal} /> : !readError && (
            <Text style={s.caption}>{summary.waiting} waiting · {summary.conflicts} conflicts · {summary.failed} failed</Text>
          )}
          {onCapture && <Action label="New field entry" onPress={onCapture} />}
          {!!(readError || actionError) && <Text accessibilityRole="alert" style={s.error}>{readError || actionError}</Text>}
        </View>
      }
      ListEmptyComponent={!loading && !readError ? (
        <View style={styles.empty}>
          <Text style={s.label}>Nothing waiting to sync</Text>
          <Text style={s.caption}>Deal edits, visits, notes, photos and voice recordings saved offline appear here.</Text>
        </View>
      ) : undefined}
      renderItem={({ item }) => {
        const conflict = item.status === 'conflict';
        const failed = item.status === 'failed';
        const target = item.prospect ? 'Prospect · ' + item.prospect.email : recordLabel[item.entity] + ' · ' + (item.recordName || item.entityId);
        return (
          <View style={styles.row}>
            <View style={s.pair}>
              <Text style={[s.label, s.grow]}>{item.kind === 'deal-edit' ? 'Deal edit' : kindLabel[item.kind]} · {new Date(item.createdAt).toLocaleDateString()}</Text>
              <Text style={[s.feedback, conflict && styles.review, failed && s.error]}>{statusLabel[item.status]}</Text>
            </View>
            <Text selectable style={s.caption}>{target}</Text>
            {!!item.text && <Text selectable style={s.detail}>{item.text}</Text>}
            {item.kind === 'photo' && item.uri && <Image source={{ uri: item.uri }} style={styles.thumbnail} accessibilityLabel="Pending photo" />}
            {!!item.fileSize && <Text style={s.caption}>{Math.ceil(item.fileSize / 1000)} KB saved on this device</Text>}
            <Text style={s.caption}>
              {new Date(item.createdAt).toLocaleTimeString()} · {item.attempts} {item.attempts === 1 ? 'attempt' : 'attempts'}
            </Text>
            {!!item.lastError && <Text style={conflict ? styles.review : s.error}>{item.lastError}</Text>}
            {item.match && <Text style={s.caption}>{recordLabel[item.match.entity]} · {item.match.label} · {item.match.id}</Text>}
            {conflict && !item.match && <Text style={s.caption}>{item.kind === 'deal-edit' ? 'Review the deal, then apply your fields or discard this edit.' : 'Review the CRM record first. Keep your entry as a separate record or discard the local copy.'}</Text>}
            {item.status !== 'sending' && (
              <View style={s.pair}>
                {conflict && <Action label={item.match ? "Link visit" : "Keep local"} onPress={() => decide(item, true)} unavailable={busy} />}
                {failed && <Action label="Retry" unavailable={busy} onPress={() => void run(async () => {
                  await retry(scope, item.id);
                  if (active.current) await onSync();
                })} />}
                <Action label={conflict && !item.match ? 'Use server' : 'Discard'} tone="remove" unavailable={busy}
                  onPress={() => decide(item, false)} />
              </View>
            )}
          </View>
        );
      }}
    />
  );
}

const styles = StyleSheet.create({
  body: { paddingBottom: 32 },
  header: { padding: 18, gap: 8 },
  empty: { margin: 18, gap: 12, alignItems: 'flex-start' },
  row: { backgroundColor: color.paper, borderTopWidth: 1, borderColor: color.rule, padding: 18, gap: 8 },
  thumbnail: { width: 132, height: 94, borderRadius: 8, backgroundColor: color.canvas },
  review: { color: color.rust, backgroundColor: color.warning, padding: 6, borderRadius: 5, fontSize: 14, lineHeight: 20 },
});
