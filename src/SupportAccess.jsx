import { useEffect, useState } from 'react';
import { api } from './api.js';

// Owner-only: the support (VA) password. That login sees only the Support queue.
export function SupportAccess() {
  const [isSet, setIsSet] = useState(null);
  const [owner, setOwner] = useState(true);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    api('/api/desk-session')
      .then((session) => {
        setOwner(session.role !== 'support');
        setIsSet(Boolean(session.support_password_set));
      })
      .catch((err) => setError(err.message));
  }, []);

  async function save(next) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await api('/api/support-password', { method: 'PUT', body: { password: next } });
      setIsSet(result.set);
      setPassword('');
      setNotice(next ? 'Saved. Share it with your support hire.' : 'Cleared.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (!owner) return null;

  return (
    <section className="panel">
      <h2>Support login</h2>
      <p className="muted">
        A separate password for your support hire. It opens only the Support queue.{' '}
        {isSet == null ? '' : <b className={isSet ? 'good' : 'muted'}>{isSet ? 'Set' : 'Not set'}</b>}
      </p>
      <form
        className="sheet-row"
        onSubmit={(event) => {
          event.preventDefault();
          if (password.length < 8) { setError('Use at least 8 characters.'); return; }
          save(password);
        }}
      >
        <input
          type="password"
          aria-label="Support password"
          placeholder={isSet ? 'New password' : 'Password (8+ characters)'}
          autoComplete="new-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <button className="btn" type="submit" disabled={busy || !password}>Save</button>
        {isSet ? <button className="btn ghost" type="button" disabled={busy} onClick={() => save('')}>Clear</button> : null}
      </form>
      {error ? <p className="bad">{error}</p> : null}
      {notice ? <p className="good">{notice}</p> : null}
    </section>
  );
}
