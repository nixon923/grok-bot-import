import { useEffect, useState } from 'react';
import { api, setAdminPassword } from './api.js';
import { BrandPage } from './BrandPage.jsx';
import { CopyPage } from './CopyPage.jsx';
import { PicksPage } from './ImportPage.jsx';
import { PromptsPage } from './PromptsPage.jsx';
import { FindsPage } from './FindsPage.jsx';
import { MyFeeds } from './MyFeeds.jsx';
import { SettingsPage } from './SettingsPage.jsx';
import { SpyPage } from './SpyPage.jsx';
import { Shell } from './Shell.jsx';

const SECTIONS = ['picks', 'spy', 'finds', 'mine', 'prompts', 'copy', 'brand', 'settings'];

function readSection() {
  const hash = window.location.hash.replace('#', '').toLowerCase();
  if (hash === 'import') return 'picks';
  return SECTIONS.includes(hash) ? hash : 'picks';
}

export function App() {
  const [section, setSection] = useState(readSection);
  const [gate, setGate] = useState('checking');
  const [password, setPassword] = useState('');
  const [gateError, setGateError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const onHash = () => setSection(readSection());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    const titles = {
      picks: 'Picks',
      spy: 'Spy',
      finds: 'Finds',
      mine: 'My Feeds',
      prompts: 'Prompts',
      copy: 'Copy',
      brand: 'Brand',
      settings: 'Settings',
    };
    document.title = `${titles[section]} · MOAR Import`;
  }, [section]);

  useEffect(() => {
    let cancel = false;
    api('/api/stores')
      .then(() => {
        if (!cancel) setGate('open');
      })
      .catch((error) => {
        if (cancel) return;
        if (error.admin) {
          setAdminPassword('');
          setGate('locked');
          if (attempt > 0) setGateError('That password does not match.');
        } else {
          setGate('open');
        }
      });
    return () => {
      cancel = true;
    };
  }, [attempt]);

  if (gate === 'checking') {
    return <p className="gate-wait">Opening the desk…</p>;
  }

  if (gate === 'locked') {
    return (
      <form
        className="gate"
        onSubmit={(event) => {
          event.preventDefault();
          setAdminPassword(password);
          setGate('checking');
          setAttempt((n) => n + 1);
        }}
      >
        <p className="kicker">MOAR Brands</p>
        <h1>The desk is locked</h1>
        <p>Enter the admin password set as ADMIN_PASSWORD on the server.</p>
        {gateError ? <p className="banner bad">{gateError}</p> : null}
        <label className="field">
          <span>Password</span>
          <input
            type="password"
            value={password}
            autoComplete="current-password"
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        <button className="btn" type="submit">Unlock</button>
      </form>
    );
  }

  return (
    <Shell section={section}>
      {section === 'picks' && <PicksPage />}
      {section === 'spy' && <SpyPage />}
      {section === 'finds' && <FindsPage />}
      {section === 'mine' && <MyFeeds />}
      {section === 'prompts' && <PromptsPage />}
      {section === 'copy' && <CopyPage />}
      {section === 'brand' && <BrandPage />}
      {section === 'settings' && <SettingsPage />}
    </Shell>
  );
}
