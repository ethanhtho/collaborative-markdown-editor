import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { createDoc } from '../lib/api';

export function LandingPage() {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onNew = async () => {
    setBusy(true);
    setError(null);
    try {
      navigate(`/d/${await createDoc()}`);
    } catch (err) {
      setError(String(err));
      setBusy(false);
    }
  };

  return (
    <div className="centered landing">
      <h1>Collaborative Markdown Editor</h1>
      <p>Create a document and share its link. Anyone with the link can edit it with you in real time.</p>
      <button type="button" className="primary" onClick={onNew} disabled={busy}>
        {busy ? 'Creating…' : 'New document'}
      </button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
