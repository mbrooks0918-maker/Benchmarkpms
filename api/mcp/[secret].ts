// Remote MCP server for Benchmark (JABRO) data — Streamable HTTP via mcp-handler.
// Secret-protected (path segment == MCP_SECRET), scoped to a single org
// (MCP_ORG_ID), service-role DB access, every create/update audited, no deletes.
import { createMcpHandler } from 'mcp-handler'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'

export const config = { maxDuration: 30 }

const SUPABASE_URL = 'https://ukrqgzpsoytafxafsoek.supabase.co'
const SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
const ORG_ID = process.env.MCP_ORG_ID ?? ''
const MCP_SECRET = process.env.MCP_SECRET ?? ''

// Lazy service-role client (constructed only after env is validated per request).
let _db: SupabaseClient | null = null
function db(): SupabaseClient {
  if (!_db) {
    _db = createClient(SUPABASE_URL, SERVICE_ROLE, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  }
  return _db
}

class NotFound extends Error {}

// ── Org guard ──────────────────────────────────────────────────────────────
// Every project-scoped read/write funnels through a project confirmed to belong
// to ORG_ID. A row from another org is reported as "not found" — never returned.
async function assertProject(projectId: string): Promise<Record<string, unknown>> {
  const { data, error } = await db()
    .from('projects')
    .select('*')
    .eq('id', projectId)
    .eq('org_id', ORG_ID)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) throw new NotFound(`Project ${projectId} not found in this org`)
  return data as Record<string, unknown>
}

async function projectIdOfPhase(phaseId: string): Promise<string> {
  const { data, error } = await db()
    .from('phases')
    .select('project_id')
    .eq('id', phaseId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) throw new NotFound(`Phase ${phaseId} not found`)
  return (data as { project_id: string }).project_id
}

async function projectIdOfBenchmark(benchmarkId: string): Promise<string> {
  const { data, error } = await db()
    .from('benchmarks')
    .select('phase_id')
    .eq('id', benchmarkId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) throw new NotFound(`Benchmark ${benchmarkId} not found`)
  return projectIdOfPhase((data as { phase_id: string }).phase_id)
}

// Generic: assert a project-scoped row belongs to the org via its project_id.
async function assertRowInOrg(table: string, id: string): Promise<Record<string, unknown>> {
  const { data, error } = await db().from(table).select('*').eq('id', id).maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) throw new NotFound(`${table} ${id} not found`)
  await assertProject((data as { project_id: string }).project_id)
  return data as Record<string, unknown>
}

async function audit(
  action: 'create' | 'update',
  table: string,
  rowId: string | null,
  before: unknown,
  after: unknown,
): Promise<void> {
  await db()
    .from('mcp_audit')
    .insert({ action, table_name: table, row_id: rowId, before, after })
}

// ── Acting as the org owner ──────────────────────────────────────────────────
// The app authors notes as the logged-in user and resolves alert recipients from
// the caller's role. Claude Duet acts for this org's owner, so MCP-authored notes
// are attributed to the owner, and alerts are sent as the owner (→ assigned PMs).
let _ownerId: string | null | undefined
async function ownerUserId(): Promise<string | null> {
  if (_ownerId !== undefined) return _ownerId
  const { data } = await db()
    .from('org_members')
    .select('user_id')
    .eq('org_id', ORG_ID)
    .eq('role', 'owner')
    .limit(1)
    .maybeSingle()
  _ownerId = (data as { user_id: string } | null)?.user_id ?? null
  return _ownerId
}

// Invoke the app's send-pm-alert edge function exactly as the "Alert PM" button
// does — body { projectId, progressUpdateId }. The function derives the push
// text from the saved note itself. verify_jwt is on and the function reads the
// caller from their JWT, so we mint a short-lived owner session (never exposed to
// the client) and call with it. Owner → the project's assigned PM(s).
async function sendPmAlert(
  projectId: string,
  progressUpdateId: string,
): Promise<{ sent: number; reason?: string }> {
  const owner = await ownerUserId()
  if (!owner) throw new Error('No owner found for this org to send as.')
  // Isolated client so minting a session never disturbs the service-role db().
  const authClient = createClient(SUPABASE_URL, SERVICE_ROLE, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data: u, error: uErr } = await authClient.auth.admin.getUserById(owner)
  if (uErr) throw new Error(uErr.message)
  const email = u.user?.email
  if (!email) throw new Error('Owner has no email to authenticate as.')
  const { data: link, error: lErr } = await authClient.auth.admin.generateLink({
    type: 'magiclink',
    email,
  })
  if (lErr) throw new Error(lErr.message)
  const tokenHash = link.properties?.hashed_token
  if (!tokenHash) throw new Error('Could not generate an owner session.')
  const { data: sess, error: vErr } = await authClient.auth.verifyOtp({
    token_hash: tokenHash,
    type: 'magiclink',
  })
  if (vErr) throw new Error(vErr.message)
  const accessToken = sess.session?.access_token
  if (!accessToken) throw new Error('Could not obtain an owner session token.')
  const res = await fetch(`${SUPABASE_URL}/functions/v1/send-pm-alert`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SERVICE_ROLE,
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ projectId, progressUpdateId }),
  })
  const out = (await res.json().catch(() => ({}))) as {
    sent?: number
    reason?: string
    error?: string
  }
  if (!res.ok) throw new Error(out.error ?? `send-pm-alert failed (HTTP ${res.status})`)
  return { sent: out.sent ?? 0, reason: out.reason }
}

// ── Result + field helpers ───────────────────────────────────────────────────
function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] }
}
function fail(msg: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${msg}` }], isError: true }
}
async function run(fn: () => Promise<unknown>) {
  try {
    return ok(await fn())
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
}
/** Keep only keys whose value was actually provided (not undefined). */
function defined<T extends Record<string, unknown>>(o: T): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v
  return out
}

// ── Writable field schemas (whitelists — never id/org_id/timestamps) ──────────
const projectFields = {
  name: z.string().optional(),
  type: z.string().optional(),
  status: z.string().optional(),
  client_name: z.string().nullable().optional(),
  client_email: z.string().nullable().optional(),
  address: z.string().nullable().optional(),
  total_amount: z.number().nullable().optional(),
  original_amount: z.number().nullable().optional(),
  start_date: z.string().nullable().optional(),
  target_completion_date: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  status_note: z.string().nullable().optional(),
}
const phaseFields = {
  name: z.string().optional(),
  sequence_order: z.number().optional(),
  nahb_code: z.string().nullable().optional(),
  status: z.string().optional(),
  target_start: z.string().nullable().optional(),
  target_end: z.string().nullable().optional(),
  baseline_start: z.string().nullable().optional(),
  baseline_end: z.string().nullable().optional(),
  actual_start: z.string().nullable().optional(),
  actual_end: z.string().nullable().optional(),
}
const benchmarkFields = {
  name: z.string().optional(),
  sequence_order: z.number().optional(),
  is_inspection: z.boolean().optional(),
  is_procurement: z.boolean().optional(),
  not_applicable: z.boolean().optional(),
  completed: z.boolean().optional(),
  completed_date: z.string().nullable().optional(),
  completed_by: z.string().nullable().optional(),
}
const changeOrderFields = {
  co_number: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  amount: z.number().nullable().optional(),
  co_date: z.string().nullable().optional(),
  phase_id: z.string().nullable().optional(),
  internal_note: z.string().nullable().optional(),
  customer_note: z.string().nullable().optional(),
  voided: z.boolean().optional(),
}
const selectionFields = {
  value: z.string().nullable().optional(),
  is_other: z.boolean().optional(),
  is_na: z.boolean().optional(),
  note: z.string().nullable().optional(),
}
const drawFields = {
  label: z.string().nullable().optional(),
  sequence_order: z.number().optional(),
  phase_id: z.string().nullable().optional(),
  benchmark_id: z.string().nullable().optional(),
  amount_type: z.string().nullable().optional(),
  amount_value: z.number().nullable().optional(),
  released: z.boolean().optional(),
  released_date: z.string().nullable().optional(),
}

// If a status_note is being written, stamp its updated_at.
function withNoteStamp(obj: Record<string, unknown>): Record<string, unknown> {
  if ('status_note' in obj) obj.status_note_updated_at = new Date().toISOString()
  return obj
}

const handler = createMcpHandler(
  (server) => {
    // ── READ / LIST ──────────────────────────────────────────────────────────
    server.registerTool(
      'list_projects',
      {
        description:
          'List this org’s projects. Optional status filter and name search.',
        inputSchema: z.object({
          status: z.string().optional(),
          search: z.string().optional(),
        }),
      },
      async ({ status, search }) =>
        run(async () => {
          let q = db().from('projects').select('*').eq('org_id', ORG_ID)
          if (status) q = q.eq('status', status)
          if (search) q = q.ilike('name', `%${search}%`)
          const { data, error } = await q.order('created_at', { ascending: false })
          if (error) throw new Error(error.message)
          return data
        }),
    )

    server.registerTool(
      'get_project',
      {
        description: 'Get one project by id (org-scoped).',
        inputSchema: z.object({ project_id: z.string() }),
      },
      async ({ project_id }) => run(() => assertProject(project_id)),
    )

    server.registerTool(
      'list_phases',
      {
        description: 'List phases for a project, in sequence order.',
        inputSchema: z.object({ project_id: z.string() }),
      },
      async ({ project_id }) =>
        run(async () => {
          await assertProject(project_id)
          const { data, error } = await db()
            .from('phases')
            .select('*')
            .eq('project_id', project_id)
            .order('sequence_order', { ascending: true })
          if (error) throw new Error(error.message)
          return data
        }),
    )

    server.registerTool(
      'list_benchmarks',
      {
        description:
          'List benchmarks (phase checklist items / "tasks") by phase_id OR project_id.',
        inputSchema: z.object({
          phase_id: z.string().optional(),
          project_id: z.string().optional(),
        }),
      },
      async ({ phase_id, project_id }) =>
        run(async () => {
          if (phase_id) {
            await assertProject(await projectIdOfPhase(phase_id))
            const { data, error } = await db()
              .from('benchmarks')
              .select('*')
              .eq('phase_id', phase_id)
              .order('sequence_order', { ascending: true })
            if (error) throw new Error(error.message)
            return data
          }
          if (!project_id) throw new Error('Provide phase_id or project_id')
          await assertProject(project_id)
          const { data: phases, error: pErr } = await db()
            .from('phases')
            .select('id')
            .eq('project_id', project_id)
          if (pErr) throw new Error(pErr.message)
          const ids = (phases ?? []).map((p: { id: string }) => p.id)
          if (ids.length === 0) return []
          const { data, error } = await db()
            .from('benchmarks')
            .select('*')
            .in('phase_id', ids)
            .order('sequence_order', { ascending: true })
          if (error) throw new Error(error.message)
          return data
        }),
    )

    const byProject = (table: string, orderCol = 'created_at', asc = false) =>
      async ({ project_id }: { project_id: string }) =>
        run(async () => {
          await assertProject(project_id)
          const { data, error } = await db()
            .from(table)
            .select('*')
            .eq('project_id', project_id)
            .order(orderCol, { ascending: asc })
          if (error) throw new Error(error.message)
          return data
        })

    server.registerTool(
      'list_change_orders',
      { description: 'List change orders for a project.', inputSchema: z.object({ project_id: z.string() }) },
      byProject('change_orders'),
    )
    server.registerTool(
      'list_draws',
      { description: 'List draws for a project, in sequence order.', inputSchema: z.object({ project_id: z.string() }) },
      byProject('draws', 'sequence_order', true),
    )
    server.registerTool(
      'list_documents',
      { description: 'List documents (files) for a project.', inputSchema: z.object({ project_id: z.string() }) },
      byProject('documents'),
    )
    server.registerTool(
      'list_vendor_docs',
      { description: 'List vendor documents for a project.', inputSchema: z.object({ project_id: z.string() }) },
      byProject('vendor_docs'),
    )
    server.registerTool(
      'list_photos',
      { description: 'List photos for a project.', inputSchema: z.object({ project_id: z.string() }) },
      byProject('photos'),
    )
    server.registerTool(
      'list_progress_updates',
      { description: 'List progress-update notes for a project.', inputSchema: z.object({ project_id: z.string() }) },
      byProject('progress_updates'),
    )
    server.registerTool(
      'list_assignments',
      { description: 'List PM assignments for a project (with member names).', inputSchema: z.object({ project_id: z.string() }) },
      async ({ project_id }) =>
        run(async () => {
          await assertProject(project_id)
          const { data, error } = await db()
            .from('project_assignments')
            .select('*')
            .eq('project_id', project_id)
          if (error) throw new Error(error.message)
          const ids = (data ?? []).map((a: { user_id: string }) => a.user_id)
          const names: Record<string, string | null> = {}
          if (ids.length) {
            const { data: profs } = await db().from('profiles').select('id, full_name').in('id', ids)
            for (const p of profs ?? []) names[(p as { id: string }).id] = (p as { full_name: string | null }).full_name
          }
          return (data ?? []).map((a: { user_id: string }) => ({ ...a, full_name: names[a.user_id] ?? null }))
        }),
    )

    server.registerTool(
      'list_selections',
      {
        description: 'List selections for a project, with category labels.',
        inputSchema: z.object({ project_id: z.string() }),
      },
      async ({ project_id }) =>
        run(async () => {
          await assertProject(project_id)
          const { data, error } = await db()
            .from('selections')
            .select('*')
            .eq('project_id', project_id)
          if (error) throw new Error(error.message)
          const catIds = [...new Set((data ?? []).map((s: { category_id: string }) => s.category_id).filter(Boolean))]
          const labels: Record<string, unknown> = {}
          if (catIds.length) {
            const { data: cats } = await db()
              .from('catalog_categories')
              .select('id, section, label')
              .in('id', catIds as string[])
            for (const c of cats ?? []) labels[(c as { id: string }).id] = c
          }
          return (data ?? []).map((s: { category_id: string }) => ({ ...s, category: labels[s.category_id] ?? null }))
        }),
    )

    // ── SUMMARIES ────────────────────────────────────────────────────────────
    server.registerTool(
      'project_progress',
      {
        description: 'Overall completion % and per-phase progress for a project.',
        inputSchema: z.object({ project_id: z.string() }),
      },
      async ({ project_id }) =>
        run(async () => {
          const proj = await assertProject(project_id)
          const { data: phases } = await db()
            .from('phases')
            .select('id, name, status, progress_pct, sequence_order')
            .eq('project_id', project_id)
            .order('sequence_order', { ascending: true })
          const list = (phases ?? []) as { name: string; status: string; progress_pct: number | null }[]
          const overall = list.length
            ? Math.round(list.reduce((s, p) => s + (p.progress_pct ?? 0), 0) / list.length)
            : 0
          return {
            project: { id: project_id, name: proj.name, status: proj.status },
            overall_pct: overall,
            phases: list,
          }
        }),
    )

    server.registerTool(
      'project_open_items',
      {
        description: 'Incomplete, non-N/A benchmarks grouped by phase.',
        inputSchema: z.object({ project_id: z.string() }),
      },
      async ({ project_id }) =>
        run(async () => {
          await assertProject(project_id)
          const { data: phases } = await db()
            .from('phases')
            .select('id, name, sequence_order')
            .eq('project_id', project_id)
            .order('sequence_order', { ascending: true })
          const phaseList = (phases ?? []) as { id: string; name: string }[]
          if (!phaseList.length) return []
          const { data: benches } = await db()
            .from('benchmarks')
            .select('id, phase_id, name, completed, not_applicable, sequence_order')
            .in('phase_id', phaseList.map((p) => p.id))
            .eq('completed', false)
            .eq('not_applicable', false)
            .order('sequence_order', { ascending: true })
          const byPhase: Record<string, unknown[]> = {}
          for (const b of (benches ?? []) as { phase_id: string }[]) {
            ;(byPhase[b.phase_id] ??= []).push(b)
          }
          return phaseList
            .map((p) => ({ phase: p.name, open_items: byPhase[p.id] ?? [] }))
            .filter((x) => (x.open_items as unknown[]).length > 0)
        }),
    )

    server.registerTool(
      'project_upcoming_draws',
      {
        description: 'Unreleased draws for a project, in sequence order.',
        inputSchema: z.object({ project_id: z.string() }),
      },
      async ({ project_id }) =>
        run(async () => {
          await assertProject(project_id)
          const { data, error } = await db()
            .from('draws')
            .select('*')
            .eq('project_id', project_id)
            .eq('released', false)
            .order('sequence_order', { ascending: true })
          if (error) throw new Error(error.message)
          return data
        }),
    )

    server.registerTool(
      'project_closeout_status',
      {
        description:
          'Closeout readiness: phases complete, final money/COS benchmark done, unsigned change orders.',
        inputSchema: z.object({ project_id: z.string() }),
      },
      async ({ project_id }) =>
        run(async () => {
          const proj = await assertProject(project_id)
          const { data: phases } = await db()
            .from('phases')
            .select('id, name, status, sequence_order')
            .eq('project_id', project_id)
            .order('sequence_order', { ascending: true })
          const phaseList = (phases ?? []) as { id: string; name: string; status: string }[]
          const allPhasesComplete =
            phaseList.length > 0 && phaseList.every((p) => p.status === 'complete')
          let finalMoneyCosDone: boolean | null = null
          if (phaseList.length) {
            const { data: benches } = await db()
              .from('benchmarks')
              .select('name, completed')
              .in('phase_id', phaseList.map((p) => p.id))
            const match = (benches ?? []).find((b: { name: string }) =>
              /final money|cos|certificate of satisfaction/i.test(b.name),
            ) as { completed: boolean } | undefined
            finalMoneyCosDone = match ? match.completed : null
          }
          const { data: cos } = await db()
            .from('change_orders')
            .select('id, co_number, amount, signed_at, voided')
            .eq('project_id', project_id)
          const openCOs = (cos ?? []).filter(
            (c: { signed_at: string | null; voided: boolean }) => !c.signed_at && !c.voided,
          )
          return {
            project: { id: project_id, name: proj.name, status: proj.status },
            all_phases_complete: allPhasesComplete,
            final_money_cos_signed: finalMoneyCosDone,
            unsigned_change_orders: openCOs,
            ready_for_closeout:
              allPhasesComplete && finalMoneyCosDone === true && openCOs.length === 0,
          }
        }),
    )

    // ── CREATE / UPDATE (no delete) ──────────────────────────────────────────
    async function insertRow(table: string, row: Record<string, unknown>) {
      const { data, error } = await db().from(table).insert(row).select('*').single()
      if (error) throw new Error(error.message)
      await audit('create', table, (data as { id: string }).id, null, data)
      return data
    }
    async function updateRow(table: string, id: string, patch: Record<string, unknown>, before: unknown) {
      if (Object.keys(patch).length === 0) throw new Error('No fields to update')
      const { data, error } = await db().from(table).update(patch).eq('id', id).select('*').single()
      if (error) throw new Error(error.message)
      await audit('update', table, id, before, data)
      return data
    }

    // projects
    server.registerTool(
      'create_project',
      {
        description: 'Create a project in this org. `type` is required (new_build, renovation, or roofing).',
        inputSchema: z.object({
          ...projectFields,
          name: z.string(),
          type: z.enum(['new_build', 'renovation', 'roofing']),
        }),
      },
      async (args) =>
        run(() => insertRow('projects', withNoteStamp({ ...defined(args), org_id: ORG_ID }))),
    )
    server.registerTool(
      'update_project',
      {
        description: 'Update an existing project (org-scoped).',
        inputSchema: z.object({ project_id: z.string(), ...projectFields }),
      },
      async ({ project_id, ...rest }) =>
        run(async () => {
          const before = await assertProject(project_id)
          return updateRow('projects', project_id, withNoteStamp(defined(rest)), before)
        }),
    )

    // phases
    server.registerTool(
      'create_phase',
      {
        description: 'Create a phase under a project (org-scoped). `sequence_order` is required.',
        inputSchema: z.object({ ...phaseFields, project_id: z.string(), name: z.string(), sequence_order: z.number() }),
      },
      async ({ project_id, ...rest }) =>
        run(async () => {
          await assertProject(project_id)
          return insertRow('phases', { ...defined(rest), project_id })
        }),
    )
    server.registerTool(
      'update_phase',
      {
        description: 'Update a phase (org-scoped via its project).',
        inputSchema: z.object({ phase_id: z.string(), ...phaseFields }),
      },
      async ({ phase_id, ...rest }) =>
        run(async () => {
          const before = await assertRowInOrg('phases', phase_id)
          return updateRow('phases', phase_id, defined(rest), before)
        }),
    )

    // benchmarks ("tasks")
    server.registerTool(
      'create_benchmark',
      {
        description: 'Create a benchmark (task) under a phase (org-scoped). `sequence_order` is required.',
        inputSchema: z.object({ ...benchmarkFields, phase_id: z.string(), name: z.string(), sequence_order: z.number() }),
      },
      async ({ phase_id, ...rest }) =>
        run(async () => {
          await assertProject(await projectIdOfPhase(phase_id))
          return insertRow('benchmarks', { ...defined(rest), phase_id })
        }),
    )
    server.registerTool(
      'update_benchmark',
      {
        description: 'Update a benchmark (toggle completed, rename, etc.) — org-scoped.',
        inputSchema: z.object({ benchmark_id: z.string(), ...benchmarkFields }),
      },
      async ({ benchmark_id, ...rest }) =>
        run(async () => {
          const { data: before } = await db().from('benchmarks').select('*').eq('id', benchmark_id).maybeSingle()
          if (!before) throw new NotFound(`Benchmark ${benchmark_id} not found`)
          await assertProject(await projectIdOfBenchmark(benchmark_id))
          return updateRow('benchmarks', benchmark_id, defined(rest), before)
        }),
    )

    // change orders
    server.registerTool(
      'create_change_order',
      {
        description: 'Create a change order under a project (org-scoped).',
        inputSchema: z.object({ project_id: z.string(), ...changeOrderFields }),
      },
      async ({ project_id, ...rest }) =>
        run(async () => {
          await assertProject(project_id)
          return insertRow('change_orders', { ...defined(rest), project_id })
        }),
    )
    server.registerTool(
      'update_change_order',
      {
        description: 'Update a change order (org-scoped). Cannot alter signature fields.',
        inputSchema: z.object({ change_order_id: z.string(), ...changeOrderFields }),
      },
      async ({ change_order_id, ...rest }) =>
        run(async () => {
          const before = await assertRowInOrg('change_orders', change_order_id)
          return updateRow('change_orders', change_order_id, defined(rest), before)
        }),
    )

    // selections
    server.registerTool(
      'create_selection',
      {
        description: 'Create a selection for a project + catalog category (org-scoped).',
        inputSchema: z.object({ project_id: z.string(), category_id: z.string(), ...selectionFields }),
      },
      async ({ project_id, category_id, ...rest }) =>
        run(async () => {
          await assertProject(project_id)
          return insertRow('selections', { ...defined(rest), project_id, category_id })
        }),
    )
    server.registerTool(
      'update_selection',
      {
        description: 'Update a selection (org-scoped).',
        inputSchema: z.object({ selection_id: z.string(), ...selectionFields }),
      },
      async ({ selection_id, ...rest }) =>
        run(async () => {
          const before = await assertRowInOrg('selections', selection_id)
          return updateRow('selections', selection_id, defined(rest), before)
        }),
    )

    // draws
    server.registerTool(
      'create_draw',
      {
        description: 'Create a draw under a project (org-scoped). `label` and `sequence_order` are required.',
        inputSchema: z.object({ project_id: z.string(), ...drawFields, label: z.string(), sequence_order: z.number() }),
      },
      async ({ project_id, ...rest }) =>
        run(async () => {
          await assertProject(project_id)
          return insertRow('draws', { ...defined(rest), project_id })
        }),
    )
    server.registerTool(
      'update_draw',
      {
        description: 'Update a draw (release, amount, etc.) — org-scoped.',
        inputSchema: z.object({ draw_id: z.string(), ...drawFields }),
      },
      async ({ draw_id, ...rest }) =>
        run(async () => {
          const before = await assertRowInOrg('draws', draw_id)
          return updateRow('draws', draw_id, defined(rest), before)
        }),
    )

    // ── progress-update notes (job notes) ────────────────────────────────────
    server.registerTool(
      'create_progress_update',
      {
        description:
          'Add a job note on a project — same insert the app’s note composer uses ' +
          '(authored as the org owner). Optional phase_id / benchmark_id attach the ' +
          'note to a phase or benchmark. Does NOT notify anyone; use ' +
          'send_progress_update_to_pm to alert the PM.',
        inputSchema: z.object({
          project_id: z.string(),
          note: z.string(),
          phase_id: z.string().optional(),
          benchmark_id: z.string().optional(),
        }),
      },
      async ({ project_id, note, phase_id, benchmark_id }) =>
        run(async () => {
          await assertProject(project_id)
          // Any attached phase/benchmark must belong to the same (in-org) project.
          if (phase_id && (await projectIdOfPhase(phase_id)) !== project_id)
            throw new NotFound(`Phase ${phase_id} not found`)
          if (benchmark_id && (await projectIdOfBenchmark(benchmark_id)) !== project_id)
            throw new NotFound(`Benchmark ${benchmark_id} not found`)
          return insertRow('progress_updates', {
            project_id,
            note,
            phase_id: phase_id ?? null,
            benchmark_id: benchmark_id ?? null,
            author_id: await ownerUserId(),
          })
        }),
    )
    server.registerTool(
      'update_progress_update',
      {
        description: 'Edit the text of an existing job note by id (org-scoped).',
        inputSchema: z.object({ progress_update_id: z.string(), note: z.string() }),
      },
      async ({ progress_update_id, note }) =>
        run(async () => {
          const before = await assertRowInOrg('progress_updates', progress_update_id)
          return updateRow('progress_updates', progress_update_id, { note }, before)
        }),
    )
    server.registerTool(
      'send_progress_update_to_pm',
      {
        description:
          'Notify the project’s assigned PM(s) about a job note — exactly what the ' +
          'app’s “Alert PM” button does (web push via the send-pm-alert function, ' +
          'sent as the owner). The alert always carries the saved note’s own text ' +
          'and a deep link to it; there is no free-text override. Also lands in the ' +
          'PM’s in-app alerts inbox. Only fires when this tool is called; never ' +
          'automatically. Returns how many devices were notified (sent) and, if ' +
          'none, the reason.',
        inputSchema: z.object({
          progress_update_id: z.string(),
        }),
      },
      async ({ progress_update_id }) =>
        run(async () => {
          const noteRow = await assertRowInOrg('progress_updates', progress_update_id)
          const projectId = (noteRow as { project_id: string }).project_id
          const text = ((noteRow as { note: string | null }).note ?? '').trim()
          if (!text) throw new Error('This note has no text to send.')
          const result = await sendPmAlert(projectId, progress_update_id)
          // Record the alert in the audit trail. before=null marks it as a
          // send event (a notification was fired) rather than a field edit.
          await audit('update', 'progress_updates', progress_update_id, null, {
            event: 'send_to_pm',
            project_id: projectId,
            message: text,
            ...result,
          })
          return result
        }),
    )
  },
  { serverInfo: { name: 'benchmark-mcp', version: '1.0.0' } },
)

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const segs = url.pathname.split('/').filter(Boolean) // ['api','mcp','<secret>']
    const secret = segs[segs.length - 1]
    // Fail closed: wrong/absent secret, or misconfigured server, reveals nothing.
    if (!MCP_SECRET || segs[1] !== 'mcp' || secret !== MCP_SECRET) {
      return new Response('Not found', { status: 404 })
    }
    if (!SERVICE_ROLE || !ORG_ID) {
      return new Response(JSON.stringify({ error: 'Server not configured' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }
    return handler(request)
  },
}
