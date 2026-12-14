/** The companion webapp's login form, hosted by the auth banner: the platform
 *  BFF session is dead (or was never established), and this is how it comes
 *  back. Credentials go straight to POST /auth/session (bffLogin) and are
 *  never persisted — the only thing kept is the rolling csrf token cache.
 *  Non-blocking by design: cached items stay readable underneath. There is
 *  NEVER an auto-redirect into a login page (readly precedent): the banner is
 *  raised by the session probe, and signing in re-arms the pull. */
import { useState } from 'react'
import type { FormEvent } from 'react'
import { Button } from './ui/index.js'
import { bffLogin } from '../lib/session.js'
import { reportError } from '../lib/toast.js'

export function LoginPanel({ onSignedIn }: { onSignedIn: () => void }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await bffLogin(username, password)
      onSignedIn()
    } catch (err) {
      if (err instanceof TypeError) {
        setError("Couldn't reach MemoGarden, try again.")
      } else {
        setError(err instanceof Error ? err.message : "Couldn't reach MemoGarden, try again.")
        if (!(err instanceof Error) || !err.message) reportError(err)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="login-panel" data-testid="login-panel" onSubmit={onSubmit}>
      <label className="login-field">
        Username
        <input
          id="login-username"
          name="username"
          autoComplete="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
        />
      </label>
      <label className="login-field">
        Password
        <input
          id="login-password"
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <Button variant="primary" size="sm" type="submit" disabled={busy || username.length === 0}>
        {busy ? 'Signing in…' : 'Sign in'}
      </Button>
      {error && (
        <span className="login-error" data-testid="login-error" role="alert">
          {error}
        </span>
      )}
    </form>
  )
}
