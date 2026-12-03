import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import { useOrgRole } from '../lib/useOrgRole'
import EnableNotifications from './EnableNotifications'
import AlertsInbox from './AlertsInbox'
import wordmark from '../assets/benchmark_logo_darkmode.png'

export default function Layout({ children }: { children: ReactNode }) {
  const { profile, session, signOut } = useAuth()
  const { isOwner, loading: roleLoading } = useOrgRole()
  const displayName =
    profile?.full_name || session?.user?.email || 'Signed in'
  // Home follows the role. While the role loads, point at "/" so the root
  // redirect resolves it correctly rather than guessing.
  const homeTo = roleLoading ? '/' : isOwner ? '/overview' : '/dashboard'

  // Auto build stamp (git SHA + build date) so the live deploy is identifiable
  // at a glance — no manual version bumping.
  const buildSha = __BUILD_SHA__
  const buildDate = (() => {
    const d = new Date(__BUILD_DATE__)
    return Number.isNaN(d.getTime())
      ? ''
      : d.toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        })
  })()

  return (
    <div className="min-h-screen bg-app">
      <header className="sticky top-0 z-10 border-b border-surfaceBorder bg-surface">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between gap-3 px-4">
          <div className="flex shrink-0 flex-col justify-center leading-none">
            <Link to={homeTo} aria-label="Home">
              <img src={wordmark} alt="BenchMark" className="h-7 w-auto" />
            </Link>
            {/* Subtle auto build stamp — SHA always, date on wider screens. */}
            <span className="mt-0.5 whitespace-nowrap text-[10px] leading-none text-muted/70">
              build {buildSha}
              {buildDate && (
                <span className="hidden sm:inline"> · {buildDate}</span>
              )}
            </span>
          </div>
          {/* Right cluster can shrink; the links scroll, Sign out stays pinned. */}
          <div className="flex min-w-0 items-center gap-3">
            <nav className="flex min-w-0 items-center gap-1 overflow-x-auto [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              <Link
                to="/overview"
                className="min-h-[44px] inline-flex shrink-0 items-center whitespace-nowrap rounded-lg px-2 text-sm font-medium text-charcoal transition hover:bg-white/5"
              >
                Overview
              </Link>
              <Link
                to="/dashboard"
                className="min-h-[44px] inline-flex shrink-0 items-center whitespace-nowrap rounded-lg px-2 text-sm font-medium text-charcoal transition hover:bg-white/5"
              >
                Dashboard
              </Link>
              <Link
                to="/team"
                className="min-h-[44px] inline-flex shrink-0 items-center whitespace-nowrap rounded-lg px-2 text-sm font-medium text-charcoal transition hover:bg-white/5"
              >
                Team
              </Link>
              <Link
                to="/templates"
                className="min-h-[44px] inline-flex shrink-0 items-center whitespace-nowrap rounded-lg px-2 text-sm font-medium text-charcoal transition hover:bg-white/5"
              >
                Templates
              </Link>
              <Link
                to="/selections"
                className="min-h-[44px] inline-flex shrink-0 items-center whitespace-nowrap rounded-lg px-2 text-sm font-medium text-charcoal transition hover:bg-white/5"
              >
                Selections
              </Link>
              <Link
                to="/handbook"
                className="min-h-[44px] inline-flex shrink-0 items-center whitespace-nowrap rounded-lg px-2 text-sm font-medium text-charcoal transition hover:bg-white/5"
              >
                Handbook
              </Link>
            </nav>
            <span className="hidden max-w-[10rem] shrink-0 truncate text-sm text-muted sm:inline">
              {displayName}
            </span>
            <AlertsInbox />
            <EnableNotifications />
            <button
              type="button"
              onClick={signOut}
              className="min-h-[44px] shrink-0 rounded-lg border border-surfaceBorder px-3 text-sm font-medium text-charcoal transition hover:bg-white/5"
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 py-6">{children}</main>
    </div>
  )
}
