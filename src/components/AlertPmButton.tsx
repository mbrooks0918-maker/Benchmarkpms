import { useState } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/AuthContext'

interface Props {
  projectId: string
  /** When set, the alert's note is filed under this phase. */
  phaseId?: string | null
  /** When set, the alert's note is filed under this task. */
  benchmarkId?: string | null
  /** Pre-filled text the sender can edit before sending. */
  defaultMessage?: string
  /** 'sm' for the compact per-phase button, 'md' for the project header. */
  size?: 'sm' | 'md'
  /** Button + composer label; recipients are resolved server-side by role. */
  label?: string
  /** Called after the note is saved, so the caller can refresh its notes. */
  onSent?: () => void
}

type Result = { kind: 'ok'; text: string } | { kind: 'err'; text: string }

/**
 * Owner-facing "Alert PM" control. Opens a short composer, then pushes the
 * message to the PM(s) assigned to this project via the send-pm-alert edge
 * function. The author is never notified of their own alert.
 */
export default function AlertPmButton({
  projectId,
  phaseId = null,
  benchmarkId = null,
  defaultMessage = '',
  size = 'md',
  label = 'Alert PM',
  onSent,
}: Props) {
  const { session } = useAuth()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState(defaultMessage)
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState<Result | null>(null)

  const sm = size === 'sm'

  const openComposer = () => {
    setText(defaultMessage)
    setResult(null)
    setOpen(true)
  }

  const send = async () => {
    const message = text.trim()
    if (!message || sending) return
    setSending(true)
    setResult(null)
    try {
      // Save the message as a real job note first, so the alert points at a
      // findable note (and shows up in the job's Notes list). Then alert about
      // that note; the edge function builds the push text + deep link from it.
      const { data: noteRow, error: noteErr } = await supabase
        .from('progress_updates')
        .insert({
          project_id: projectId,
          phase_id: phaseId,
          benchmark_id: benchmarkId,
          author_id: session?.user?.id ?? null,
          note: message,
        })
        .select('id')
        .single()
      if (noteErr) throw noteErr
      // The note now exists and is findable regardless of push success.
      onSent?.()

      const { data, error } = await supabase.functions.invoke('send-pm-alert', {
        body: { projectId, progressUpdateId: noteRow.id },
      })
      if (error) throw error
      const sent = (data as { sent?: number; reason?: string })?.sent ?? 0
      if (sent > 0) {
        setResult({ kind: 'ok', text: 'Alert sent.' })
        setOpen(false)
      } else {
        // The note was still saved (and filed to the inbox when there's a
        // recipient) — this isn't a failure, just no phone was pinged.
        const reason =
          (data as { reason?: string })?.reason ??
          'Saved — no one is set up to receive phone alerts yet.'
        setResult({ kind: 'ok', text: reason })
        setOpen(false)
      }
    } catch (e) {
      setResult({
        kind: 'err',
        text: e instanceof Error ? e.message : 'Could not send the alert.',
      })
    } finally {
      setSending(false)
    }
  }

  if (!open) {
    return (
      <div className={sm ? '' : 'w-full'}>
        <button
          type="button"
          onClick={openComposer}
          className={
            sm
              ? 'inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-accent/40 px-3 text-xs font-medium text-accent transition hover:bg-accent/10'
              : 'inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg border border-accent/50 px-4 text-sm font-medium text-accent transition hover:bg-accent/10'
          }
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={sm ? 'h-3.5 w-3.5' : 'h-4 w-4'}
          >
            <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
            <path d="M13.73 21a2 2 0 0 1-3.46 0" />
          </svg>
          {label}
        </button>
        {result && (
          <p
            className={`mt-1 text-xs ${
              result.kind === 'ok' ? 'text-accent' : 'text-danger'
            }`}
          >
            {result.text}
          </p>
        )}
      </div>
    )
  }

  return (
    <div className="w-full rounded-lg border border-accent/40 bg-field p-3">
      <p className="text-[10px] font-semibold uppercase tracking-wide text-accent">
        {label}
      </p>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={2}
        autoFocus
        placeholder="What should they know?"
        className="mt-1 w-full rounded-lg border border-surfaceBorder bg-surface text-ink placeholder:text-muted px-2.5 py-1.5 text-sm outline-none focus:border-amber focus:ring-1 focus:ring-amber"
      />
      {result?.kind === 'err' && (
        <p className="mt-1 text-xs text-danger">{result.text}</p>
      )}
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          onClick={send}
          disabled={sending || !text.trim()}
          className="min-h-[40px] flex-1 rounded-lg bg-accent px-3 text-sm font-medium text-white transition hover:opacity-90 disabled:opacity-60"
        >
          {sending ? 'Sending…' : 'Send alert'}
        </button>
        <button
          type="button"
          onClick={() => {
            setOpen(false)
            setResult(null)
          }}
          disabled={sending}
          className="min-h-[40px] flex-1 rounded-lg border border-surfaceBorder bg-surface px-3 text-sm font-medium text-charcoal transition hover:bg-white/5"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}
