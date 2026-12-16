import { cn } from '@/lib/cn';

type MarkProps = { name: string; size?: number; className?: string };

// Consistent across views. A monogram avoids inventing a logo or a portrait.
const colors = [
  ['#226553', '#f1f6bb'], ['#f4dfd7', '#923b29'], ['#364ba9', '#ffffff'],
  ['#643045', '#ffe5ad'], ['#f4df8a', '#37382a'], ['#c6e2e9', '#195367'],
  ['#eddff4', '#713687'], ['#293d47', '#e4ecd3'],
];

function Mark({ name, size = 28, className, round }: MarkProps & { round: boolean }) {
  const clean = name.trim();
  const hash = Array.from(clean.toLowerCase()).reduce((value, c) => (value * 31 + c.charCodeAt(0)) >>> 0, 0);
  const [backgroundColor, color] = colors[hash % colors.length]!;
  const words = clean.split(/\s+/);
  const initials = [words[0], words.length > 1 ? words[words.length - 1] : '']
    .map(word => Array.from(word ?? '')[0]).join('').toUpperCase().slice(0, 3);
  return (
    <span
      aria-hidden="true" title={clean}
      className={cn('inline-grid shrink-0 place-items-center font-semibold leading-none', className)}
      style={{ width: size, height: size, backgroundColor, color, borderRadius: round ? '50%' : '28%', fontSize: size * (initials.length > 1 ? 0.41 : 0.52) }}
    >
      {initials || '–'}
    </span>
  );
}

export function CompanyMark(props: MarkProps) {
  return <Mark {...props} round={false} />;
}

export function OwnerMark(props: MarkProps) {
  return <Mark size={24} {...props} round />;
}
