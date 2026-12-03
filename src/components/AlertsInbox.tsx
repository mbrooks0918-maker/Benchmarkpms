import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/AuthContext'

interface PmAlert {
  id: string
  project_id: string
  project_name: string | null
  location_label: string | null
  message: string
  sender_name: string | null
  created_at: string
  read_at: string | null
  progress_update_id: string | null
}

function timeAgo(iso: string): string {
  const then = new Date(iso).getTime()
  const secs = Math.max(0, Math.floor((Date.now() - then) / 1000))
  if (secs < 60) return 'just now'
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  if (days < 7) return `${days}d ago`
  return new Date(iso).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  })
}

/**
 * Header bell: lists PM alerts sent to the signed-in user (RLS scopes to them),
 * newest first, with an unread count. Tapping one deep-links to the note and
 * marks it read. Live via a Supabase realtime channel, with a focus refetch.
 */
export default function AlertsInbox() {
  const { session } = useAuth()
  const userId = session?.user?.id ?? null
  const navigate = useNavigate()
  const [alerts, setAlerts] = useState<PmAlert[]>([])
  const [open, setOpen] = useState(false)
  const panelRef = useRef<HTMLDivElement | null>(null)

  const load = useCallback(async () => {
    if (!userId) return
    const { data } = await supabase
      .from('pm_alerts')
      .select('*')
      .eq('recipient_id', userId)
      .order('created_at', { ascending: false })
      .limit(50)
    setAlerts((data ?? []) as PmAlert[])
  }, [userId])

  useEffect(() => {
    if (!userId) return
    load()
    const channel = supabase
      .channel(`pm_alerts_${userId}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'pm_alerts',
          filter: `recipient_id=eq.${userId}`,
        },
        (payload) => {
          setAlerts((prev) => [payload.new as PmAlert, ...prev])
        },
      )
      .subscribe()
    // Realtime can miss events while backgrounded; refetch on return.
    const onFocus = () => load()
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      supabase.removeChannel(channel)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [userId, load])

  const unread = alerts.filter((a) => !a.read_at).length

  const openAlert = async (a: PmAlert) => {
    setOpen(false)
    if (!a.read_at) {
      const now = new Date().toISOString()
      setAlerts((prev) =>
        prev.map((x) => (x.id === a.id ? { ...x, read_at: now } : x)),
      )
      await supabase.from('pm_alerts').update({ read_at: now }).eq('id', a.id)
    }
    navigate(
      a.progress_update_id
        ? `/project/${a.project_id}?note=${a.progress_update_id}`
        : `/project/${a.project_id}`,
    )
  }

  const markAllRead = async () => {
    if (!userId || unread === 0) return
    const now = new Date().toISOString()
    setAlerts((prev) => prev.map((x) => (x.read_at ? x : { ...x, read_at: now })))
    await supabase
      .from('pm_alerts')
      .update({ read_at: now })
      .eq('recipient_id', userId)
      .is('read_at', null)
  }

  if (!userId) return null

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label={unread > 0 ? `Alerts (${unread} unread)` : 'Alerts'}
        className="relative inline-flex h-11 w-11 items-center justify-center rounded-lg text-charcoal transition hover:bg-white/5"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-5 w-5"
        >
          <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.73 21a2 2 0 0 1-3.46 0" />
        </svg>
        {unread > 0 && (
          <span className="absolute right-1 top-1 inline-flex min-w-[18px] items-center justify-center rounded-full bg-danger px-1 text-[10px] font-bold leading-[18px] text-white">
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>

      {open && (
        <>
          {/* Click-away backdrop. */}
          <div
            className="fixed inset-0 z-20"
            onClick={() => setOpen(false)}
            aria-hidden
          />
          <div
            ref={panelRef}
            className="absolute right-0 z-30 mt-2 w-[min(22rem,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-surfaceBorder bg-surface shadow-lg"
          >
            <div className="flex items-center justify-between border-b border-surfaceBorder px-4 py-3">
              <span className="text-sm font-semibold text-charcoal">Alerts</span>
              {unread > 0 && (
                <button
                  type="button"
                  onClick={markAllRead}
                  className="text-xs font-medium text-amber-700 transition hover:underline"
                >
                  Mark all read
                </button>
              )}
            </div>
            <div className="max-h-[70vh] overflow-y-auto">
              {alerts.length === 0 ? (
                <p className="px-4 py-8 text-center text-sm text-muted">
                  No alerts yet.
                </p>
              ) : (
                <ul className="divide-y divide-surfaceBorder/60">
                  {alerts.map((a) => (
                    <li key={a.id}>
                      <button
                        type="button"
                        onClick={() => openAlert(a)}
                        className={`block w-full px-4 py-3 text-left transition hover:bg-white/5 ${
                          a.read_at ? '' : 'bg-amber/5'
                        }`}
                      >
                        <div className="flex items-start gap-2">
                          {!a.read_at && (
                            <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-amber" />
                          )}
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-semibold text-charcoal">
                              {a.project_name ?? 'Project'}
                            </p>
                            <p className="truncate text-[11px] font-medium text-amber-700">
                              {a.location_label ?? 'General'}
                            </p>
                            <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-sm text-charcoal">
                              {a.message}
                            </p>
                            <p className="mt-0.5 text-[11px] text-muted">
                              {a.sender_name ? `${a.sender_name} · ` : ''}
                              {timeAgo(a.created_at)}
                            </p>
                          </div>
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
