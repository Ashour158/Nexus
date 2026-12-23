'use client';

import { useContext } from 'react';
import { NavigationLocale, useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { accessDenied } from '@/lib/access-denied';

export function useMarketingCopy() {
  const locale = useContext(NavigationLocale);
  const tr = useWorkspaceLabel();
  function explain(error: unknown) {
    if (accessDenied(error)) return tr('Ask your workspace administrator for campaign access.');
    const message = error instanceof Error ? error.message : '';
    if (locale !== 'ar') return message;
    const status = (error as { response?: { status?: number } })?.response?.status;
    const reason = status === 401 ? 'انتهت جلستك. سجّل الدخول مجددًا.'
      : status === 409 ? 'تغيّرت حالة السجل. حدّث الصفحة وتحقق من التفاصيل.'
      : status === 400 || status === 422 ? 'تحقق من القيم المطلوبة وشروط الحملة وحاول مجددًا.'
      : 'تعذر إتمام الطلب. تحقق من حالة السجل قبل إعادة المحاولة.';
    const ref = message.match(/Reference ([a-zA-Z0-9._-]{1,96})$/)?.[1];
    return ref ? reason + ' رقم المرجع ' + ref : reason;
  }
  return { locale, tr, explain };
}
