import { useEffect, useRef, useState } from 'react';
import { randomUUID } from 'expo-crypto';
import { Alert, Text, TextInput, View } from 'react-native';
import type { ApiClient } from '../api';
import { enqueue, type Scope } from '../sync';
import { validCloseDate } from '../sync/model';
import { openStages, type PipelineStage } from '../sync/assigned';
import type { Stage } from '../sync/queue';
import { name, text, type Row } from './model';
import { Button, s } from './shared';

export function DealEditor({ api, scope, row, onEdited }: {
  api: ApiClient; scope: Scope; row: Row; onEdited: () => void;
}) {
  const initialDate = text(row.expectedCloseDate).slice(0, 10);
  const [date, setDate] = useState(initialDate);
  const [stage, setStage] = useState(text(row.stageId));
  const [stages, setStages] = useState<Stage[]>(Array.isArray(row.stages) ? row.stages : []);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const changed = date !== initialDate || stage !== row.stageId;
  const valid = !date || validCloseDate(date);
  const pipelineId = text(row.pipelineId);
  useEffect(() => {
    if (!pipelineId || Array.isArray(row.stages)) return;
    let active = true;
    void api.get<{ data: PipelineStage[] }>('/api/v1/pipelines/' + encodeURIComponent(pipelineId) + '/stages')
      .then(response => { if (active) setStages(openStages(response.data)); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [api, pipelineId, row.stages]);

  async function save() {
    if (saving.current || !changed || !valid) return;
    saving.current = true;
    setBusy(true);
    const next = stages.find(entry => entry.id === stage);
    try {
      await enqueue(scope, {
        id: randomUUID(), kind: 'deal-edit', entity: 'deal', entityId: row.id,
        recordName: name('deals', row), createdAt: Date.now(), baseUpdatedAt: text(row.updatedAt),
        ...(stage !== row.stageId && { stageId: stage }),
        ...(date !== initialDate && { expectedCloseDate: date || null }),
        text: [stage !== row.stageId && next?.name, date !== initialDate && (date || 'Clear close date')].filter(Boolean).join(' · '),
      });
      onEdited();
    } catch {
      Alert.alert('Could not save your edit', 'Check the date and refresh this deal, then try again.');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  return <View style={s.gutter}>
    <Text style={s.main}>Deal stage</Text>
    {stages.length ? <View style={s.spread}>
      {stages.map(option => <Button key={option.id} title={option.name} disabled={busy}
        tone={stage === option.id ? 'primary' : 'neutral'} onPress={() => setStage(option.id)} />)}
    </View> : <Text style={s.muted}>Stage choices unavailable. Refresh while connected.</Text>}
    <Text style={s.main}>Expected close date</Text>
    <TextInput accessibilityLabel="Expected close date" placeholder="YYYY-MM-DD" autoCorrect={false}
      value={date} onChangeText={setDate} editable={!busy} maxLength={10} style={s.input} />
    {!valid && <Text style={s.red}>Enter a valid date in YYYY-MM-DD format.</Text>}
    <Text style={s.muted}>Clear the date to unschedule. Changes sync when connected.</Text>
    <Button disabled={!changed || !valid || busy} title={busy ? 'Saving…' : 'Save deal changes'} onPress={() => void save()} />
  </View>;
}
