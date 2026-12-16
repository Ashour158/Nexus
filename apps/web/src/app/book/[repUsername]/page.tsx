import { MeetingBookingWidget } from '@/components/calendar/MeetingBookingWidget';

export default async function PublicBookingPage({ params: pendingParams }: { params: Promise<{ repUsername: string }> }) {
  const params = await pendingParams;
  return (
    <main className="mx-auto max-w-3xl p-6">
      <MeetingBookingWidget key={params.repUsername} repUsername={params.repUsername} />
    </main>
  );
}
