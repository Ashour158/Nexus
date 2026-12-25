type Can = (permission: string) => boolean;

// Keep these aligned with comm-service mail-accounts/templates and cadence-service rep-steps.
export const canReadMail = (can: Can) => can('mailboxes:manage') || can('settings:read');
export const canWriteMail = (can: Can) => can('mailboxes:manage') || can('settings:update');
export const canReadTemplates = (can: Can) => can('templates:read') || can('settings:read');

export function canEnroll(can: Can, target?: 'LEAD' | 'CONTACT') {
  return can('activities:read') && can('activities:create') &&
    ((target !== 'CONTACT' && can('leads:read')) || (target !== 'LEAD' && can('contacts:read')));
}
