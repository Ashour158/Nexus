import { Pressable, StyleSheet, Text, View } from 'react-native';

export const color = {
  forest: '#173831', teal: '#086B59', muted: '#536C66', ink: '#172D29', lime: '#D4F584',
  rule: '#D8E3DE', paper: '#FFFFFF', mint: '#EAF5EE', canvas: '#F4F7F5',
  danger: '#9F332C', rust: '#854816', warning: '#FFF3E2',
};

type ActionProps = {
  label: string;
  onPress: () => void;
  unavailable?: boolean;
  tone?: 'primary' | 'secondary' | 'remove' | 'recording';
  accessibilityLabel?: string;
};

export function Action({ label, onPress, unavailable, tone = 'primary', accessibilityLabel }: ActionProps) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: Boolean(unavailable) }} disabled={unavailable} onPress={onPress}
      style={({ pressed }) => [s.action, s[tone], unavailable && s.dim, pressed && s.pressed]}>
      <Text style={[s.actionText, tone === 'secondary' && s.secondaryText, tone === 'remove' && s.error]}>{label}</Text>
    </Pressable>
  );
}

export function Options<T extends string>({ label, entries, selected, change, locked }: {
  label: string; entries: Record<T, string>; selected: T; change: (value: T) => void; locked?: boolean;
}) {
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={s.options}>
      {(Object.keys(entries) as T[]).map(key => (
        <Pressable key={key} disabled={locked} accessibilityRole="radio"
          accessibilityState={{ checked: key === selected, disabled: Boolean(locked) }}
          style={({ pressed }) => [s.option, key === selected && s.chosen, pressed && s.pressed]}
          onPress={() => change(key)}>
          <Text style={[s.optionText, key === selected && s.chosenText]}>{entries[key]}</Text>
        </Pressable>
      ))}
    </View>
  );
}

export const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: color.canvas },
  body: { paddingHorizontal: 18, paddingTop: 16, paddingBottom: 32, gap: 16 },
  section: { gap: 8 },
  pair: { flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  grow: { flex: 1 },
  title: { color: color.ink, fontSize: 24, fontWeight: '700', letterSpacing: -0.6 },
  label: { color: color.ink, fontSize: 15, fontWeight: '600' },
  detail: { color: color.ink, fontSize: 15, lineHeight: 22 },
  caption: { color: color.muted, fontSize: 13, lineHeight: 19 },
  error: { color: color.danger, fontSize: 14, lineHeight: 20, fontWeight: '500' },
  feedback: { color: color.teal, fontSize: 14, lineHeight: 20, fontWeight: '500' },
  field: {
    backgroundColor: color.paper, borderColor: color.rule, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12,
    paddingVertical: 11, color: color.ink, fontSize: 16, minHeight: 48,
  },
  action: { minHeight: 46, paddingHorizontal: 16, paddingVertical: 10, justifyContent: 'center', alignItems: 'center', borderRadius: 10 },
  actionText: { fontWeight: '600', color: color.paper, fontSize: 15, textAlign: 'center' },
  primary: { backgroundColor: color.teal },
  secondary: { borderWidth: 1, borderColor: color.rule, backgroundColor: color.paper },
  secondaryText: { color: color.teal },
  remove: { backgroundColor: 'transparent' },
  recording: { backgroundColor: color.danger },
  pressed: { opacity: 0.72 },
  dim: { opacity: 0.46 },
  options: { flexDirection: 'row', padding: 3, gap: 2, flexWrap: 'wrap', backgroundColor: color.rule, borderRadius: 12 },
  option: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', minHeight: 45, paddingHorizontal: 8, paddingVertical: 7, borderRadius: 9 },
  chosen: { backgroundColor: color.forest },
  optionText: { color: color.ink, fontSize: 14, fontWeight: '600' },
  chosenText: { color: color.lime },
});
