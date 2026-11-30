export function SaveStatus({ saved }: { saved: boolean }) {
  return (
    <span
      className={`pill ${saved ? 'pill-saved' : 'pill-unsaved'}`}
      title={
        saved
          ? "Every edit you have made or seen is on the server's disk."
          : 'Some edits are not confirmed on disk yet (made offline, or not acknowledged).'
      }
      data-testid="save-status"
    >
      {saved ? 'saved' : 'unsaved changes'}
    </span>
  )
}
