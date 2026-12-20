import { useRef, useState } from 'react';
import { Alert, FlatList, Keyboard, Linking, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { assigned, type Scope } from '../sync';
import { DealEditor } from './DealEditor';
import type { ApiClient } from '../api';
import { approvalDetails, approvalReason, approvalTitle, approvalValue, blocked, decide, type Decision } from './approvals';
import { approvalKind, date, details, fields, human, label, modules, name, summary, target, text,
  whatsapp, type Module, type Row, type Target } from './model';
import { Button, colors, DetailScreen, Pages, Summary, s } from './shared';

const styles = StyleSheet.create({
  tabs: { flexDirection: 'row', paddingHorizontal: 8, gap: 2, backgroundColor: colors.white },
  tab: { flex: 1, alignItems: 'center', minHeight: 50, justifyContent: 'center', borderBottomWidth: 3, borderBottomColor: 'transparent' },
  selected: { borderBottomColor: colors.teal },
  symbol: { width: 38, height: 38, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  comment: { minHeight: 86, textAlignVertical: 'top' },
  hidden: { display: 'none' },
});
const accents = ['#D9EEE5', '#E6E4FA', '#FCE8CF', '#DDECF9', '#F3E1E6'];

function RowButton({ title, hint, end, onPress }: {
  title: string; hint: string; end: string; onPress: () => void;
}) {
  const initials = title.split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase();
  return <Pressable onPress={onPress} accessibilityRole="button"
    style={({ pressed }) => [s.cell, s.row, pressed && s.pressed]}>
    <View style={[styles.symbol, { backgroundColor: accents[title.charCodeAt(0) % accents.length] }]}>
      <Text accessible={false} style={s.badge}>{initials}</Text>
    </View>
    <View style={s.fill}>
      <View style={s.spread}>
        <Text style={s.main} numberOfLines={2}>{title}</Text>
        {end ? <Text style={s.value}>{end}</Text> : null}
      </View>
      {hint ? <Text style={s.muted} numberOfLines={2}>{hint}</Text> : null}
    </View>
  </Pressable>;
}

function WhatsApp({ row, recipient }: { row: Record<string, unknown>; recipient?: string }) {
  const link = whatsapp(row);
  if (!link) return null;
  const open = async () => {
    try { await Linking.openURL(link); }
    catch { Alert.alert('WhatsApp unavailable', 'Check that your phone can open WhatsApp links.'); }
  };
  return <Button title={recipient ? 'WhatsApp · ' + recipient : 'Open WhatsApp'} tone="neutral" onPress={() => { void open(); }} />;
}

function DealPeople({ row }: { row: Row }) {
  const people = Array.isArray(row.contacts) ? row.contacts.map(value => fields(fields(value).contact))
    .filter(person => person.id && !person.deletedAt && whatsapp(person)) : [];
  return <>{people.map(person =>
    <WhatsApp key={text(person.id)} row={person} recipient={[text(person.firstName), text(person.lastName)].join(' ').trim() || text(person.mobile)} />
  )}</>;
}

export function Records({ api, scope, onCapture, onEdited }: {
  api: ApiClient; scope: Scope; onCapture: (value: Target) => void; onEdited: () => void;
}) {
  const [saved, setSaved] = useState<Row[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [section, setSection] = useState<Module>('deals');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState('');
  const term = query.trim();

  async function toggleSaved() {
    if (saved) return setSaved(null);
    setLoading(true);
    try {
      const deals = section === 'deals';
      const entries = await assigned(scope, deals ? 'deal' : 'account');
      setSaved(entries.map(({ version, ...entry }) => ({
        ...entry, updatedAt: version,
        ...(deals && { status: 'OPEN', stage: entry.stages?.find(value => value.id === entry.stageId) }),
      })));
    } catch { Alert.alert('Could not read saved records.'); }
    finally { setLoading(false); }
  }
  return <View style={s.page}>
    <View style={selected ? styles.hidden : s.fill}>
      <View style={styles.tabs}>
        {modules.map(module => {
          const chosen = module === section;
          return <Pressable key={module} accessibilityRole="tab" accessibilityState={{ selected: chosen }}
            style={({ pressed }) => [styles.tab, chosen && styles.selected, pressed && s.pressed]}
            onPress={() => { if (!chosen && !loading) { setSaved(null); Keyboard.dismiss(); setSection(module); setQuery(''); } }}>
            <Text style={chosen ? s.value : s.muted}>{human(module)}</Text>
          </Pressable>;
        })}
      </View>
      <View style={[s.gutter, s.row]}>
        <TextInput accessibilityLabel={'Search ' + section} placeholder={'Search ' + section} value={query}
          style={[s.fill, s.input]} placeholderTextColor={colors.muted} onChangeText={setQuery} maxLength={100}
          autoCorrect={false} returnKeyType="search" autoCapitalize="none" />
        {query ? <Button title="Clear" tone="link" onPress={() => setQuery('')} /> : null}
      </View>
      {(section === 'accounts' || section === 'deals') && <Button tone="link" disabled={loading}
        title={saved ? 'Show live records' : 'Open saved ' + section + ' offline'} onPress={() => void toggleSaved()} />}
      {saved ? <FlatList data={saved.filter(row => name(section, row).toLowerCase().includes(term.toLowerCase()))}
        keyExtractor={item => item.id} ListEmptyComponent={<Text style={s.gutter}>No saved matches. Refresh while connected.</Text>}
        renderItem={({ item }) => <RowButton title={name(section, item)} hint={label(section, item)} end="Saved"
          onPress={() => { Keyboard.dismiss(); setSelected(item.id); }} />} /> :
      <Pages key={section + ':' + term} api={api} section={section} query={term}
        empty={term ? 'No matching ' + section + '. Try a different search.' : 'No ' + section + ' to show.'}
        render={row => <RowButton title={name(section, row)} hint={label(section, row)} end={summary(section, row)}
          onPress={() => { Keyboard.dismiss(); setSelected(row.id); }} />} />}
    </View>
    {selected ? <DetailScreen api={api} section={section} id={selected} saved={saved?.find(row => row.id === selected)} back={() => setSelected('')}>
      {row => {
        const capture = target(section, row);
        const value = summary(section, row);
        return <>
          <View style={s.gutter}>
            <Text accessibilityRole="header" style={s.title}>{name(section, row)}</Text>
            {value ? <Text style={section === 'deals' ? s.money : s.tag}>{value}</Text> : null}
            {capture && <Button title="Log field activity" onPress={() => onCapture(capture)} />}
            <WhatsApp row={row} />
            {section === 'deals' && <DealPeople row={row} />}
          </View>
          {section === 'deals' && row.status === 'OPEN' && <DealEditor row={row} api={api} scope={scope} onEdited={onEdited} />}
          <Summary details={details(section, row)} />
        </>;
      }}
    </DetailScreen> : null}
  </View>;
}

function Review({ api, userId, row, complete, busy, onBusy }: {
  api: ApiClient; userId: string; row: Row; complete: (notice: string) => void; busy: boolean; onBusy: (value: boolean) => void;
}) {
  const [comment, setComment] = useState('');
  const [warning, setWarning] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const inFlight = useRef(false);
  const reason = blocked(row, userId);
  const title = approvalTitle(row);
  const amount = approvalValue(row);
  const submit = async (action: Decision) => {
    if (inFlight.current || reason || uncertain) return;
    inFlight.current = true;
    onBusy(true);
    try {
      complete(await decide(api, row, userId, action, comment));
    } catch {
      setUncertain(true);
      setWarning('Decision not confirmed. Refresh your inbox and check the request before trying again.');
    } finally {
      onBusy(false);
      inFlight.current = false;
    }
  };
  const confirm = (action: Decision) => {
    if (action === 'reject' && !comment.trim()) {
      setWarning('Add a reason before rejecting.');
      return;
    }
    Keyboard.dismiss();
    const verb = action === 'approve' ? 'Approve' : 'Reject';
    Alert.alert(verb + ' this request?', [approvalKind(row), title, amount, comment.trim()].filter(Boolean).join('\n'), [
      { text: 'Cancel', style: 'cancel' },
      { text: verb, style: action === 'reject' ? 'destructive' : 'default', onPress: () => { void submit(action); } },
    ]);
  };
  return <>
    <View style={s.gutter}>
      <Text style={s.tag}>{approvalKind(row)}</Text>
      <Text accessibilityRole="header" style={s.title}>{title}</Text>
      {amount ? <Text style={s.money}>{amount}</Text> : null}
    </View>
    <Summary details={approvalDetails(row)} />
    <View style={s.gutter}>
      {reason ? <Text style={s.muted}>{reason}</Text> : <>
        <Text style={s.main}>Decision note</Text>
        <TextInput multiline maxLength={1500} style={[s.input, styles.comment]} accessibilityLabel="Decision note"
          placeholder="Required when rejecting" placeholderTextColor={colors.muted} editable={!busy && !uncertain}
          value={comment} onChangeText={value => { setComment(value); setWarning(''); }} />
        {warning ? <Text accessibilityRole="alert" style={s.red}>{warning}</Text> : null}
        {uncertain ? <Button title="Refresh inbox" onPress={() => complete('Check the latest status before deciding again.')} />
          : <View style={s.row}>
            <Button flex title="Reject" tone="danger" disabled={busy} onPress={() => confirm('reject')} />
            <Button flex title={busy ? 'Saving…' : 'Approve'} disabled={busy} onPress={() => confirm('approve')} />
          </View>}
      </>}
    </View>
  </>;
}

export function Approvals({ api, userId }: { api: ApiClient; userId: string }) {
  const [selected, setSelected] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const complete = (message: string) => {
    setNotice(message);
    setSelected('');
    setVersion(previous => previous + 1);
  };
  if (selected) return <DetailScreen section="approvals" api={api} id={selected} locked={busy} back={() => complete('')}>
    {row => <Review api={api} userId={userId} row={row} complete={complete} busy={busy} onBusy={setBusy} />}
  </DetailScreen>;
  return <View style={s.page}>
    <View style={s.gutter}>
      <Text accessibilityRole="header" style={s.title}>Approval inbox</Text>
      <Text style={s.muted}>Discounts, credit holds and quotes assigned to you</Text>
      {notice ? <Text accessibilityLiveRegion="polite" style={s.value}>{notice}</Text> : null}
    </View>
    <Pages key={version} api={api} section="approvals" empty="No pending requests assigned to you."
      render={item => <Pressable accessibilityRole="button" style={({ pressed }) => [s.cell, pressed && s.pressed]}
        onPress={() => setSelected(item.id)}>
        <View style={s.spread}>
          <Text style={s.badge}>{approvalKind(item)}</Text>
          <Text style={s.muted}>{date(item.createdAt)}</Text>
        </View>
        <View style={s.spread}>
          <Text style={s.main}>{approvalTitle(item)}</Text>
          <Text style={s.value}>{approvalValue(item)}</Text>
        </View>
        {approvalReason(item) ? <Text style={s.muted}>{approvalReason(item)}</Text> : null}
        {blocked(item, userId) ? <Text style={s.muted}>{blocked(item, userId)}</Text> : null}
      </Pressable>} />
  </View>;
}
