import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SetupTableCard } from '../setup-ui';
import type { ListState } from '@/lib/use-bff';

/**
 * Every state of the shared card must be visually distinct, because the bug
 * being fixed was two states rendering the same thing: "you can't see this"
 * looked exactly like "there is nothing here".
 */
function renderCard(state: ListState, isEmpty = false) {
  return render(
    <SetupTableCard state={state} isEmpty={isEmpty} emptyTitle="No API tokens yet">
      <table>
        <tbody>
          <tr>
            <td>row</td>
          </tr>
        </tbody>
      </table>
    </SetupTableCard>
  );
}

describe('SetupTableCard', () => {
  it('renders rows when ready', () => {
    renderCard('ready');
    expect(screen.getByText('row')).toBeInTheDocument();
    expect(screen.queryByText('No API tokens yet')).not.toBeInTheDocument();
  });

  it('renders the empty copy only for the empty state', () => {
    renderCard('empty', true);
    expect(screen.getByText('No API tokens yet')).toBeInTheDocument();
  });

  it('says permission is the problem on forbidden, and never shows the empty copy', () => {
    renderCard('forbidden');
    expect(screen.getByText("You don't have permission to view this")).toBeInTheDocument();
    expect(screen.queryByText('No API tokens yet')).not.toBeInTheDocument();
    expect(screen.queryByText('row')).not.toBeInTheDocument();
  });

  it('says the service is unreachable on error, not that the list is empty', () => {
    renderCard('error');
    expect(screen.getByText("Couldn't reach this service")).toBeInTheDocument();
    expect(screen.queryByText('No API tokens yet')).not.toBeInTheDocument();
  });

  it('shows a loading indicator while loading', () => {
    renderCard('loading');
    expect(screen.getByText(/Loading/)).toBeInTheDocument();
    expect(screen.queryByText('No API tokens yet')).not.toBeInTheDocument();
  });
});
