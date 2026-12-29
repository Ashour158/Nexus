import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ParticipantPicker, participantList, validParticipants } from './ParticipantPicker';

vi.mock('@/hooks/use-users', () => ({
  useUsers: () => ({data:{data:['Sam','Alex','Pat'].map(firstName => ({
    id:firstName, firstName, lastName:'Doe', isActive:firstName!=='Pat',
    email:firstName+'@example.org', roles:[{name:'Sales'}],
  }))}}),
}));
vi.mock('@/hooks/use-contacts', () => ({
  useContacts: () => ({data:{data:[{id:'buyer', firstName:'Kai', lastName:'Lee', email:'buyer@example.org'}]}}),
}));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select:(s:{hasPermission:()=>boolean})=>boolean) => select({hasPermission:()=>true}),
}));
afterEach(cleanup);

function Host() {
  const [value,change]=useState('sam@example.org');
  return <ParticipantPicker value={value} change={change}/>;
}

it('expands active group members and adds contacts without duplicate attendees', () => {
  render(<Host/>);
  fireEvent.change(screen.getByLabelText(/Role group/), {target:{value:'Sales'}});
  fireEvent.change(screen.getByLabelText(/Invite a contact/), {target:{value:'buyer@example.org'}});
  expect((screen.getByPlaceholderText('Attendees') as HTMLTextAreaElement).value)
    .toBe('sam@example.org, alex@example.org, buyer@example.org');
});

it('supports pasted lists and rejects malformed or oversized invitations', () => {
  expect(participantList(' A@x.org; a@x.org, B@y.org')).toEqual(['a@x.org','b@y.org']);
  expect(validParticipants(['a@'])).toBe(false);
  expect(validParticipants(Array.from({length:501},(_,i)=>i+'@x.org'))).toBe(false);
});
