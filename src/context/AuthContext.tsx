import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react'
import type { Session } from '@supabase/supabase-js'
import { supabase } from '../lib/supabase'
import type { Profile } from '../lib/types'

interface AuthContextValue {
  session: Session | null
  profile: Profile | null
  loading: boolean
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined)

// supabase-js persists the session under `sb-<project-ref>-auth-token` in
// localStorage. We derive the key from the configured URL rather than
// hardcoding it, so it stays correct if the project ever changes.
const AUTH_STORAGE_KEY = (() => {
  try {
    const ref = new URL(import.meta.env.VITE_SUPABASE_URL).hostname.split('.')[0]
    return `sb-${ref}-auth-token`
  } catch {
    return ''
  }
})()

/**
 * True when a Supabase session (with a refresh token) is still persisted in
 * localStorage. Crucial for telling a REAL sign-out apart from a transient
 * cold-start failure: iOS terminates standalone PWAs when backgrounded, so
 * every reopen is a cold start. If the 1-hour access token has expired, the
 * boot-time refresh can lose a race with the phone's network coming back up —
 * supabase-js then returns `{ session: null }` but deliberately KEEPS the
 * valid refresh token in storage (it only purges on a real auth error). If we
 * treated that null as "logged out" we'd bounce the user to /login even though
 * their session is fine; instead we retry until the refresh succeeds.
 */
function hasPersistedSession(): boolean {
  if (!AUTH_STORAGE_KEY) return false
  try {
    const raw = window.localStorage.getItem(AUTH_STORAGE_KEY)
    if (!raw) return false
    const parsed = JSON.parse(raw)
    // v2 stores the session object directly; older shapes nest it under
    // `currentSession`. Accept either.
    const refreshToken =
      parsed?.refresh_token ?? parsed?.currentSession?.refresh_token
    return typeof refreshToken === 'string' && refreshToken.length > 0
  } catch {
    return false
  }
}

async function fetchProfile(userId: string): Promise<Profile | null> {
  const { data, error } = await supabase
    .from('profiles')
    .select('id, full_name, role')
    .eq('id', userId)
    .single()

  if (error) {
    console.error('Failed to load profile:', error.message)
    return null
  }
  return data as Profile
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let active = true
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let hydrating = false
    let current: Session | null = null

    const applySession = (next: Session | null) => {
      if (!active) return
      current = next
      setSession(next)
      setLoading(false)
      if (next?.user) {
        fetchProfile(next.user.id).then((p) => {
          if (active) setProfile(p)
        })
      } else {
        setProfile(null)
      }
    }

    /**
     * Resolve the session at boot (and on resume/reconnect). If Supabase can't
     * produce a session right now but a refresh token is still persisted, this
     * is a transient cold-start/offline race — keep the loading screen and
     * retry rather than falling back to /login.
     */
    const hydrate = async (): Promise<void> => {
      if (!active || hydrating) return
      hydrating = true
      try {
        const { data } = await supabase.auth.getSession()
        if (!active) return

        if (data.session) {
          applySession(data.session)
          return
        }

        // No session returned. If a token is still in storage, force a refresh
        // and, if that also fails (offline), retry shortly — do NOT log out.
        if (hasPersistedSession()) {
          const { data: refreshed } = await supabase.auth.refreshSession()
          if (!active) return
          if (refreshed.session) {
            applySession(refreshed.session)
            return
          }
          if (hasPersistedSession()) {
            // Still a valid token on disk → genuinely just can't reach the
            // network yet. Stay on the loading screen and try again soon;
            // the `online`/`visibilitychange` listeners below also re-trigger.
            if (retryTimer) clearTimeout(retryTimer)
            retryTimer = setTimeout(() => {
              hydrating = false
              hydrate()
            }, 2500)
            return
          }
        }

        // No persisted token → genuinely signed out.
        applySession(null)
      } finally {
        hydrating = false
      }
    }

    hydrate()

    // When the PWA comes back to the foreground or regains connectivity, make
    // sure the session is live again. These are no-ops when we already have a
    // session.
    const recover = () => {
      if (!current && hasPersistedSession()) hydrate()
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') recover()
    }
    window.addEventListener('online', recover)
    window.addEventListener('focus', recover)
    document.addEventListener('visibilitychange', onVisible)

    const { data: sub } = supabase.auth.onAuthStateChange((event, newSession) => {
      if (!active) return

      if (newSession) {
        applySession(newSession)
        return
      }

      // A null session from an explicit sign-out is final.
      if (event === 'SIGNED_OUT') {
        applySession(null)
        return
      }

      // Any other null (e.g. INITIAL_SESSION that lost the cold-start refresh
      // race) while a token is still persisted → treat as transient, recover.
      if (hasPersistedSession()) {
        hydrate()
        return
      }
      applySession(null)
    })

    return () => {
      active = false
      if (retryTimer) clearTimeout(retryTimer)
      window.removeEventListener('online', recover)
      window.removeEventListener('focus', recover)
      document.removeEventListener('visibilitychange', onVisible)
      sub.subscription.unsubscribe()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const signOut = async () => {
    await supabase.auth.signOut()
    setProfile(null)
  }

  return (
    <AuthContext.Provider value={{ session, profile, loading, signOut }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider')
  return ctx
}
