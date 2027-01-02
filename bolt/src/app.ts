/**
 * Kit Bolt App
 *
 * Persistent Slack bot using Socket Mode — no webhooks, no cold starts,
 * no 60-second timeout. Runs 24/7 on Railway.
 */

import 'dotenv/config'
import http from 'node:http'
import crypto from 'node:crypto'
import { App, Assistant, LogLevel, SocketModeReceiver } from '@slack/bolt'
import { createSlackConnectionHealth } from './slack-connection-health'
import { observeUploadInteraction } from './watchers/upload-review-diagnostics'
import {
  registerMessageHandlers,
  handleConversationalMessage,
  handleStoryboardFileDropFromAssistant,
  isStoryboardScriptFile,
  handleDmShortcut,
} from './handlers/messages'
import { registerCommandHandlers } from './handlers/commands'
import { registerProjectRefreshHandlers } from './handlers/project-refresh'
import { registerNaturalCommandHandlers } from './handlers/natural-commands'
import { registerInteractionHandlers } from './handlers/interactions'
import { registerBrainApprovalHandlers } from './brain/approvals'
import {
  verifyDropboxSignature,
  processDropboxNotification,
  drainDropboxInbox,
  reconcileMissingFrameioProjectLinks,
  reconcileMissingFrameioLatestShares,
  reconcilePendingProjectShares,
} from './watchers/dropbox'
import cron from 'node-cron'
import { studioClosed } from '../../src/lib/time/studio-closure'
import { stampCronAttempt, stampCronSuccess, registerRailwayCronSchedules } from './cron-heartbeat'
import { sweepDailyReminders } from './checkins/reminder-delivery'
import { nudgePendingCheckins } from './checkins/daily-hours'
import { recoverMissedCheckinReplies } from './checkins/reply-recovery'
import { scanMissingTime } from './checkins/missing-time'
import { dispatchAllPendingApprovals } from './brain/approvals'
import { reconcileBehanceDraftSlack, registerArchiveHandlers } from './archive/handlers'
import { registerUploadApprovalHandlers, syncUploadApprovalNotices } from './watchers/upload-approval-handlers'
import { isTypedMessage } from './llm/conversation-context'
import { enqueueArchiveMedia } from '../../src/lib/archive/media-worker'
import { reconcileElevenLabsDraftSlack } from './storyboard/elevenlabs-notify'
import { registerProjectDeletionHandlers } from './project-deletion/handlers'
import { registerOffboardingHandlers } from './offboarding/handlers'

// ─── Boot ──────────────────────────────────────────────────

const slackAppToken = process.env.SLACK_APP_TOKEN
if (!slackAppToken) throw new Error('SLACK_APP_TOKEN must be configured for Socket Mode')
const socketReceiver = new SocketModeReceiver({
  appToken: slackAppToken,
  logLevel: LogLevel.INFO,
})
const socketHealth = createSlackConnectionHealth(() => socketReceiver.client.websocket?.isActive() === true)
socketReceiver.client.on('connected', () => {
  socketHealth.connected()
  console.info('[slack-connection] connected')
})
for (const event of ['connecting', 'reconnecting', 'disconnecting', 'disconnected']) {
  socketReceiver.client.on(event, () => {
    socketHealth.disconnected()
    console.info('[slack-connection]', event)
  })
}
socketReceiver.client.on('interactive', observeUploadInteraction)
const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  receiver: socketReceiver,
  // DEBUG emits complete Slack messages and temporary interaction credentials.
  logLevel: LogLevel.INFO,
})

// ─── Register Assistant ────────────────────────────────────
// "Agents & AI Apps" is enabled in the Slack workspace, so DMs to Kit
// arrive via the Assistant flow rather than plain message events. We
// route those through the same orchestrator as regular messages.

const assistant = new Assistant({
  threadStarted: async ({ event, say }) => {
    // Optional: post a brief greeting when a user opens an Assistant thread.
    // Keep it short so we don't double-greet on the first user message.
    try {
      await say({ text: 'Hey! What can I help with?' })
    } catch {
      /* non-fatal */
    }
  },
  userMessage: async ({ message }) => {
    const m = message as any
    if (m.bot_id) return

    // ── Storyboard file drop in an Assistant thread ────────
    if (
      m.subtype === 'file_share' &&
      Array.isArray(m.files) &&
      m.files.length > 0
    ) {
      const scriptFile = m.files.find(isStoryboardScriptFile)
      if (scriptFile) {
        await handleStoryboardFileDropFromAssistant(app, {
          file: scriptFile,
          channelId: m.channel,
          userId: m.user,
          assistantThreadTs: m.thread_ts,
        })
        return
      }
    }

    if (!isTypedMessage(m)) return

    // One shared dispatcher owns every strict DM shortcut. Both Slack inbound
    // paths call it, so a card trigger cannot ship on only one of them.
    if (
      await handleDmShortcut(app, {
        channelId: m.channel,
        userId: m.user,
        teamId: m.team || '',
        threadTs: m.thread_ts,
        text: (m.text || '').trim(),
        messageTs: m.ts,
      })
    ) return

    // The Assistant userMessage callback always fires inside an
    // Assistant thread, so we always have a thread_ts to reply into.
    await handleConversationalMessage({
      app,
      channelId: m.channel,
      userId: m.user,
      teamId: m.team || '',
      messageText: (m.text || '').trim(),
      messageTs: m.ts,
      threadTs: m.thread_ts || m.ts,
      isDirectMention: false,
      channelType: m.channel_type,
      assistantThreadTs: m.thread_ts,
    })
  },
})

app.assistant(assistant)

// ─── Register Handlers ─────────────────────────────────────

registerMessageHandlers(app)
registerCommandHandlers(app)
registerProjectRefreshHandlers(app)
registerNaturalCommandHandlers(app)
const { runProjectControlRecoverySweep } = registerInteractionHandlers(app)
registerBrainApprovalHandlers(app)
registerArchiveHandlers(app)
registerUploadApprovalHandlers(app)
registerProjectDeletionHandlers(app)
registerOffboardingHandlers(app)
// Publish actual runtime flags/timezone once at startup; timestamp enrollment is
// persistent. Each subsequent attempt/success repairs a missed registration.
void registerRailwayCronSchedules()

// Reconcile studio-machine Behance draft results back into the private
// producer DM. The worker never needs a Slack token.
cron.schedule('* * * * *', () => {
  if (studioClosed()) return
  void stampCronAttempt('behance-elevenlabs-sync')
  // Promise.all (no inner catch): a real infra failure in either reconcile
  // rejects here and skips the success stamp, so the heartbeat can't lie.
  Promise.all([
    reconcileBehanceDraftSlack(app.client),
    reconcileElevenLabsDraftSlack(app.client),
  ])
    .then(() => stampCronSuccess('behance-elevenlabs-sync'))
    .catch((error) => console.error('[behance/elevenlabs-sync]', error?.message))
})

// Imported/synced projects can have Dropbox + Slack links before their
// Frame.io id is known. Reconcile once at boot and hourly thereafter so they
// become fully linked without waiting for a producer to drop a real delivery.
setTimeout(() => {
  reconcileMissingFrameioProjectLinks().catch((err) =>
    console.error('[startup] Frame.io project-link reconcile failed:', err),
  )
}, 5_000)
cron.schedule('23 * * * 1-5', () => {
  void stampCronAttempt('frameio-project-link-reconcile')
  reconcileMissingFrameioProjectLinks()
    .then(() => stampCronSuccess('frameio-project-link-reconcile'))
    .catch((err) => console.error('[cron] Frame.io project-link reconcile failed:', err))
}, { timezone: 'America/Detroit' })

// Existing projects may already contain Frame.io shares from before the
// durable Dropbox share ledger was deployed. Fill only blank Last Share cells
// at boot and daily; current uploads remain immediate and event-driven.
setTimeout(() => {
  reconcileMissingFrameioLatestShares().catch((err) =>
    console.error('[startup] Frame.io Last Share backfill failed:', err),
  )
}, 30_000)
cron.schedule('17 4 * * *', () => {
  reconcileMissingFrameioLatestShares().catch((err) =>
    console.error('[cron] Frame.io Last Share backfill failed:', err),
  )
}, { timezone: 'UTC' })

// Frame.io upload is intentionally not rolled back when Google Sheets or Slack
// has a transient outage. Durable share events are retried at boot and every
// two minutes until Last Share is synced and the producer prompt is delivered.
let projectShareRecoveryRunning = false
const runProjectShareRecovery = () => {
  if (studioClosed() || projectShareRecoveryRunning) return
  projectShareRecoveryRunning = true
  void stampCronAttempt('project-share-recovery')
  reconcilePendingProjectShares(app)
    .then((result) => {
      if (result.scanned || result.failed) console.log('[project-share-recovery]', result)
      return stampCronSuccess('project-share-recovery')
    })
    .catch((err) => console.error('[project-share-recovery] sweep failed:', err))
    .finally(() => { projectShareRecoveryRunning = false })
}
setTimeout(runProjectShareRecovery, 15_000)
cron.schedule('*/2 * * * *', runProjectShareRecovery, { timezone: 'UTC' })

// Dropbox webhooks are only wake-up hints. Polling the stream and draining the
// durable inbox every minute recovers missed webhooks, provider outages, process
// restarts, and rolling deploy overlap without replaying successful events.
let dropboxInboxSweepRunning = false
const runDropboxInboxSweep = () => {
  if (dropboxInboxSweepRunning) return
  dropboxInboxSweepRunning = true
  void stampCronAttempt('dropbox-inbox-sweep')
  processDropboxNotification(app)
    .then(() => drainDropboxInbox(app))
    .then(async (result) => { if (!studioClosed()) await syncUploadApprovalNotices(app); return result })
    .then((result) => {
      if (result.claimed || result.failed) console.log('[dropbox-inbox-sweep]', result)
      return stampCronSuccess('dropbox-inbox-sweep')
    })
    .catch((err) => console.error('[dropbox-inbox-sweep] failed:', err))
    .finally(() => { dropboxInboxSweepRunning = false })
}
setTimeout(runDropboxInboxSweep, 20_000)
cron.schedule('* * * * *', runDropboxInboxSweep, { timezone: 'UTC' })

// ─── Resilience + Diagnostics ──────────────────────────────

let socketStarted = false
let shuttingDown = false
let activeHttpRequests = 0
let httpServer: http.Server | null = null
let recoverySweepRunning = false

async function gracefulShutdown(signal: string, exitCode: number): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  socketStarted = false
  console.log(`[Bolt] ${signal} at uptime ${Math.floor(process.uptime())}s — draining`)
  httpServer?.close()
  const deadline = Date.now() + 25_000
  while (
    Date.now() < deadline &&
    (activeHttpRequests > 0 || dropboxInboxSweepRunning || projectShareRecoveryRunning || recoverySweepRunning)
  ) {
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  try { await app.stop() } catch (error) { console.error('[Bolt] Slack stop failed:', error) }
  process.exit(exitCode)
}

process.on('unhandledRejection', (reason) => {
  console.error('[Bolt] Unhandled rejection:', reason)
  void gracefulShutdown('unhandledRejection', 1)
})
process.on('uncaughtException', (err) => {
  console.error('[Bolt] Uncaught exception:', err)
  void gracefulShutdown('uncaughtException', 1)
})

// Log who's killing us and when
process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM', 0)
})
process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT', 0)
})

// ─── HTTP Server: Health + Dropbox Webhook ─────────────────
// Railway needs us bound to $PORT. The same server hosts:
//   • Any path / method → 200 OK (Railway health pings)
//   • GET  /webhooks/dropbox?challenge=... → echo challenge (one-time verify)
//   • POST /webhooks/dropbox → HMAC-verify and trigger cursor processing
// The webhook handler responds 200 within milliseconds; the cursor pull
// + uploads run after the response has been sent.

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3001

// ─── Slack-connectivity watchdog ───────────────────────────
// Web API authentication and Socket Mode are independent. The SDK owns normal
// socket reconnects. A sustained socket outage drains/restarts the process even
// when auth.test succeeds; no event inactivity or quiet-channel heuristic.
setInterval(() => {
  if (socketHealth.snapshot(shuttingDown).restartRequired) {
    console.error('[slack-connection] unavailable for 120s; draining for restart')
    void gracefulShutdown('socket-unavailable', 1)
  }
}, 10_000).unref()
let consecutiveAuthFailures = 0
let lastAuthOkAt = Date.now()

setInterval(async () => {
  try {
    await app.client.auth.test()
    consecutiveAuthFailures = 0
    lastAuthOkAt = Date.now()
  } catch (err: any) {
    consecutiveAuthFailures++
    console.error(
      `[watchdog] auth.test failed (${consecutiveAuthFailures}/3): ${err?.data?.error || err?.message}`,
    )
    if (consecutiveAuthFailures >= 3) {
      console.error('[watchdog] Slack unreachable for 3 consecutive checks — exiting for restart')
      process.exit(1)
    }
  }
}, 5 * 60 * 1000).unref()

httpServer = http.createServer((req, res) => {
    activeHttpRequests++
    res.once('finish', () => { activeHttpRequests = Math.max(0, activeHttpRequests - 1) })
    const url = req.url || '/'

    // Health probe: 200 only while the Slack connection is verifiably alive.
    if (url.startsWith('/health')) {
      const connection = socketHealth.snapshot(shuttingDown)
      const healthy = socketStarted && connection.connected && !shuttingDown && consecutiveAuthFailures < 3
      res.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: healthy,
          socket_started: socketStarted,
          socket_connected: connection.connected,
          socket_last_connected_at: connection.lastConnectedAt === null ? null : new Date(connection.lastConnectedAt).toISOString(),
          socket_unavailable_ms: connection.unavailableMs,
          draining: shuttingDown,
          last_auth_ok: new Date(lastAuthOkAt).toISOString(),
          consecutive_failures: consecutiveAuthFailures,
          uptime_s: Math.floor(process.uptime()),
        }),
      )
      return
    }

    // Dropbox verification — echo the challenge back as text/plain.
    if (req.method === 'GET' && url.startsWith('/webhooks/dropbox')) {
      const challenge = new URL(url, 'http://localhost').searchParams.get('challenge') || ''
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'X-Content-Type-Options': 'nosniff',
      })
      res.end(challenge)
      return
    }

    // Dropbox notification — HMAC-verify, ACK fast, process async.
    if (req.method === 'POST' && url.startsWith('/webhooks/dropbox')) {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(Buffer.from(c)))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const sig = (req.headers['x-dropbox-signature'] as string) || ''

        if (!verifyDropboxSignature(raw, sig)) {
          console.warn('[Dropbox webhook] signature mismatch — rejecting')
          res.writeHead(403, { 'Content-Type': 'text/plain' })
          res.end('invalid signature')
          return
        }

        // ACK immediately so Dropbox doesn't retry.
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('ok')

        // Fire-and-forget the actual delta pull.
        processDropboxNotification(app).catch((err) => {
          console.error('[Dropbox webhook] processing failed:', err)
        })
      })
      return
    }

    // Private archive-media worker. Vercel's durable archive workflow calls
    // this Railway endpoint for FFmpeg work that cannot safely run inside a
    // short-lived serverless function. It is never a user-facing API.
    if (req.method === 'POST' && url.startsWith('/internal/archive-media')) {
      const expected = process.env.KIT_ARCHIVE_WORKER_SECRET || ''
      const supplied = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      const authorized = expected.length >= 24 && supplied.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
      if (!authorized) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size <= 64 * 1024) chunks.push(Buffer.from(chunk))
      })
      req.on('end', () => {
        if (size > 64 * 1024) {
          res.writeHead(413, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'request_too_large' }))
          return
        }
        let body: any
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'invalid_json' }))
          return
        }
        enqueueArchiveMedia(body)
          .then((result) => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: true, result }))
          })
          .catch((error) => {
            console.error('[archive-media] worker failed:', error.message)
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: error.message }))
          })
      })
      return
    }

    // Fallback: Railway health pings + anything else.
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('Kit OK')
  })
httpServer.listen(PORT, () => {
    console.log(`   Health + webhook server: listening on :${PORT}`)
  })

// ─── Cron: daily hours reminder ────────────────────────────
// HOURLY sweep: each person is delivered their reminder at/after 5pm in THEIR
// timezone (Slack profile — the team spans Pacific/Central/Eastern), on their
// own workday calendar, with bounded catch-up to a cutoff. Each (staff, local
// workday) is a durable claimed occurrence (daily_hours_reminders), so a missed
// tick, a Railway restart, a transient Slack failure, or a travel-timezone
// transition no longer permanently loses the reminder — the next in-window
// sweep recovers it, and reconciliation prevents duplicates. Delivery lands in
// Kit's direct-message conversation with the recipient. CHECKIN_TIMEZONE remains
// the studio default for anyone without a Slack tz. Runs hourly and is
// idempotent, so frequent ticks are safe.

const CHECKIN_TZ = process.env.CHECKIN_TIMEZONE || 'America/Los_Angeles'

cron.schedule(
  '0 * * * 1-5',
  () => {
    if (studioClosed()) return
    void stampCronAttempt('daily-hours-reminder')
    sweepDailyReminders(app)
      .then(() => stampCronSuccess('daily-hours-reminder'))
      .catch((err) => console.error('[cron] daily-hours-reminder sweep failed:', err))
  },
  { timezone: 'America/Detroit' },
)

// Slack can retain a private-channel reply without delivering the corresponding
// message.groups event to Socket Mode. Poll only recent open hours check-ins and
// pass any missed reply through the same CAS-protected parser as the live event
// path. One-minute cadence keeps the fallback responsive without broad channel
// scanning; concurrent live delivery is safe because only one claim can win.
cron.schedule('* * * * *', () => {
  if (studioClosed()) return
  void stampCronAttempt('missed-checkin-reply-recovery')
  recoverMissedCheckinReplies(app)
    .then(() => stampCronSuccess('missed-checkin-reply-recovery'))
    .catch((err) => console.error('[cron] missed hours reply recovery failed:', err))
})

// ─── Cron: pending check-in reminder ───────────────────────
// 9am local Mon–Fri — one reminder per unfinished check-in: never replied, or
// a confirmation card never clicked. The nudge function existed but had no
// schedule, so nothing chased an unconfirmed card and reported-but-unlogged
// hours accumulated silently (the missing-time monitor misses them because it
// only reports 3+ CONSECUTIVE missing days, and these are scattered singles).
// Morning, not evening, per the operator's no-after-hours direction. Capped at
// one nudge per check-in, so re-running is safe.

cron.schedule(
  '0 9 * * 1-5',
  () => {
    if (studioClosed()) return
    void stampCronAttempt('pending-checkin-nudge')
    nudgePendingCheckins(app)
      .then(() => stampCronSuccess('pending-checkin-nudge'))
      .catch((err) => console.error('[cron] pending-checkin nudge failed:', err))
  },
  { timezone: CHECKIN_TZ },
)

// ─── Cron: missing-time monitor ────────────────────────────
// 9am local Mon–Fri — flag any in-house creative who's gone N working days
// (HOURS_MISSING_THRESHOLD_DAYS, default 3) with zero logged Harvest time.
// Flags deliver privately to each active producer/CD's personal Kit
// channel. Alerts once per streak.

cron.schedule(
  '0 9 * * 1-5',
  () => {
    if (studioClosed()) return
    void stampCronAttempt('missing-time-scan')
    scanMissingTime(app)
      .then(() => stampCronSuccess('missing-time-scan'))
      .catch((err) => console.error('[cron] missing-time scan failed:', err))
  },
  { timezone: CHECKIN_TZ },
)

// ─── Cron: brain scavenger DM dispatch ─────────────────────
// The Inngest cron (brainScavengerScan) populates the pending queue
// daily at 7am UTC. This dispatch runs HOURLY: each candidate is DM'd
// once (dm_sent_at stamp, weekly re-remind), so frequent runs are safe
// — and a scan that finishes late no longer silently misses a whole
// day's dispatch window. Gated on KIT_BRAIN_SCAVENGER_ENABLED so it
// stays off until the operator activates the scavenger.

cron.schedule(
  '15 * * * 1-5',
  () => {
    if (studioClosed() || process.env.KIT_BRAIN_SCAVENGER_ENABLED !== 'true') return
    const workspaceId = process.env.KIT_DEFAULT_WORKSPACE_ID
    if (!workspaceId) return
    dispatchAllPendingApprovals({ app, workspaceId })
      .then((res) => console.log('[cron] brain-scavenger-dispatch:', res))
      .catch((err) => console.error('[cron] brain-scavenger-dispatch failed:', err))
  },
  { timezone: 'America/Detroit' },
)

// ─── Cron: AE render-farm completion notifier ──────────────
// The Deadline relay / worker fleet only write render status to Supabase;
// this announces terminal states (complete/failed) in the render's Slack
// channel. Idempotent via slack_notified_status, so every-minute is safe.

cron.schedule(
  '* * * * *',
  () => {
    if (studioClosed()) return
    void stampCronAttempt('ae-render-notify')
    import('../../src/lib/delivery/ae-notify')
      .then(({ notifyAeRenderCompletions }) => notifyAeRenderCompletions(app.client))
      .then((res) => {
        if (res.announced > 0) console.log('[cron] ae-render-notify:', res)
        return stampCronSuccess('ae-render-notify')
      })
      .catch((err) => console.error('[cron] ae-render-notify failed:', err))
  },
  { timezone: 'UTC' },
)

// ─── Cron: weekly timesheet meme ───────────────────────────
// Friday 9am local — a meme about filling out timesheets, posted to the
// full-team channel with an @channel mention. A different template each week.
// Requires KIT_TEAM_CHANNEL_ID; IMGFLIP_USERNAME/PASSWORD enable rendered
// images (otherwise a text meme is posted).

cron.schedule(
  '0 9 * * 5',
  () => {
    if (studioClosed() || !process.env.KIT_TEAM_CHANNEL_ID) return
    import('./memes/timesheet-meme')
      .then(async ({ postWeeklyTimesheetMeme, weekIndexFromMs }) => {
        const { cultureIsActive } = await import('./culture/runner')
        if (await cultureIsActive(app)) return { managedBy: 'Culture Center' }
        return postWeeklyTimesheetMeme(app, weekIndexFromMs(Date.now()))
      })
      .then((res) => console.log('[cron] timesheet-meme:', res))
      .catch((err) => console.error('[cron] timesheet-meme failed:', err))
  },
  { timezone: CHECKIN_TZ },
)

// ─── Cron: Project Control recovery sweep ──────────────────
// Every 5 minutes — completes work stranded by a crash: nonterminal creation
// requests whose lease expired, and bindings that never reached 'connected'
// (which the Vercel/Inngest sync deliberately ignores). Railway-owned because
// Railway owns creation. Everything it calls is idempotent, so frequent runs
// are safe. Inert unless PROJECT_CONTROL_CREATION_ENABLED (checked inside the
// sweep) and a workbook are configured. A simple in-process guard prevents an
// overlong sweep from overlapping itself.
cron.schedule(
  '*/5 * * * *',
  () => {
    // Always run the sweep: update-ripple recovery is INDEPENDENT of the create
    // feature flag (the update flow runs regardless), and the sweep internally
    // gates create-recovery behind PROJECT_CONTROL_CREATION_ENABLED / workbook
    // config after doing update recovery.
    if (studioClosed() || recoverySweepRunning) return
    recoverySweepRunning = true
    void stampCronAttempt('project-control-recovery')
    Promise.resolve(runProjectControlRecoverySweep())
      .then((res) => {
        const r = res as any
        if (r && (r.ran !== false || r.updatesRecovered)) console.log('[cron] project-control-recovery:', res)
        return stampCronSuccess('project-control-recovery')
      })
      .catch((err) => console.error('[cron] project-control-recovery failed:', err))
      .finally(() => { recoverySweepRunning = false })
  },
  { timezone: 'UTC' },
)

// ─── Cron: daily celebrations ──────────────────────────────
// 9am local — birthday memes for anyone whose day it is, a holiday meme on
// studio holidays, and any scheduled occasions due today. Posts to the
// full-team channel via the shared meme engine. Requires KIT_TEAM_CHANNEL_ID.

cron.schedule(
  '0 9 * * 1-5',
  () => {
    if (studioClosed() || !process.env.KIT_TEAM_CHANNEL_ID) return
    void stampCronAttempt('daily-celebrations')
    import('./celebrations/celebrations')
      .then(({ runDailyCelebrations }) => runDailyCelebrations(app))
      .then((res) => {
        console.log('[cron] celebrations:', res)
        return stampCronSuccess('daily-celebrations')
      })
      .catch((err) => console.error('[cron] celebrations failed:', err))
  },
  { timezone: CHECKIN_TZ },
)

// ─── Start ─────────────────────────────────────────────────
// Culture Center takes over legacy schedules only after its persisted cutoff.
// This is the sole scheduled owner; the web dashboard only edits configuration.
let cultureTickRunning = false
cron.schedule('* * * * 1-5', async () => {
  if (studioClosed() || cultureTickRunning) return
  cultureTickRunning = true
  try {
    const { runCultureTick } = await import('./culture/runner')
    await runCultureTick(app)
  } catch { console.warn('[culture] tick could not complete; inspect Culture Center') }
  finally { cultureTickRunning = false }
}, { timezone: CHECKIN_TZ })

;(async () => {
  // Restore mid-conversation context persisted before the last restart so a
  // deploy doesn't wipe pending clarifications. Best-effort, never blocks boot.
  const { restoreConversationMemory } = await import('./llm/memory')
  await restoreConversationMemory()

  await app.start()
  socketStarted = true
  console.log('⚡ Kit is online (Socket Mode)')
  console.log('   Slack credentials configured:', Boolean(process.env.SLACK_BOT_TOKEN && process.env.SLACK_APP_TOKEN))
  console.log(`   Anthropic key: ${process.env.ANTHROPIC_API_KEY ? 'set' : 'MISSING'}`)
  console.log(`   Cron timezone: ${CHECKIN_TZ}`)

  // Legacy cutover is complete. Never re-run an old-workbook migration on a
  // production restart because stale environment flags were left configured.
  // Historical migration code is retained for explicit operator tooling only.
})()
