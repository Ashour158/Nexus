import { describe, expect, it } from 'vitest';
import { describeAction, describeCondition, describeRule, describeTrigger, fieldLabel, validateRuleDraft } from '../rule-describe.js';

describe('fieldLabel', () => {
  it('uses the catalog label when it knows the field', () => {
    expect(fieldLabel('deal', 'amount')).toBe('Amount');
    expect(fieldLabel('deal', 'expectedCloseDate')).toBe('Expected close date');
  });

  it('falls back to the raw name for an unknown field or module', () => {
    expect(fieldLabel('deal', 'customField')).toBe('customField');
    expect(fieldLabel(undefined, 'amount')).toBe('amount');
  });
});

describe('describeCondition', () => {
  it('writes a comparison as a sentence', () => {
    expect(describeCondition('deal', { field: 'amount', operator: 'gt', value: 10000 })).toBe(
      'Amount is greater than 10,000'
    );
    expect(describeCondition('deal', { field: 'stage', operator: 'eq', value: 'Negotiation' })).toBe(
      'Stage is "Negotiation"'
    );
  });

  it('handles value-free operators', () => {
    expect(describeCondition('deal', { field: 'ownerId', operator: 'exists' })).toBe('Owner is set');
    expect(describeCondition('deal', { field: 'ownerId', operator: 'is_empty' })).toBe('Owner is empty');
  });

  it('is honest about an operator it does not know', () => {
    expect(describeCondition('deal', { field: 'amount', operator: 'roughly' })).toContain(
      'has unknown operator "roughly"'
    );
  });
});

describe('describeTrigger', () => {
  it('describes a record event', () => {
    expect(describeTrigger({ module: 'deal', triggerEvent: 'deal.stage_changed' })).toBe(
      'When a deal moves to a different stage'
    );
  });

  it('describes a field-update trigger', () => {
    const text = describeTrigger({
      module: 'deal',
      triggerEvent: 'deal.updated',
      triggerType: 'field_update',
      triggerConfig: { fieldUpdate: { field: 'stage', to: 'Negotiation' } },
    });
    expect(text).toBe('When a deal is updated, but only when Stage changes to "Negotiation"');
  });

  it('describes a date-relative trigger', () => {
    const text = describeTrigger({
      module: 'deal',
      triggerEvent: 'deal.created',
      triggerType: 'date_time',
      dateTriggers: [{ dateField: 'expectedCloseDate', offset: 3, unit: 'days', direction: 'before' }],
    });
    expect(text).toBe('When a deal is created, 3 days before Expected close date');
  });

  it('describes a recurring schedule with its timezone', () => {
    const text = describeTrigger({
      module: 'deal',
      triggerType: 'schedule',
      triggerConfig: { schedule: { cron: '0 9 * * 1-5', timezone: 'Africa/Cairo' } },
    });
    expect(text).toBe('Every weekday at 09:00 (Africa/Cairo)');
  });

  it('says a schedule is invalid rather than pretending', () => {
    const text = describeTrigger({ module: 'deal', triggerType: 'schedule', triggerConfig: {} });
    expect(text).toMatch(/not valid yet/);
  });
});

describe('describeAction', () => {
  it('describes the actions a non-developer picks', () => {
    expect(describeAction({ type: 'SEND_NOTIFICATION', config: { title: 'Deal at risk' } })).toBe(
      'Send a notification to the record\'s ownerId titled "Deal at risk"'
    );
    expect(describeAction({ type: 'CREATE_TASK', config: { subject: 'Call the buyer' } })).toBe(
      'Create a task titled "Call the buyer" for the record\'s ownerId'
    );
    expect(describeAction({ type: 'WEBHOOK', config: { url: 'https://example.com/hook' } })).toBe(
      'Call the webhook https://example.com/hook with the record data'
    );
    expect(describeAction({ type: 'SET_FIELD', config: { entity: 'deal', field: 'amount', value: 5 } })).toBe(
      'Set Amount to 5'
    );
    expect(describeAction({ type: 'EMAIL', config: { to: 'cfo@example.com', subject: 'FYI' } })).toBe(
      'Email cfo@example.com with the subject "FYI"'
    );
  });

  it('flags a missing webhook URL in the sentence itself', () => {
    expect(describeAction({ type: 'WEBHOOK', config: {} })).toContain('(no URL set yet)');
  });
});

describe('describeRule', () => {
  it('builds the one-sentence review a person can check', () => {
    const description = describeRule({
      module: 'deal',
      triggerEvent: 'deal.updated',
      triggerType: 'record_action',
      conditions: [{ field: 'amount', operator: 'gt', value: 10000 }],
      actions: [{ type: 'SEND_NOTIFICATION', config: { title: 'Big deal' } }],
    });
    expect(description.summary).toBe(
      'When a deal is updated, if Amount is greater than 10,000, send a notification to the record\'s ownerId titled "Big deal".'
    );
    expect(description.warnings).toEqual([]);
  });

  it('joins several conditions with "and" and several actions with "then"', () => {
    const description = describeRule({
      module: 'deal',
      triggerEvent: 'deal.won',
      conditions: [
        { field: 'amount', operator: 'gte', value: 50000 },
        { field: 'stage', operator: 'eq', value: 'Closed Won' },
      ],
      actions: [
        { type: 'CREATE_TASK', config: { subject: 'Handover' } },
        { type: 'SEND_NOTIFICATION', config: {} },
      ],
    });
    expect(description.summary).toContain('if all of these are true');
    expect(description.summary).toContain('then');
    expect(description.summary).toContain('create a task');
  });

  it('warns when a rule has no conditions or no actions', () => {
    const description = describeRule({ module: 'lead', triggerEvent: 'lead.created' });
    expect(description.warnings).toContain('This rule has no conditions, so it runs on every matching event.');
    expect(description.warnings).toContain('This rule has no actions, so nothing will happen when it fires.');
  });

  it('includes delayed follow-ups as their own sentences', () => {
    const description = describeRule({
      module: 'deal',
      triggerEvent: 'deal.created',
      actions: [{ type: 'SEND_NOTIFICATION', config: {} }],
      scheduledActions: [{ delay: { value: 2, unit: 'days' }, action: { type: 'CREATE_TASK', config: { subject: 'Follow up' } } }],
    });
    expect(description.actions[1]).toBe('Then, 2 days later, create a task titled "Follow up" for the record\'s ownerId');
  });
});

describe('validateRuleDraft', () => {
  const validDraft = {
    name: 'Big deal alert',
    module: 'deal',
    triggerEvent: 'deal.updated',
    triggerType: 'record_action',
    conditions: [{ field: 'amount', operator: 'gt', value: 100 }],
    actions: [{ type: 'SEND_NOTIFICATION', config: { title: 'Hi' } }],
  };

  it('accepts a complete draft', () => {
    expect(validateRuleDraft(validDraft)).toEqual({ valid: true, issues: [] });
  });

  it('names the field for every problem', () => {
    const result = validateRuleDraft({});
    expect(result.valid).toBe(false);
    const fields = result.issues.map((i) => i.field);
    expect(fields).toContain('name');
    expect(fields).toContain('module');
    expect(fields).toContain('triggerEvent');
    expect(fields).toContain('actions');
  });

  it('rejects an event that does not belong to the module', () => {
    const result = validateRuleDraft({ ...validDraft, triggerEvent: 'ticket.created' });
    expect(result.issues).toContainEqual({
      field: 'triggerEvent',
      message: expect.stringContaining('is not an event for a deal'),
    });
  });

  it('rejects an unsupported operator and a missing value', () => {
    const result = validateRuleDraft({
      ...validDraft,
      conditions: [{ field: 'amount', operator: 'roughly', value: undefined }],
    });
    const messages = result.issues.map((i) => `${i.field}: ${i.message}`);
    expect(messages).toContainEqual(expect.stringContaining('is not a comparison this engine supports'));
    expect(messages).toContainEqual(expect.stringContaining('needs a value to compare against'));
  });

  it('rejects an unsupported action and a webhook without a URL', () => {
    const result = validateRuleDraft({
      ...validDraft,
      actions: [{ type: 'RUN_SHELL' }, { type: 'WEBHOOK', config: {} }],
    });
    const messages = result.issues.map((i) => i.message);
    expect(messages).toContainEqual(expect.stringContaining('is not an action this engine can run'));
    expect(messages).toContainEqual(expect.stringContaining('needs a webhook URL'));
  });

  it('validates a schedule draft through the same rules the engine uses', () => {
    const result = validateRuleDraft({
      name: 'Weekly digest',
      module: 'deal',
      triggerType: 'schedule',
      triggerConfig: { schedule: { cron: '0 9 * * 1', timezone: 'Europe/London' } },
      conditions: [],
      actions: [{ type: 'SEND_NOTIFICATION', config: {} }],
    });
    expect(result).toEqual({ valid: true, issues: [] });
  });
});
