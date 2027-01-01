import type { HealthDiff } from './diff'

/** A blind monitor is not evidence of stopped jobs. Mixed incidents retain
 * separate monitoring and genuine-job headings. */
export function healthAlertText(diff: HealthDiff): string {
  const monitoring = diff.downed.filter(r => r.unknown || ['cron:telemetry', 'cron:configuration'].includes(r.key))
  const failures = diff.downed.filter(r => !monitoring.includes(r))
  const lines: string[] = []
  const why = (detail?: string) => (detail ? ` (${detail})` : '')
  for (const r of failures) lines.push(`:red_circle: *${r.label}* stopped working${why(r.detail)}.`)
  for (const r of monitoring) lines.push(`:warning: I can’t check *${r.label}* right now${why(r.detail)}. It may be fine.`)
  for (const r of diff.recovered) lines.push(`:large_green_circle: *${r.label}* recovered.`)
  return lines.join('\n')
}
