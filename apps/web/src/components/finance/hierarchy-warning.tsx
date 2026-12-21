'use client';

export function HierarchyWarning({ retry }: { retry: () => void }) {
  return <div role="alert" className="rounded-lg border border-warning/40 bg-warning/5 px-4 py-3 text-sm">
    The team hierarchy is unavailable. Only your own records are shown. Team totals are incomplete.
    <button className="ms-2 font-semibold underline" onClick={retry}>Retry team lookup</button>
  </div>;
}
