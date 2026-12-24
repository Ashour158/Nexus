'use client';

import { useContext, useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useAuthStore } from '@/stores/auth.store';
import { apiClients } from '@/lib/api-client';
import { accessDenied } from '@/lib/access-denied';

type AccountId = string | null | undefined;

// A deal can name an account outside the reader's sharing scope. Only the
// account endpoint can establish read access, and only for the current actor.
function useLinkedAccount(accountId: AccountId) {
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const canRead = useAuthStore(s => s.hasPermission('accounts:read'));
  const query = useQuery({
    queryKey: ['accounts', 'deal-access', tenant, user, accountId],
    queryFn: ({ signal }) => apiClients.accounts.get<{ name: string; ownerId?: string }>(
      '/accounts/' + encodeURIComponent(accountId!), { signal, quietAccessDenied: true }),
    enabled: Boolean(accountId && canRead),
    retry: false,
    staleTime: 0,
  });
  const restricted = !canRead || accessDenied(query.error);
  const pending = Boolean(accountId && canRead && query.isFetching);
  return { restricted, pending, account: !restricted && !pending && query.isSuccess ? query.data : undefined };
}

export function DealAccountLink({ accountId, preview }: { accountId: AccountId; preview?: boolean }) {
  const ar = useContext(NavigationLocale) === 'ar';
  const { restricted, pending, account } = useLinkedAccount(accountId);
  if (!accountId) return null;
  if (pending) return <span>{ar ? 'جارٍ التحقق من الوصول…' : 'Checking account access…'}</span>;
  if (restricted) return <span>{ar ? 'الحساب مقيّد. اطلب الوصول من مديرك.' : 'Account restricted. Ask your manager for access.'}</span>;
  if (!account) return <span>{ar ? 'الحساب غير متاح' : 'Account unavailable'}</span>;
  return <Link className="text-primary hover:underline" href={'/accounts/' + encodeURIComponent(accountId)}>
    {preview || !account.name ? (ar ? 'عرض الحساب' : 'View account') : account.name}
  </Link>;
}

type Transfer = {
  dealName: string;
  ownerName: string;
  ownerId: string;
  accountId: AccountId;
  onConfirm: () => void;
};

export function useDealHandoff() {
  const [transfer, review] = useState<Transfer | null>(null);
  return {
    review,
    dialog: transfer && <ReviewTransfer transfer={transfer} close={() => review(null)} />,
  };
}

function ReviewTransfer({ transfer, close }: { transfer: Transfer; close: () => void }) {
  const ar = useContext(NavigationLocale) === 'ar';
  const { accountId, ownerId, ownerName, dealName, onConfirm } = transfer;
  const { account, pending } = useLinkedAccount(accountId);
  return (
    <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{ar ? 'مراجعة نقل الصفقة' : 'Review deal transfer'}</DialogTitle>
          <DialogDescription>
            {ar ? `نقل «${dealName}» إلى ${ownerName}؟` : `Transfer “${dealName}” to ${ownerName}?`}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2 text-sm">
          <p>{ar ? 'لن يتغير مالكو السجلات المرتبطة. قد تحتاج الصفقة إلى موافقة جديدة.' :
            'Related records keep their owners. This deal may need fresh approval.'}</p>
          {accountId && <p role="status">
            {pending ? (ar ? 'جارٍ التحقق من الحساب…' : 'Checking linked account…') :
              account?.ownerId === ownerId ? (ar ? 'المالك الجديد يملك الحساب المرتبط بالفعل.' :
                'The new owner already owns the linked account.') :
              (ar ? 'نقل الصفقة لا يمنح الوصول إلى الحساب. تأكد من مشاركة الحساب مع المالك الجديد.' :
                'Transferring this deal does not grant account access. Confirm the new owner can open the account or arrange sharing separately.')}
          </p>}
          {accountId && account && <Link href={'/accounts/' + encodeURIComponent(accountId)} target="_blank"
            rel="noopener noreferrer" className="text-primary underline">
            {ar ? 'مراجعة الحساب' : 'Review account'} · {account.name}
          </Link>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={close}>{ar ? 'إلغاء' : 'Cancel'}</Button>
          <Button disabled={pending} onClick={() => { close(); onConfirm(); }}>
            {ar ? 'نقل الصفقة فقط' : 'Transfer deal only'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
