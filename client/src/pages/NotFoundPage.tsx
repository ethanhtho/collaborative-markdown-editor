export function NotFoundPage({ message = 'Document not found' }: { message?: string }) {
  return (
    <main className="centered">
      <h1>{message}</h1>
      <p>Check the link, or start a new document.</p>
      <a className="primary" href="/">
        Back to start
      </a>
    </main>
  )
}
