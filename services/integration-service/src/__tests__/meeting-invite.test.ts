import { expect, it } from 'vitest';
import { buildGraphEvent } from '../services/microsoft-calendar.service.js';

it('keeps private CRM data off the attendee invite and requests a native reminder', () => {
  const payload = buildGraphEvent({ activityId: 'private-crm-key', summary: 'Review', description: 'Welcome',
    start: '2027-01-01T23:45:00Z', end: '2027-01-02T00:15:00Z', reminderMinutes: 60 });
  expect(JSON.stringify(payload)).not.toContain('private-crm-key');
  expect(payload).toMatchObject({ body: { content: 'Welcome' }, isReminderOn: true, reminderMinutesBeforeStart: 60 });
});
