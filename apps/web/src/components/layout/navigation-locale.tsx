'use client';

import { createContext, useContext } from 'react';
import workspaceArabic from '@/i18n/workspace-ar.json';
import arabic from '../../../messages/ar.json';

export const NavigationLocale = createContext('en');

const labels: Record<string, string> = {
  ...workspaceArabic,
  ...arabic.nav,
  'Checking account access…': 'جارٍ التحقق من صلاحية الوصول إلى الحساب…',
  'Retry account access': 'إعادة التحقق من صلاحية الوصول إلى الحساب',
  'Retry account details': 'إعادة تحميل بيانات الحساب',
  'Retry record lookup': 'إعادة محاولة تحميل السجل',
  'Account unavailable in your scope': 'الحساب خارج نطاق صلاحياتك',
  'Retry customer names': 'إعادة تحميل أسماء العملاء',
  'Retry customer name': 'إعادة تحميل اسم العميل',
  'Unknown owner': 'المسؤول غير معروف',
  Sales: 'المبيعات', Customer: 'العملاء', Quoting: 'عروض الأسعار',
  'Product & Revenue': 'المنتجات والإيرادات', 'Analytics & Reporting': 'التحليلات والتقارير',
  Operations: 'العمليات', 'Communications & Support': 'التواصل والدعم',
  Workspace: 'مساحة العمل', Home: 'الرئيسية', Activity: 'الأنشطة', Setup: 'الإعدادات',
  pipeline: 'مراحل المبيعات', forecast: 'التوقعات', rfqs: 'طلبات التسعير',
  'quote-automation': 'قوالب عروض الأسعار', feed: 'المتابعات', tasks: 'المهام',
  notes: 'الملاحظات', documents: 'المستندات', billing: 'الفوترة', commission: 'العمولات',
  orders: 'الطلبات', funnel: 'قمع المبيعات', 'win-loss': 'الربح والخسارة',
  competitors: 'المنافسون', leaderboard: 'لوحة المتصدرين', reporting: 'مساحة التقارير',
  'command-center': 'رحلات العملاء', migration: 'نقل البيانات', inbox: 'صندوق الوارد',
  whatsapp: 'الرسائل', tickets: 'التذاكر', campaigns: 'الحملات', 'system-map': 'خريطة النظام',
  'org-chart': 'الهيكل التنظيمي', 'recycle-bin': 'سلة المحذوفات', 'portal/settings': 'البوابة',
  new: 'جديد', edit: 'تعديل', profile: 'الملف الشخصي',
  'My tasks': 'مهامي', Companies: 'الشركات', 'All modules': 'كل الوحدات',
  'Search modules': 'البحث عن وحدة', 'No matching modules': 'لا توجد وحدات مطابقة',
  'Quick actions': 'إجراءات سريعة', 'New Lead': 'عميل محتمل جديد', 'New Deal': 'صفقة جديدة',
  'New Task': 'مهمة جديدة', 'Log Call': 'تسجيل مكالمة',
  'Search Nexus': 'البحث في نكسس', Search: 'بحث', Menu: 'القائمة',
  'Main sidebar': 'الشريط الجانبي', 'Primary navigation': 'التنقل الرئيسي',
  'Mobile navigation': 'التنقل على الهاتف', 'Open navigation': 'فتح القائمة',
  'Collapse navigation': 'طي القائمة', 'Expand navigation': 'توسيع القائمة',
  'Close sidebar': 'إغلاق القائمة', 'Account menu': 'قائمة الحساب',
  'Switch to dark mode': 'تفعيل المظهر الداكن', 'Switch to light mode': 'تفعيل المظهر الفاتح',
  'Sign out': 'تسجيل الخروج', Profile: 'الملف الشخصي', User: 'المستخدم', Preview: 'معاينة',
  "What's new": 'ما الجديد', 'Help and knowledge base': 'المساعدة وقاعدة المعرفة',
  'Recent records': 'السجلات الأخيرة', Close: 'إغلاق', Administration: 'الإدارة',
  'Configuration & Data': 'التهيئة والبيانات', company: 'الشركة', 'org-structure': 'هيكل المؤسسة',
  users: 'المستخدمون', roles: 'الأدوار', 'custom-fields': 'الحقول المخصصة', modules: 'منشئ الوحدات',
  'scoring-rules': 'قواعد التقييم', pipelines: 'إعدادات مراحل المبيعات', status: 'حالة النظام',
  sso: 'تسجيل الدخول الموحد', 'data-privacy': 'خصوصية البيانات', duplicates: 'السجلات المكررة',
  'settings/quotes': 'إدارة عروض الأسعار', tax: 'الضرائب والعملة', webhooks: 'إشعارات الويب',
  'Connections & Sync': 'الاتصالات والمزامنة',
  'Search contacts, deals, companies, leads...': 'ابحث في جهات الاتصال والصفقات والشركات والعملاء المحتملين',
  'Type a name, company or deal title to begin.': 'اكتب اسم شخص أو شركة أو صفقة للبدء.',
  'Search saved': 'تم حفظ البحث', 'Save this search': 'حفظ هذا البحث', 'Clear search': 'مسح البحث',
  Recent: 'عمليات البحث الأخيرة', Saved: 'المحفوظة', 'Delete saved search': 'حذف البحث المحفوظ',
  'Searching...': 'جارٍ البحث...', 'Search unavailable. Try again.': 'البحث غير متاح. حاول مرة أخرى.',
  'No results for': 'لا توجد نتائج عن', navigate: 'تنقل', select: 'اختيار',
  'Close modal': 'إغلاق النافذة', 'New ticket': 'تذكرة جديدة',
  'Checking access…': 'جارٍ التحقق من الوصول…', 'Restricted record': 'سجل مقيّد', 'Record unavailable': 'السجل غير متاح',
  'Search emails': 'البحث في البريد', Compose: 'إنشاء رسالة', 'New Email': 'رسالة جديدة',
  'Unable to load messages.': 'تعذر تحميل الرسائل.', 'Try again': 'إعادة المحاولة',
  'Unable to open this thread.': 'تعذر فتح المحادثة.', 'Templates unavailable.': 'القوالب غير متاحة.',
  To: 'إلى', Subject: 'الموضوع', Template: 'القالب',
  'New note': 'ملاحظة جديدة', 'Edit note': 'تعديل الملاحظة',
  'Write a new note…': 'اكتب ملاحظة جديدة…', 'Edit note…': 'عدّل الملاحظة…',
  Contact: 'جهة اتصال', Account: 'حساب', Deal: 'صفقة', Lead: 'عميل محتمل', Note: 'ملاحظة',
};

export function useNavLabel() {
  const locale = useContext(NavigationLocale);
  return (label: string, href?: string) => {
    if (locale !== 'ar') return label;
    const path = href?.slice(1) ?? '';
    for (const key of [label, path, path.split('/').at(-1) ?? '']) {
      if (Object.hasOwn(labels, key)) return labels[key];
    }
    return label;
  };
}

// Shared primitives accept icons or rich children as well as translatable copy.
export function useWorkspaceLabel() {
  const translate = useNavLabel();
  function label(value: string): string;
  function label<T>(value: T): T | string;
  function label<T>(value: T): T | string {
    return typeof value === 'string' ? translate(value) : value;
  }
  return label;
}
