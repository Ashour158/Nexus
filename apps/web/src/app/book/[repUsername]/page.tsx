import { MeetingBookingWidget } from '@/components/calendar/MeetingBookingWidget';

export default function PublicBookingPage({ params }: { params: { repUsername: string } }) {
  return <MeetingBookingWidget key={params.repUsername} repUsername={params.repUsername} />;
}
