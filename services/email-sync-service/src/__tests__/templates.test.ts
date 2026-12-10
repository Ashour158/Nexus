import { describe, expect, it } from 'vitest';
import { MAILBOX_USER, makeTestApp } from '../test/helpers.js';
import { extractVariables, renderTemplate } from '../services/template.service.js';

describe('email templates', () => {
  it('extracts variables and reports missing ones instead of sending blanks', () => {
    const vars = extractVariables('Following up, {{firstName}}', 'Hi {{ firstName }}, about {{dealName}}. {{firstName}}');
    expect(vars).toEqual(['dealName', 'firstName']);

    const rendered = renderTemplate({ subject: 'Hi {{firstName}}', body: 'About {{dealName}}' }, { firstName: 'Dana' });
    expect(rendered.subject).toBe('Hi Dana');
    expect(rendered.body).toBe('About ');
    expect(rendered.missing).toEqual(['dealName']);
  });

  it('creates, renders, updates and deletes a template through the API', async () => {
    const ctx = await makeTestApp();

    const created = await ctx.app.inject({
      method: 'POST',
      url: '/templates',
      headers: ctx.auth,
      payload: {
        name: 'renewal-followup',
        subject: 'Renewal for {{accountName}}',
        body: 'Hi {{firstName}}, following up on the {{accountName}} renewal.',
        category: 'renewals',
      },
    });
    expect(created.statusCode).toBe(201);
    const template = created.json();
    expect(template.variables).toEqual(['accountName', 'firstName']);

    const duplicate = await ctx.app.inject({
      method: 'POST',
      url: '/templates',
      headers: ctx.auth,
      payload: { name: 'renewal-followup', subject: 'x', body: 'y' },
    });
    expect(duplicate.statusCode).toBe(409);

    const rendered = await ctx.app.inject({
      method: 'POST',
      url: `/templates/${template.id}/render`,
      headers: ctx.auth,
      payload: { variables: { accountName: 'Acme', firstName: 'Dana' } },
    });
    expect(rendered.json().subject).toBe('Renewal for Acme');
    expect(rendered.json().missing).toEqual([]);

    const updated = await ctx.app.inject({
      method: 'PATCH',
      url: `/templates/${template.id}`,
      headers: ctx.auth,
      payload: { body: 'Hi {{firstName}}, your renewal is due {{dueDate}}.' },
    });
    // The subject still references {{accountName}}, so it stays in the variable list.
    expect(updated.json().variables).toEqual(['accountName', 'dueDate', 'firstName']);

    const list = await ctx.app.inject({ method: 'GET', url: '/templates?category=renewals', headers: ctx.auth });
    expect(list.json()).toHaveLength(1);

    const removed = await ctx.app.inject({ method: 'DELETE', url: `/templates/${template.id}`, headers: ctx.auth });
    expect(removed.statusCode).toBe(200);
    const gone = await ctx.app.inject({ method: 'GET', url: `/templates/${template.id}`, headers: ctx.auth });
    expect(gone.statusCode).toBe(404);

    await ctx.close();
  });

  it('sends a rendered template and refuses to send with a variable missing', async () => {
    const ctx = await makeTestApp();
    const template = (
      await ctx.app.inject({
        method: 'POST',
        url: '/templates',
        headers: ctx.auth,
        payload: { name: 'intro', subject: 'Hello {{firstName}}', body: 'Hi {{firstName}}, thanks for the call.' },
      })
    ).json();

    const ok = await ctx.app.inject({
      method: 'POST',
      url: '/messages/send',
      headers: ctx.auth,
      payload: { userId: MAILBOX_USER, to: 'dana@client.test', templateId: template.id, variables: { firstName: 'Dana' } },
    });
    expect(ok.statusCode).toBe(200);
    expect(ctx.mail.sent).toHaveLength(1);
    expect(ctx.mail.sent[0].subject).toBe('Hello Dana');
    expect(ctx.mail.sent[0].body).toBe('Hi Dana, thanks for the call.');

    const blocked = await ctx.app.inject({
      method: 'POST',
      url: '/messages/send',
      headers: ctx.auth,
      payload: { userId: MAILBOX_USER, to: 'dana@client.test', templateId: template.id, variables: {} },
    });
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json().error.code).toBe('TEMPLATE_VARIABLES_MISSING');
    expect(ctx.mail.sent).toHaveLength(1);

    await ctx.close();
  });
});
