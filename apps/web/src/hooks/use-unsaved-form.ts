'use client';

import { useEffect, useRef } from 'react';

export function useUnsavedForm() {
  const dirty = useRef(false);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!dirty.current) return;
      event.preventDefault();
      event.returnValue = true;
    };
    const leave = (event: MouseEvent) => {
      if (!dirty.current || event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const anchor = event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a[href]');
      if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download') || anchor.href === location.href) return;
      if (!window.confirm('Discard your unsaved changes?')) {
        event.preventDefault();
        event.stopPropagation();
      } else dirty.current = false;
    };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('click', leave, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('click', leave, true);
    };
  }, []);
  return { changed: () => { dirty.current = true; }, saved: () => { dirty.current = false; } };
}
