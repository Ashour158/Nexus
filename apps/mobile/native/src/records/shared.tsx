import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, BackHandler, FlatList, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { ApiClient } from '../api';
import { fields, loadPage, record, recordPath, type Detail, type Page, type Row, type Section } from './model';

export const colors = {
  forest: '#173831', teal: '#086B59', muted: '#536C66', ink: '#172D29', lime: '#D4F584',
  white: '#FFFFFF', paper: '#F4F7F5', rule: '#DDE6E1', red: '#A33232',
};
export const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.paper },
  gutter: { paddingHorizontal: 18, paddingVertical: 12, gap: 12 },
  title: { color: colors.ink, fontSize: 25, fontWeight: '700', letterSpacing: -0.6 },
  main: { color: colors.ink, fontWeight: '600', fontSize: 16, lineHeight: 22 },
  muted: { color: colors.muted, fontSize: 14, lineHeight: 20 },
  value: { fontVariant: ['tabular-nums'], color: colors.teal, fontWeight: '600', fontSize: 15 },
  money: { fontVariant: ['tabular-nums'], fontSize: 24, fontWeight: '600', color: colors.teal },
  red: { color: colors.red },
  fill: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  spread: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' },
  cell: { paddingHorizontal: 18, paddingVertical: 15, backgroundColor: colors.white, gap: 5,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.rule },
  rule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.rule },
  pressed: { backgroundColor: '#E0F1E9' },
  control: { minHeight: 48, borderRadius: 10, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 15, paddingVertical: 8 },
  controlText: { fontSize: 15, fontWeight: '600', textAlign: 'center' },
  input: { backgroundColor: colors.white, color: colors.ink, fontSize: 16, borderRadius: 10, borderWidth: 1,
    borderColor: '#BBCBC4', paddingHorizontal: 14, paddingVertical: 11, minHeight: 48 },
  tag: { color: colors.forest, alignSelf: 'flex-start', paddingHorizontal: 9, paddingVertical: 4,
    borderRadius: 6, backgroundColor: colors.lime, fontSize: 13, fontWeight: '600' },
  center: { gap: 10, alignItems: 'center', padding: 24 },
  badge: { color: colors.teal, fontSize: 13, fontWeight: '600', letterSpacing: 0.25 },
});

export function Button({ title, onPress, tone = 'primary', disabled = false, flex = false }: {
  title: string; onPress: () => void; tone?: 'primary' | 'neutral' | 'danger' | 'link'; disabled?: boolean; flex?: boolean;
}) {
  const backgroundColor = { primary: colors.teal, neutral: colors.white, danger: '#FFEAE8', link: 'transparent' }[tone];
  const color = { primary: colors.white, neutral: colors.ink, danger: colors.red, link: colors.teal }[tone];
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [s.control, flex && s.fill, { backgroundColor, opacity: disabled ? 0.45 : pressed ? 0.72 : 1 }]}>
    <Text style={[s.controlText, { color }]}>{title}</Text>
  </Pressable>;
}

export function Summary({ details }: { details: Detail[] }) {
  return <View style={s.rule}>{details.map(([label, value]) =>
    <View key={label} style={s.cell}>
      <Text style={s.muted}>{label}</Text>
      <Text selectable style={s.main}>{value}</Text>
    </View>)}</View>;
}

function failure(err: unknown) {
  const info = fields(err);
  const status = info.status ?? info.statusCode;
  if (status === 403) return 'This workspace does not grant access to these records.';
  if (status === 404) return 'The selected record is no longer available.';
  if (status === 401) return 'Sign in again to load this workspace.';
  return 'Could not load records. Check your connection and try again.';
}

function Notice({ message, retry }: { message: string; retry?: () => void }) {
  return <View style={s.center}>
    <Text accessibilityLiveRegion="polite" style={s.muted}>{message}</Text>
    {retry && <Button title="Try again" tone="neutral" onPress={retry} />}
  </View>;
}

const start: Page = { rows: [], next: 1 };

export function Pages({ api, section, query = '', empty, render }: {
  api: ApiClient; section: Section; query?: string; empty: string; render: (item: Row) => ReactNode;
}) {
  const [page, setPage] = useState(start);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const invalidate = useCallback(() => { sequence.current++; }, []);

  const load = useCallback(async (number: number) => {
    const token = ++sequence.current;
    const current = () => sequence.current === token;
    setBusy(true);
    setError('');
    if (number === 1) setPage(start);
    try {
      const batch = await loadPage(api, section, query, number, current);
      if (current()) setPage(previous => {
        const rows = new Map(previous.rows.map(row => [row.id, row]));
        for (const row of batch.rows) rows.set(row.id, row);
        return { rows: [...rows.values()], next: batch.next };
      });
    } catch (err) {
      if (current()) setError(failure(err));
    } finally {
      if (current()) setBusy(false);
    }
  }, [api, section, query]);

  useEffect(() => {
    const timer = setTimeout(() => { void load(1); }, query ? 300 : 0);
    return () => { clearTimeout(timer); invalidate(); };
  }, [invalidate, load, query]);

  const next = page.next;
  return <FlatList style={[s.fill, s.rule]} keyboardShouldPersistTaps="handled"
    data={page.rows} keyExtractor={item => item.id} renderItem={({ item }) => <>{render(item)}</>}
    refreshing={busy && next === 1} onRefresh={() => { void load(1); }}
    ListFooterComponent={busy ? <ActivityIndicator accessibilityLabel="Loading" color={colors.teal} style={s.center} />
      : error ? <Notice message={error} retry={() => { void load(next ?? 1); }} />
      : next ? <Button tone="link" title={page.rows.length ? 'Load more' : 'Search the next records'} onPress={() => { void load(next); }} />
      : !page.rows.length ? <Notice message={empty} /> : undefined} />;
}

export function DetailScreen({ api, section, id, back, children, saved, locked = false }: {
  api: ApiClient; section: Section; id: string; back: () => void; saved?: Row; locked?: boolean;
  children: (row: Row) => ReactNode;
}) {
  const [item, setItem] = useState<Row | null>(saved ?? null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (saved) return;
    let active = true;
    void (async () => {
      try {
        const row = record(await api.get<unknown>(recordPath(section, id)), id);
        if (section === 'tasks' && row.type !== 'TASK') throw new Error('Not a task');
        if (active) setItem(row);
      } catch (err) { if (active) setError(failure(err)); }
    })();
    return () => { active = false; };
  }, [api, section, id, revision, saved]);
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!locked) back();
      return true;
    });
    return () => sub.remove();
  }, [back, locked]);
  return <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={s.page}>
    <View style={s.row}><Button title={'‹  All ' + section} tone="link" onPress={back} disabled={locked} /></View>
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 32 }}>
      {error ? <Notice message={error} retry={() => { setError(''); setRevision(v => v + 1); }} />
        : item ? children(item) : <ActivityIndicator color={colors.teal} style={s.center} />}
    </ScrollView>
  </KeyboardAvoidingView>;
}
