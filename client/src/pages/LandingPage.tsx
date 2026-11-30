import { useState } from 'react'
import { navigate } from '../App'
import { createDocument } from '../lib/api'

export function LandingPage() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const create = async () => {
    setBusy(true)
    setError(null)
    try {
      navigate(`/d/${await createDocument()}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  return (
    <main className="centered">
      <h1>Collaborative Markdown Editor</h1>
      <p>Create a document, share its link, and edit together in real time.</p>
      <button className="primary" onClick={create} disabled={busy}>
        {busy ? 'Creating…' : 'New document'}
      </button>
      {error && <p className="error" role="alert">{error}</p>}
    </main>
  )
}
