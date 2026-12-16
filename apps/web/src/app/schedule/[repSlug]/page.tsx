import { MeetingBookingWidget } from '@/components/calendar/MeetingBookingWidget';

export default function SchedulerPage({ params }: { params: { repSlug: string } }) {
  return <MeetingBookingWidget key={params.repSlug} repUsername={params.repSlug} />;
}
