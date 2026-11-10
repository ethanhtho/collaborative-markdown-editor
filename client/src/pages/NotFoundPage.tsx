import { Link } from 'react-router-dom';

export function NotFoundPage() {
  return (
    <div className="centered">
      <h1>Document not found</h1>
      <p>Check the link, or start a new document.</p>
      <Link to="/">Go to the start page</Link>
    </div>
  );
}
