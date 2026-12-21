import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, AppState, Image, KeyboardAvoidingView, Linking, Platform,
  ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import {
  RecordingPresets, requestRecordingPermissionsAsync, setAudioModeAsync,
  useAudioPlayer, useAudioPlayerStatus, useAudioRecorder, useAudioRecorderState,
} from 'expo-audio';
import { randomUUID } from 'expo-crypto';
import { File } from 'expo-file-system';
import * as Location from 'expo-location';
import * as ImagePicker from 'expo-image-picker';
import { assigned, pinAssigned, enqueue, MAX_TEXT_LENGTH, type Capture, type Scope } from '../sync';
import { Action, Options, color, s } from './controls';
import { checkSize, clearTemp, persistMedia, preparePhoto, type Media } from './media';
import { captureText, gpsCheckIn, elapsed, kindLabel, recordLabel, type CaptureTarget } from './model';

type Props = { scope: Scope; target?: CaptureTarget; onSaved: () => void; onCancel: () => void };
const recordingOptions = { ...RecordingPresets.HIGH_QUALITY, bitRate: 48000, numberOfChannels: 1 };

function Playback({ uri }: { uri: string }) {
  const player = useAudioPlayer(uri);
  const status = useAudioPlayerStatus(player);
  const toggle = async () => {
    if (player.playing) return player.pause();
    if (player.currentTime >= player.duration - 0.05) await player.seekTo(0);
    player.play();
  };
  return (
    <View style={s.pair}>
      <Action tone="secondary" label={status.playing ? 'Pause' : 'Play recording'}
        unavailable={!status.isLoaded}
        onPress={() => void toggle().catch(() => Alert.alert('Could not play this recording.'))} />
      <Text style={s.caption}>{elapsed(status.currentTime * 1000)} / {elapsed(status.duration * 1000)}</Text>
    </View>
  );
}

export function CaptureScreen(props: Props) {
  const { scope, target } = props;
  return <Editor key={JSON.stringify([scope.tenantId, scope.userId, target?.entity, target?.entityId])} {...props} />;
}

function Editor({ scope, target, onSaved, onCancel }: Props) {
  const [kind, setKind] = useState<keyof typeof kindLabel>('visit');
  const [entity, setEntity] = useState<Capture['entity']>(target?.entity ?? 'account');
  const [entityId, setEntityId] = useState(target?.entityId ?? '');
  const [search, setSearch] = useState('');
  const [records, setRecords] = useState<Awaited<ReturnType<typeof assigned>>>([]);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const provisional = entity === 'lead' && !target;
  useEffect(() => {
    let mounted = true;
    if (target || entity === 'lead') return;
    void assigned(scope, entity).then(rows => { if (mounted) setRecords(rows); }).catch(() => undefined);
    return () => { mounted = false; };
  }, [scope, entity, target]);
  const [note, setNote] = useState('');
  const [gps, setGps] = useState('');
  const [place, setPlace] = useState('');
  const [media, setMedia] = useState<Media>();
  const [message, setMessage] = useState('');
  const [denied, setDenied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const mounted = useRef(true);
  const working = useRef(false);
  const live = useRef(false);
  const staged = useRef<string | undefined>(undefined);

  const stage = useCallback((file?: Media) => {
    if (!mounted.current) return void clearTemp(file?.uri);
    void clearTemp(staged.current);
    staged.current = file?.uri;
    setMedia(file);
  }, []);

  const finishRecording = useCallback((uri?: string | null) => {
    if (!live.current) return;
    live.current = false;
    setRecording(false);
    void setAudioModeAsync({ allowsRecording: false }).catch(() => {});
    try {
      if (!uri) throw Error('Recording interrupted. Please try again.');
      stage({ uri, fileSize: checkSize(uri), mimeType: 'audio/mp4' });
    } catch (error) {
      void clearTemp(uri ?? undefined);
      setMessage(error instanceof Error ? error.message : 'Could not read this recording.');
    }
  }, [stage]);

  const recorder = useAudioRecorder(recordingOptions, event => {
    if (event.hasError || event.mediaServicesDidReset) finishRecording();
    else if (event.isFinished) finishRecording(event.url);
  });
  const state = useAudioRecorderState(recorder, 300);

  useEffect(() => {
    mounted.current = true;
    const subscription = AppState.addEventListener('change', next => {
      if (next === 'background' && live.current) {
        void recorder.stop().then(() => finishRecording(recorder.uri), () => finishRecording());
      }
    });
    return () => {
      subscription.remove();
      mounted.current = false;
      void clearTemp(staged.current);
      if (live.current) {
        live.current = false;
        // useAudioRecorder releases the native recorder on unmount.
        void setAudioModeAsync({ allowsRecording: false }).catch(() => {});
      }
    };
  }, [recorder, finishRecording]);

  const run = async (action: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setMessage('');
    setDenied(false);
    try { await action(); }
    catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not complete this action. Please try again.');
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  async function takePhoto() {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      setDenied(!permission.canAskAgain);
      throw Error('Allow camera access to take a photo.');
    }
    if (!mounted.current) return;
    const result = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.95, exif: false });
    if (!result.canceled && result.assets[0]) stage(await preparePhoto(result.assets[0]));
  }

  async function toggleRecording() {
    if (live.current) {
      try {
        await recorder.stop();
        finishRecording(recorder.uri);
      } catch { finishRecording(); }
      return;
    }
    const permission = await requestRecordingPermissionsAsync();
    if (!permission.granted) {
      setDenied(!permission.canAskAgain);
      throw Error('Allow microphone access to record a voice note.');
    }
    if (!mounted.current) return;
    await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
    try {
      await recorder.prepareToRecordAsync();
      if (!mounted.current) {
        await recorder.stop();
        return;
      }
      recorder.record({ forDuration: 90 });
      live.current = true;
      setRecording(true);
    } finally {
      if (!live.current) await setAudioModeAsync({ allowsRecording: false });
    }
  }

  const selected = records.find(row => row.id === entityId);
  const matches = records.filter(row => row.name.toLowerCase().includes(search.trim().toLowerCase()));
  const text = captureText(kind, note, [place.trim(), gps].filter(Boolean).join(' · '));
  const attachment = kind === 'photo' || kind === 'voice';
  const locked = recording || busy;
  const validId = /^[a-zA-Z0-9_-]{1,128}$/.test(entityId.trim());
  const tooLong = text.length > MAX_TEXT_LENGTH;
  const validProspect = !!firstName.trim() && !!lastName.trim() && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const canSave = (provisional ? validProspect : validId) && !tooLong && (attachment ? Boolean(media) : Boolean(text));

  async function save() {
    if (!canSave || live.current) return;
    const id = randomUUID();
    const stored = media && await persistMedia(id, media);
    try {
      await enqueue(scope, {
        id, kind, entity, entityId: provisional ? id : entityId.trim(), createdAt: Date.now(), text,
        ...(provisional ? { prospect: { firstName: firstName.trim(), lastName: lastName.trim(), email: email.trim().toLowerCase() } } : {}),
        recordName: target?.label || selected?.name,
        ...(!target && selected ? { baseUpdatedAt: selected.version } : {}),
        ...(target?.baseUpdatedAt ? { baseUpdatedAt: target.baseUpdatedAt } : {}), ...stored,
      });
    } catch (error) {
      if (stored) await new File(stored.uri).delete();
      throw error;
    }
    if (mounted.current) onSaved();
  }

  function cancel() {
    if (!note && !gps && !place && !media && !email && !firstName && !lastName) return onCancel();
    Alert.alert('Discard this capture?', 'It has not been saved to the queue.', [
      { text: 'Keep editing', style: 'cancel' },
      { text: 'Discard', style: 'destructive', onPress: onCancel },
    ]);
  }

  const prompt = kind === 'visit' ? 'Visit notes' : attachment ? 'Caption (optional)' : 'Note';
  return (
    <KeyboardAvoidingView style={s.page} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled">
        {target ? (
          <View style={s.section}>
            <Text style={s.caption}>{recordLabel[entity]}</Text>
            <Text style={s.title} accessibilityRole="header">{target.label}</Text>
          </View>
        ) : (
          <View style={s.section}>
            <Text style={s.label}>Link to a record</Text>
            <Options label="Record type" entries={recordLabel} selected={entity} locked={locked || !!media}
              change={value => { if (entity !== value) { setEntityId(''); setRecords([]); setSearch(''); } if (value === 'lead') setKind('visit'); setEntity(value); }} />
            {provisional ? <>
              <Text style={s.caption}>Save a visit now. When connected, Nexus checks for matches before creating a lead. You choose whether to link an existing record.</Text>
              <TextInput style={s.field} value={firstName} onChangeText={setFirstName} accessibilityLabel="First name" placeholder="First name" maxLength={100} editable={!locked} />
              <TextInput style={s.field} value={lastName} onChangeText={setLastName} accessibilityLabel="Last name" placeholder="Last name" maxLength={100} editable={!locked} />
              <TextInput style={s.field} value={email} onChangeText={setEmail} accessibilityLabel="Prospect email" placeholder="Work email" autoCapitalize="none" keyboardType="email-address" maxLength={254} editable={!locked} />
            </> : <>
              <Text style={s.caption}>Assigned {recordLabel[entity].toLowerCase()}s saved for one day</Text>
              <TextInput style={s.field} value={search} onChangeText={value => { setSearch(value); setEntityId(''); }}
                placeholder={'Search saved ' + recordLabel[entity].toLowerCase() + 's'} placeholderTextColor={color.muted}
                accessibilityLabel={'Search ' + recordLabel[entity].toLowerCase() + 's'} autoCorrect={false} editable={!locked} />
              {selected ? <>
                <Action label={selected.name + ' · Change'} unavailable={locked} onPress={() => setEntityId('')} />
                <Action tone="secondary" label={selected.pinned ? 'Unpin from offline list' : 'Pin to top of offline list'}
                  unavailable={locked} onPress={() => {
                    if (entity === 'lead') return;
                    void pinAssigned(scope, entity, selected.id, !selected.pinned).then(setRecords)
                      .catch(() => Alert.alert('Refresh assigned records before pinning.'));
                  }} />
              </> :
                matches.map(row => <Action key={row.id} tone="secondary" label={row.pinned ? "Pinned · " + row.name : row.name} unavailable={locked}
                  onPress={() => setEntityId(row.id)} />)}
              {!matches.length && <Text style={s.caption}>No saved matches. Open a record while connected to log an activity.</Text>}
            </>}
          </View>
        )}
        <Options label="Capture type" entries={kindLabel} selected={kind} locked={locked || !!media || provisional}
          change={value => { setKind(value); setDenied(false); setMessage(''); }} />
        {kind === 'visit' && (
          <View style={s.section}>
            <Text style={s.label}>Location</Text>
            <TextInput accessibilityLabel="Location" style={s.field} value={place} onChangeText={setPlace}
              maxLength={160} placeholder="Office or site name" placeholderTextColor={color.muted} editable={!busy} />
            <Text style={s.caption}>Enter a location or visit notes. GPS is optional and shared with this visit.</Text>
            {gps ? <Action label={gps + ' · Remove'} tone="secondary" unavailable={locked} onPress={() => setGps('')} /> :
              <Action label="Use GPS check-in" tone="secondary" unavailable={locked} onPress={() => void run(async () => {
                const value = await gpsCheckIn(Location);
                if (mounted.current) {
                  if (value) setGps(value);
                  else setMessage('GPS unavailable. Type the location or a visit note instead.');
                }
              })} />}
          </View>
        )}
        {media ? (
          <View style={s.section}>
            {kind === 'photo' ? <Image accessibilityLabel="Photo preview" source={{ uri: media.uri }}
              style={styles.image} resizeMode="contain" /> : <Playback uri={media.uri} />}
            <View style={s.pair}>
              <Text style={[s.caption, s.grow]}>{Math.ceil(media.fileSize / 1000)} KB</Text>
              <Action tone="remove" label="Remove" unavailable={busy} onPress={() => stage()} />
            </View>
          </View>
        ) : kind === 'photo' ? (
          <Action tone="secondary" label="Take photo" unavailable={busy} onPress={() => void run(takePhoto)} />
        ) : kind === 'voice' ? (
          <View style={s.section}>
            <Action tone={recording ? 'recording' : 'secondary'} unavailable={busy}
              label={recording ? 'Stop recording  ' + elapsed(state.durationMillis) : 'Start recording'}
              onPress={() => void run(toggleRecording)} />
            <Text style={s.caption}>Record up to 90 seconds. You can listen before saving.</Text>
          </View>
        ) : null}
        <View style={s.section}>
          <Text style={s.label}>{prompt}</Text>
          <TextInput style={[s.field, styles.note]} accessibilityLabel={prompt} multiline value={note} onChangeText={setNote}
            placeholder={attachment ? 'Add context for your team' : 'What happened? What comes next?'}
            placeholderTextColor={color.muted} editable={!busy} textAlignVertical="top" />
          {text.length >= MAX_TEXT_LENGTH - 200 && <Text style={tooLong ? s.error : s.caption}>{text.length} / {MAX_TEXT_LENGTH}</Text>}
        </View>
        {!!message && <Text accessibilityRole="alert" style={s.error}>{message}</Text>}
        {denied && <Action tone="secondary" label="Open settings" onPress={() => void run(Linking.openSettings)} />}
        <View style={s.section}>
          <Text style={s.caption}>Saved on this device first. Sync sends it to your team when connected.</Text>
          <View style={s.pair}>
            <Action tone="secondary" label="Cancel" unavailable={locked} onPress={cancel} />
            <View style={s.grow}>
              <Action label="Save to queue" unavailable={locked || !canSave} onPress={() => void run(save)} />
            </View>
          </View>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  image: { width: '100%', height: 210, borderRadius: 10, backgroundColor: color.forest },
  note: { minHeight: 112 },
});
