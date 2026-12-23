import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';

/**
 * First-run onboarding state — calls the Next.js BFF at `/api/onboarding`
 * (tenant settings in Auth). Progress + completion persist server-side so the
 * wizard resumes and the dashboard checklist hides once onboarding is done.
 */

export interface OnboardingState {
  dismissed?: boolean;
  personal?: { role: string; firstSeen: string; activatedAt: string | null; available: boolean };
  cohorts?: { month: string; role: string; started: number; activated: number }[];
  completed: boolean;
  canManage: boolean;
  steps: Record<string, boolean>;
  updatedAt: string;
}

export interface OnboardingPatch {
  dismiss?: boolean;
  completed?: boolean;
  steps?: Record<string, boolean>;
}

export const onboardingKeys = {
  state: ['onboarding', 'state'] as const,
};

function useHeaders(): Record<string, string> {
  const accessToken = useAuthStore((s) => s.accessToken);
  const tenantId = useAuthStore((s) => s.tenantId);
  return {
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    ...(tenantId ? { 'x-tenant-id': tenantId } : {}),
    'Content-Type': 'application/json',
  };
}

export function useOnboarding() {
  const h = useHeaders();
  const user = useAuthStore(s => s.userId);
  const key = [...onboardingKeys.state, h['x-tenant-id'], user];
  return useQuery<OnboardingState>({
    queryKey: key,
    queryFn: async () => {
      const res = await fetch('/api/onboarding', { headers: h, cache: 'no-store' });
      if (!res.ok) throw new Error('Failed to load onboarding state');
      return (await res.json()) as OnboardingState;
    },
    refetchOnWindowFocus: 'always',
    refetchOnMount: 'always',
  });
}

export function useUpdateOnboarding() {
  const qc = useQueryClient();
  const h = useHeaders();
  const user = useAuthStore(s => s.userId);
  const key = [...onboardingKeys.state, h['x-tenant-id'], user];
  return useMutation<OnboardingState, Error, OnboardingPatch>({
    mutationFn: async (patch) => {
      const res = await fetch('/api/onboarding', {
        method: 'PUT',
        headers: h,
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Request failed (${res.status})`);
      }
      return (await res.json()) as OnboardingState;
    },
    onSuccess: (data) => qc.setQueryData(key, data),
  });
}
