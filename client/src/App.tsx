import { useEffect, useState } from 'react'
import { EditorPage } from './pages/EditorPage'
import { LandingPage } from './pages/LandingPage'
import { NotFoundPage } from './pages/NotFoundPage'

/** Client-side navigation without a router dependency: two routes do not need one. */
export function navigate(path: string): void {
  window.history.pushState(null, '', path)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

export function App() {
  const [path, setPath] = useState(window.location.pathname)
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname)
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  if (path === '/') return <LandingPage />
  const match = /^\/d\/([^/]+)\/?$/.exec(path)
  if (match) return <EditorPage key={match[1]} docId={match[1]} />
  return <NotFoundPage message="Page not found" />
}
