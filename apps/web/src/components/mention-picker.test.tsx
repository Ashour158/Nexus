import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MentionPicker, mentionedIds } from './mention-picker';

vi.mock('@/hooks/use-users', () => ({useUsers: () => ({data:{data:[
  {id:'peer1',firstName:'Nora',lastName:'Haddad',directoryLabel:'Support',isActive:true},
  {id:'peer2',firstName:'Nora',lastName:'Haddad',directoryLabel:'Sales',isActive:true},
]}})}));

it('shows distinguishable namesakes and resolves a full name to the selected ID only', () => {
  const onChange = vi.fn();
  render(<MentionPicker text="Please help @Nora Haddad" mentions={[]} onChange={onChange}/>);
  fireEvent.click(screen.getByRole('button',{name:/Support/}));
  const [text, mentions] = onChange.mock.calls[0];
  expect(mentionedIds(text, mentions)).toEqual(['peer1']);
  expect(mentionedIds('Please help',mentions)).toEqual([]);
});
