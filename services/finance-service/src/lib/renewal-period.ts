import { BusinessRuleError } from '@nexus/service-utils';

export function renewalDays(input: { renewalTermDays?: number; startDate?: string | Date; endDate?: string | Date }) {
  const { startDate, endDate } = input;
  const days = input.renewalTermDays ?? (startDate && endDate
    ? Math.max(1, Math.round((new Date(endDate).getTime() - new Date(startDate).getTime()) / 86_400_000))
    : 365);
  if (!Number.isInteger(days) || days < 1 || days > 36500) throw new BusinessRuleError('Choose a renewal period of 1 to 36,500 days.');
  return days;
}
