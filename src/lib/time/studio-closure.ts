// One-off studio shutdown. Both boundaries are midnight America/Detroit
// (EST). Not an annual holiday or an operator switch requiring a restart.
export const CLOSED_FROM = '2026-12-24'
export const REOPEN_ON = '2027-01-04'
const start = Date.parse(CLOSED_FROM + 'T00:00:00-05:00')
export const REOPEN_MS = Date.parse(REOPEN_ON + 'T00:00:00-05:00')

export function studioClosed(now = Date.now()): boolean {
  return now >= start && now < REOPEN_MS
}

// Use the work date, not the time we happen to run a missing-hours scan.
export function closedWorkDate(day: string): boolean {
  return day >= CLOSED_FROM && day < REOPEN_ON
}

// These jobs stop before taking leases. Other checks, project sync and
// Dropbox intake keep running. Do not manufacture successful heartbeats.
export const quietCrons = new Set([
  'daily-hours-reminder', 'pending-checkin-nudge', 'missing-time-scan',
  'missed-checkin-reply-recovery', 'daily-celebrations', 'project-share-recovery',
  'behance-elevenlabs-sync', 'ae-render-notify', 'project-control-recovery',
  'delivery-dropbox-scan', 'delivery-specs-scan', 'pre-meeting-scan',
  'health-daily-digest',
])
