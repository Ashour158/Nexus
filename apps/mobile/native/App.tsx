import { cacheAssigned, clearAssignments, visitReadiness } from './src/sync';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { auth, schedule, syncActive } from './src/background';
import type { Session, Workspace } from './src/api';
import { Approvals, Records } from './src/records';
import { CaptureScreen, QueueScreen } from './src/capture';
import type { CaptureTarget } from './src/capture/model';

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Nexus is unavailable. Try again.';
}
function Action({ label, onPress, subtle, busy }: { label: string; onPress: () => void; subtle?: boolean; busy?: boolean }) {
  return <Pressable accessibilityRole="button" disabled={busy} onPress={onPress}
    style={({ pressed }) => [s.action, subtle && s.subtle, (pressed || busy) && s.pressed]}>
    {busy ? <ActivityIndicator color="#fff" /> : <Text style={[s.actionText, subtle && s.subtleText]}>{label}</Text>}
  </Pressable>;
}

function SignIn({ onLogin, initial }: { onLogin: (value: Session) => void; initial: string }) {
  const [email, setEmail] = useState(initial);
  const [options, setOptions] = useState<Workspace[]>([]);
  const [workspace, setWorkspace] = useState<Workspace>();
  const [password, setPassword] = useState('');
  const [challenge, setChallenge] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      if (!workspace) {
        const rows = await auth.workspaces(email);
        if (!rows.length) throw Error('Check your work email or ask your workspace admin for access.');
        setOptions(rows);
        if (rows.length === 1) setWorkspace(rows[0]);
      } else if (challenge) {
        onLogin(await auth.verify(workspace, challenge, code));
      } else {
        const result = await auth.login(workspace, email, password);
        if (result.session) onLogin(result.session);
        else if (result.challenge) { setChallenge(result.challenge); setPassword(''); }
      }
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }
  const choose = !workspace && options.length > 0;
  const label = challenge ? 'Verification code' : workspace ? 'Password' : 'Work email';
  return <KeyboardAvoidingView style={s.canvas} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={s.sign}>
      <Text style={s.brand}>nexus <Text style={s.field}>FIELD</Text></Text>
      <Text accessibilityRole="header" style={s.title}>{choose ? 'Choose a workspace' : challenge ? 'Verify your sign-in' : workspace?.name ?? 'Sign in'}</Text>
      {(workspace || choose) && <Text style={s.hint}>{email}</Text>}
      {choose ? options.map(row =>
        <Action key={row.tenantId} label={row.name + '  ·  ' + row.slug} onPress={() => setWorkspace(row)} />)
        : <>
          <Text style={s.label}>{label}</Text>
          <TextInput key={label} style={s.input} accessibilityLabel={label} autoCapitalize="none" autoCorrect={false}
            autoComplete={challenge ? 'one-time-code' : workspace ? 'current-password' : 'email'}
            keyboardType={workspace ? 'default' : 'email-address'}
            value={challenge ? code : workspace ? password : email}
            onChangeText={challenge ? setCode : workspace ? setPassword : setEmail}
            editable={!busy} secureTextEntry={!!workspace && !challenge} onSubmitEditing={submit} />
          <Action busy={busy} label={workspace ? 'Sign in' : 'Continue'} onPress={submit} />
        </>}
      {!!error && <Text accessibilityRole="alert" style={s.error}>{error}</Text>}
      {(workspace || choose) && !busy && <Action subtle label="Start over" onPress={() => {
        setWorkspace(undefined); setOptions([]); setPassword(''); setCode(''); setChallenge(''); setError('');
      }} />}
    </ScrollView>
  </KeyboardAvoidingView>;
}

const tabs = ['Records', 'Visits', 'Approvals', 'Queue'] as const;
type Tab = typeof tabs[number];
function Field({ session, onLogout }: { session: Session; onLogout: (email: string) => void }) {
  const [tab, setTab] = useState<Tab>('Records');
  const [menu, setMenu] = useState(false);
  const [capture, setCapture] = useState<CaptureTarget | 'manual' | null>(null);
  const [auto, setAuto] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [revision, setRevision] = useState(0);
  const { userId, workspace } = session;
  const api = useMemo(() => auth.client(), []);
  const scope = useMemo(() => ({ userId, tenantId: workspace.tenantId }), [userId, workspace.tenantId]);
  const [offline, setOffline] = useState('Checking offline records…');
  const [manifest, setManifest] = useState<Awaited<ReturnType<typeof visitReadiness>>>(null);
  useEffect(() => {
    if (tab !== 'Visits') return;
    let active = true;
    const read = () => void visitReadiness(scope).then(v => { if (active) setManifest(v); })
      .catch(() => { if (active) setManifest(null); });
    read();
    const timer = setInterval(read, 30_000);
    return () => { active = false; clearInterval(timer); };
  }, [scope, tab, offline, revision]);
  const generation = useRef(0);
  const cancelRefresh = useCallback(() => { generation.current++; }, []);
  const refreshRecords = useCallback(async () => {
    const request = ++generation.current;
    const current = () => generation.current === request;
    const results = await cacheAssigned(scope, api, current);
    if (!current()) return;
    const summary = results.map((r, index) => r.status === 'fulfilled' ? r.value :
      ['contacts', 'accounts', 'deals', 'leads', 'visit check'][index] + ' unavailable').join(' · ');
    setOffline('Offline refresh at ' + new Date().toLocaleTimeString() + ' · ' + summary);
  }, [api, scope]);
  const sync = useCallback(async (manual = false) => {
    setSyncing(true);
    try {
      const result = await syncActive(session);
      if (result.synced) void refreshRecords();
      if (result.synced || result.conflicts || result.failed) setRevision(v => v + 1);
    } catch (error) {
      if (manual) Alert.alert('Sync paused', message(error) + ' Your pending items are still on this device.');
    } finally { setSyncing(false); }
  }, [session, refreshRecords]);
  useEffect(() => {
    let mounted = true;
    void schedule(true).catch(() => false).then(enabled => {
      if (mounted) { setAuto(enabled); void sync(); }
    });
    void refreshRecords();
    // Connectivity failures leave the item due. Resume without requiring
    // another tab change when the connection returns in the foreground.
    const timer = setInterval(() => { if (AppState.currentState === 'active') void sync(); }, 30_000);
    const sub = AppState.addEventListener('change', mode => { if (mode === 'active') { void sync(); refreshRecords(); } });
    return () => { mounted = false; cancelRefresh(); clearInterval(timer); sub.remove(); };
  }, [refreshRecords, sync, cancelRefresh]);
  async function leave(switching: boolean) {
    try {
      generation.current++;
      await clearAssignments(scope);
      await auth.logout();
      await schedule(false).catch(() => undefined);
      onLogout(switching ? session.email : '');
    } catch { Alert.alert('Sign-out incomplete', 'Unlock your device and try again.'); }
  }

  return <View style={s.canvas}>
    <View style={s.header}>
      <Text style={s.logo}>nexus</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Workspace and sign-out" style={s.workspace} onPress={() => setMenu(true)}>
        <Text numberOfLines={1} style={s.workspaceText}>{workspace.name}  ⌄</Text>
      </Pressable>
      {syncing && <ActivityIndicator accessibilityLabel="Syncing" color="#D4F584" />}
    </View>
    <View style={s.canvas}>
      {tab === 'Records' && <Records api={api} scope={scope} onCapture={setCapture} onEdited={() => { setTab('Queue'); void sync(); }} />}
      {tab === 'Visits' && <ScrollView contentContainerStyle={{ padding: 18, gap: 12 }}>
        <Text style={{ fontSize: 22, fontWeight: '700' }}>Before departure</Text>
        <Text>Planned meetings in the 24 hours after your last complete refresh.</Text>
        <Text>{offline}</Text>
        <Action label="Refresh visits and records" onPress={() => void refreshRecords()} />
        {!manifest ? <Text>Visit list unavailable or expired. Refresh online before leaving coverage.</Text> : <>
          <Text>Last complete refresh · {new Date(manifest.refreshed).toLocaleString()}</Text>
          {!manifest.visits.length && <Text>No remaining visits in this snapshot.</Text>}
          {manifest.visits.map(v => <View key={v.id} style={{ backgroundColor: '#fff', padding: 14, gap: 6 }}>
            <Text style={{ fontWeight: '600' }}>{new Date(v.at).toLocaleString()} · {v.title}</Text>
            <Text>{v.item?.name ?? v.kind} · {v.changes} pending changes</Text>
            <Text style={{ color: v.issue ? '#A33232' : '#086B59' }}>{v.issue || 'Ready for offline capture'}</Text>
            {!v.issue && v.kind && v.item && <Action subtle label="Capture notes" onPress={() => setCapture({
              entity: v.kind!, entityId: v.item!.id, label: v.item!.name, baseUpdatedAt: v.item!.version,
            })} />}
          </View>)}
        </>}
      </ScrollView>}
      {tab === 'Approvals' && <Approvals api={api} userId={userId} />}
      {tab === 'Queue' && <QueueScreen key={revision} scope={scope} onSync={() => sync(true)} onCapture={() => setCapture('manual')} />}
    </View>
    <View accessibilityRole="tablist" style={s.bar}>
      {tabs.map(item => <Pressable accessibilityRole="tab" key={item} accessibilityState={{ selected: item === tab }}
        onPress={() => setTab(item)} style={s.tab}>
        <Text style={[s.tabText, item === tab && s.active]}>{item}</Text>
      </Pressable>)}
    </View>
    <Modal animationType="slide" visible={!!capture} onRequestClose={() => Alert.alert('Leave field entry?', 'Unsaved changes will be lost.', [{ text: 'Stay', style: 'cancel' }, { text: 'Discard', style: 'destructive', onPress: () => setCapture(null) }])}>
      <SafeAreaView style={s.canvas}>
        {capture && <CaptureScreen scope={scope} target={capture === 'manual' ? undefined : capture} onCancel={() => setCapture(null)} onSaved={() => {
          setCapture(null); setTab('Queue'); void sync();
        }} />}
      </SafeAreaView>
    </Modal>
    <Modal animationType="fade" transparent visible={menu} onRequestClose={() => setMenu(false)}>
      <View style={s.shade}><SafeAreaView edges={['bottom']} style={s.panel}>
        <Text style={s.title}>{workspace.name}</Text><Text style={s.hint}>{session.email}</Text>
        <Text style={s.hint}>{auto ? 'Background sync enabled' : 'Sync when opening Nexus or from the queue'}</Text>
        <Text style={s.hint}>Pending items stay on this device for this account. Switching requires a new sign-in.</Text>
        <Text style={s.hint}>{offline}. Cached records expire after 24 hours.</Text>
        <Action subtle label="Refresh offline records" onPress={() => void refreshRecords()} />
        <Action label="Switch workspace" onPress={() => leave(true)} />
        <Action subtle label="Sign out" onPress={() => leave(false)} />
        <Action subtle label="Close" onPress={() => setMenu(false)} />
      </SafeAreaView></View>
    </Modal>
  </View>;
}

export default function App() {
  const [current, setCurrent] = useState<Session | null>();
  const [initial, setInitial] = useState('');
  useEffect(() => { void auth.restore().then(setCurrent).catch(() => setCurrent(null)); }, []);
  return <SafeAreaProvider>
    <StatusBar style="light" />
    <SafeAreaView style={s.shell}>
      {current === undefined ? <ActivityIndicator color="#D4F584" />
        : current ? <Field key={current.workspace.tenantId + '/' + current.userId} session={current}
            onLogout={email => { setInitial(email); setCurrent(null); }} />
        : <SignIn onLogin={setCurrent} initial={initial} />}
    </SafeAreaView>
  </SafeAreaProvider>;
}

const s = StyleSheet.create({
  shell: { flex: 1, backgroundColor: '#173831' }, canvas: { flex: 1, backgroundColor: '#F4F7F5' },
  sign: { flexGrow: 1, justifyContent: 'center', padding: 28, width: '100%', maxWidth: 520, alignSelf: 'center', gap: 14 },
  brand: { color: '#173831', fontWeight: '900', fontSize: 30, letterSpacing: -1.1, marginBottom: 28 },
  field: { color: '#086B59', letterSpacing: 2, fontSize: 12 },
  title: { fontSize: 26, fontWeight: '700', color: '#172D29', letterSpacing: -0.6 },
  label: { color: '#223C35', fontSize: 15, fontWeight: '600' }, hint: { color: '#536C66', fontSize: 15, lineHeight: 22 },
  error: { color: '#9B3024', fontSize: 15 }, input: { color: '#172D29', minHeight: 52, fontSize: 17, backgroundColor: '#fff', borderRadius: 9, borderColor: '#A3B8B3', borderWidth: 1, paddingHorizontal: 14 },
  action: { borderRadius: 9, minHeight: 50, alignItems: 'center', justifyContent: 'center', backgroundColor: '#086B59', paddingHorizontal: 12 },
  subtle: { backgroundColor: '#E5EFEA' }, subtleText: { color: '#086B59' }, actionText: { color: 'white', fontSize: 16, fontWeight: '700' }, pressed: { opacity: 0.65 },
  header: { backgroundColor: '#173831', flexDirection: 'row', gap: 16, alignItems: 'center', paddingHorizontal: 18, minHeight: 60 },
  logo: { color: '#D4F584', fontWeight: '900', fontSize: 23, letterSpacing: -1 },
  workspace: { flex: 1, minHeight: 48, justifyContent: 'center', alignItems: 'flex-end' }, workspaceText: { color: 'white', fontWeight: '600', fontSize: 15 },
  bar: { flexDirection: 'row', backgroundColor: '#fff', borderTopWidth: 1, borderTopColor: '#DBE5E0' }, tab: { flex: 1, minHeight: 60, justifyContent: 'center', alignItems: 'center' },
  tabText: { fontSize: 15, paddingHorizontal: 12, paddingVertical: 9, color: '#536C66', fontWeight: '600', borderRadius: 10 },
  active: { backgroundColor: '#E1EFE9', color: '#075044', fontWeight: '800' },
  shade: { flex: 1, backgroundColor: '#102A2477', justifyContent: 'flex-end' },
  panel: { padding: 24, gap: 12, backgroundColor: 'white', borderTopLeftRadius: 22, borderTopRightRadius: 22 },
});
