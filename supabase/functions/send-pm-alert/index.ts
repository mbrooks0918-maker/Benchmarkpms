// Sends a web-push alert between the owner and the PM(s) on a project.
// Role-aware: an owner alerts the job's assigned PM(s); a PM (or any
// non-owner) alerts the org's owner(s). Caller must be authenticated
// (verify_jwt is on); the author is never notified of their own alert.
import { createClient } from 'npm:@supabase/supabase-js@2'
import webpush from 'npm:web-push@3.6.7'

// Public VAPID key (matches src/lib/push.ts). Private key is the secret.
const VAPID_PUBLIC =
  'BGZzDXlsGon2q4xGsbiDnltrQyHub32o2UE63nnc67MBU8vVdvQa_MCi8826rFvDrJil5x78ty-NRm2m_VHgWOE'
const VAPID_PRIVATE = Deno.env.get('VAPID_PRIVATE_KEY') ?? ''

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  })
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  if (!VAPID_PRIVATE) {
    return json({ error: 'Server not configured: VAPID_PRIVATE_KEY missing' }, 500)
  }

  // VAPID "subject" is just a contact URL for the push service — not email.
  // Set per-request so a missing/invalid key can't crash function boot.
  try {
    webpush.setVapidDetails(
      'https://benchmarkpmspro.vercel.app',
      VAPID_PUBLIC,
      VAPID_PRIVATE,
    )
  } catch (e) {
    return json(
      { error: 'Invalid VAPID_PRIVATE_KEY: ' + String((e as Error)?.message ?? e) },
      500,
    )
  }

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE)

  // Identify the caller from their JWT so we can exclude them as a recipient.
  const jwt = (req.headers.get('Authorization') ?? '').replace('Bearer ', '')
  const { data: userData, error: userErr } = await admin.auth.getUser(jwt)
  if (userErr || !userData?.user) return json({ error: 'Not authenticated' }, 401)
  const callerId = userData.user.id

  let payloadIn: { projectId?: string; progressUpdateId?: string }
  try {
    payloadIn = await req.json()
  } catch {
    return json({ error: 'Invalid JSON body' }, 400)
  }
  const progressUpdateId = payloadIn.progressUpdateId
  if (!progressUpdateId) {
    return json({ error: 'Missing progressUpdateId' }, 400)
  }

  // The note IS the alert: the push body and the inbox row always come from the
  // saved note, so a notification can never contain text that isn't a real note.
  const { data: note } = await admin
    .from('progress_updates')
    .select('id, project_id, phase_id, benchmark_id, note')
    .eq('id', progressUpdateId)
    .single()
  if (!note) return json({ error: 'Note not found' }, 404)
  const projectId = note.project_id as string
  const message = (note.note ?? '').trim()
  if (!message) return json({ error: 'Note has no text to send' }, 400)

  // Project name (for the title) and org (to resolve owners).
  const { data: proj } = await admin
    .from('projects')
    .select('name, org_id')
    .eq('id', projectId)
    .single()
  const projectName = proj?.name ?? 'Project update'
  const orgId = proj?.org_id ?? null

  // Resolve phase / task names into a human label ("Framing › Rough-in",
  // "Framing", or "General") for the inbox row, and the sender's name.
  let phaseName: string | null = null
  let benchName: string | null = null
  if (note.phase_id) {
    const { data: ph } = await admin
      .from('phases')
      .select('name')
      .eq('id', note.phase_id)
      .single()
    phaseName = (ph?.name as string | null) ?? null
  }
  if (note.benchmark_id) {
    const { data: bm } = await admin
      .from('benchmarks')
      .select('name, phase_id')
      .eq('id', note.benchmark_id)
      .single()
    benchName = (bm?.name as string | null) ?? null
    if (!phaseName && bm?.phase_id) {
      const { data: ph2 } = await admin
        .from('phases')
        .select('name')
        .eq('id', bm.phase_id)
        .single()
      phaseName = (ph2?.name as string | null) ?? null
    }
  }
  const locationLabel = benchName
    ? `${phaseName ?? 'Phase'} › ${benchName}`
    : phaseName ?? 'General'

  const { data: senderProfile } = await admin
    .from('profiles')
    .select('full_name')
    .eq('id', callerId)
    .single()
  const senderName = (senderProfile?.full_name as string | null) ?? null

  // Who is the caller in this org? Owners alert the assigned PMs; everyone
  // else (PMs) alerts the org's owners.
  const { data: member } = await admin
    .from('org_members')
    .select('role')
    .eq('user_id', callerId)
    .eq('org_id', orgId)
    .maybeSingle()
  const callerIsOwner = member?.role === 'owner'

  let recipientIds: string[] = []
  if (callerIsOwner) {
    const { data: assigns } = await admin
      .from('project_assignments')
      .select('user_id')
      .eq('project_id', projectId)
    recipientIds = (assigns ?? []).map((a) => a.user_id as string)
  } else {
    const { data: owners } = await admin
      .from('org_members')
      .select('user_id')
      .eq('org_id', orgId)
      .eq('role', 'owner')
    recipientIds = (owners ?? []).map((o) => o.user_id as string)
  }

  const targetIds = [...new Set(recipientIds)].filter(
    (id) => id && id !== callerId,
  )
  if (targetIds.length === 0) {
    return json({
      sent: 0,
      reason: callerIsOwner
        ? 'No assigned PM to alert on this job.'
        : 'No owner to alert.',
    })
  }

  // Always record an inbox row per recipient — so the alert is findable in the
  // app's bell even if the recipient hasn't enabled push on a device yet.
  const inboxRows = targetIds.map((rid) => ({
    recipient_id: rid,
    sender_id: callerId,
    sender_name: senderName,
    project_id: projectId,
    project_name: projectName,
    phase_id: note.phase_id,
    benchmark_id: note.benchmark_id,
    location_label: locationLabel,
    progress_update_id: note.id,
    message,
  }))
  await admin.from('pm_alerts').insert(inboxRows)

  const { data: subs } = await admin
    .from('push_subscriptions')
    .select('endpoint, p256dh, auth')
    .in('user_id', targetIds)

  // Deep-link straight to the note; the SPA reads ?note=<id> to expand/scroll.
  // Per-note tag so distinct notes don't collapse into one notification.
  const body = message.length > 160 ? message.slice(0, 157) + '…' : message
  const notification = JSON.stringify({
    title: projectName,
    body,
    url: `/project/${projectId}?note=${note.id}`,
    tag: `note-${note.id}`,
  })

  let sent = 0
  const expired: string[] = []
  await Promise.all(
    (subs ?? []).map(async (s) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          notification,
        )
        sent++
      } catch (err) {
        const code = (err as { statusCode?: number })?.statusCode
        if (code === 404 || code === 410) expired.push(s.endpoint)
      }
    }),
  )

  // Drop dead subscriptions so they don't linger.
  if (expired.length > 0) {
    await admin.from('push_subscriptions').delete().in('endpoint', expired)
  }

  // The alert is saved to the inbox regardless; `sent` counts push devices.
  if (sent === 0) {
    return json({
      sent: 0,
      reason: callerIsOwner
        ? 'Saved to the PM’s inbox — they haven’t enabled phone alerts yet.'
        : 'Saved to the owner’s inbox — they haven’t enabled phone alerts yet.',
    })
  }
  return json({ sent })
})
