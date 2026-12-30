import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { WorkflowPreview } from './workflow-preview';
import { deliveryNodes, WorkflowFields } from './workflow-fields';

const role = vi.hoisted(()=>({advanced:true}));
vi.mock('@/stores/auth.store',()=>({
  useAuthStore:(select:(s:unknown)=>unknown)=>select({hasPermission:(key:string)=>key==='workflows:execute'||role.advanced}),
}));

const post = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ apiClients: { workflow: { post } } }));

describe('Saved workflow preview', () => {
  it('rejects invalid samples locally and shows the server stop reason even for empty traces', async () => {
    role.advanced=true;
    post.mockReset().mockResolvedValueOnce({ steps: [], reason: 'Trigger filters did not match.' });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WorkflowPreview id="flow" name="Qualify" />
      </QueryClientProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    fireEvent.click(screen.getByText('Developer tools'));
    const sample = screen.getByRole('textbox', { name: 'Sample input (JSON)' });
    const submit = screen.getByRole('button', { name: 'Preview path' });
    fireEvent.change(sample, { target: { value: '[]' } });
    fireEvent.click(submit);
    expect(await screen.findByRole('alert')).toHaveTextContent('Use a JSON object');
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(sample, { target: { value: '{"amount":42}' } });
    fireEvent.click(submit);
    expect(await screen.findByRole('status')).toHaveTextContent('Trigger filters did not match.');
    expect(post).toHaveBeenCalledWith('/workflows/flow/test-run', { payload: { amount: 42 } });
    fireEvent.change(sample, { target: { value: '{}' } });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

it('lets an operator simulate numeric and boolean fields without exposing developer controls',async()=>{
  role.advanced=false;
  post.mockReset().mockResolvedValue({steps:[{nodeId:'internal-9',type:'SEND_EMAIL',detail:'Welcome'}],reason:'Ready'});
  render(<QueryClientProvider client={new QueryClient()}><WorkflowPreview id="flow" name="Offer"/></QueryClientProvider>);
  fireEvent.click(screen.getByText('Preview'));
  expect(screen.queryByText('Developer tools')).toBeNull();
  expect(screen.queryByLabelText(/JSON/)).toBeNull();
  fireEvent.change(screen.getByLabelText('Amount'),{target:{value:'42.25'}});
  fireEvent.change(screen.getByLabelText('Deal name'),{target:{value:'Station'}});
  fireEvent.change(screen.getByLabelText('Field name'),{target:{value:'amount'}});
  expect(screen.getByText('Add field')).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Field name'),{target:{value:'qualified'}});
  fireEvent.change(screen.getByLabelText('Value type'),{target:{value:'boolean'}});
  fireEvent.click(screen.getByText('Add field'));
  fireEvent.change(screen.getByLabelText('Qualified'),{target:{value:'true'}});
  fireEvent.click(screen.getByText('Preview path'));
  expect(await screen.findByText('Ready')).toBeTruthy();
  expect(screen.queryByText(/internal-9/)).toBeNull();
  expect(post).toHaveBeenCalledWith('/workflows/flow/test-run',{payload:{dealName:'Station',amount:42.25,qualified:true}});
  fireEvent.click(screen.getByLabelText('Remove Qualified'));
  expect(screen.queryByText('Ready')).toBeNull();
});

it('preserves nested webhook data while editing a simple field',()=>{
  role.advanced=false;
  const change=vi.fn();
  render(<WorkflowFields legend="Fields to send" rawLabel="JSON Payload" value='{"name":"Initial","detail":{"label":"Test"}}' change={change}/>);
  expect(screen.queryByText(/JSON/)).toBeNull();
  fireEvent.change(screen.getByLabelText('Name'),{target:{value:'New'}});
  expect(JSON.parse(change.mock.calls[0][0])).toEqual({name:'New',detail:{label:'Test'}});
});

it('serializes structured webhook fields once and leaves custom text and email unchanged',()=>{
  const hook={type:'WEBHOOK',config:{body:'{"amount":123.45}',headers:'{}'}};
  const text={type:'WEBHOOK',config:{body:'Plain text'}};
  const email={...hook,type:'EMAIL'};
  const sent=deliveryNodes([hook,text,email]);
  expect(sent[0].config).toEqual({body:{amount:123.45},headers:{}});
  expect(sent[1]).toEqual(text);
  expect(sent[2]).toEqual(email);
  expect(hook.config.body).toBe('{"amount":123.45}');
});
