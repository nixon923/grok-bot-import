import { useEffect, useState } from 'react';
import { api, setAdminPassword } from './api.js';
import { CopyPage } from './CopyPage.jsx';
import { PromptsPage } from './importv2/PromptsPage.jsx';
import { FindsPage } from './FindsPage.jsx';
import { SettingsPage } from './SettingsPage.jsx';
import { SpyPage } from './SpyPage.jsx';
import { MyFeeds } from './MyFeeds.jsx';
import { Shell } from './Shell.jsx';
import { AdsPage } from './ads/AdsPage.jsx';
import { TrackingPage } from './tracking/TrackingPage.jsx';
import { LabelsPage } from './labels/LabelsPage.jsx';
import { SupportPage } from './cs/SupportPage.jsx';
import { SupportSettings } from './cs/SupportSettings.jsx';
import { ReturnsPage } from './cs/ReturnsPage.jsx';
import { ImportsPage } from './importv2/ImportsPage.jsx';
import { AiPicksPage } from './importv2/AiPicksPage.jsx';
import { ShelfPage } from './ShelfPage.jsx';
import { LookupPage } from './lookup/LookupPage.jsx';
import { MetaLaunchPage } from './meta/MetaLaunchPage.jsx';
import { PnlDesk } from './pnl/PnlDesk.jsx';
import { CommandCenter } from './CommandCenter.jsx';
import { AttributionPage } from './AttributionPage.jsx';
import { PulsePage } from './pulse/PulsePage.jsx';
import { ApprovePage } from './kit/ApprovePage.jsx';
import { StudioPage } from './kit/StudioPage.jsx';
import { SnippetsPage } from './kit/SnippetsPage.jsx';

import { hashParts, markSectionSeen, resolveSection } from './route.js';

// support.<domain> opens the support-only desk (VA login). See docs/SUPPORT_LOGIN.md.
const SUPPORT_HOST = typeof window !== 'undefined' && /^support\./i.test(window.location.hostname);

function readRoute() {
  const parts = hashParts(window.location.hash);
  const section = SUPPORT_HOST && !parts.length ? 'support' : resolveSection(window.location.hash);
  if (parts[0] === 'queue') window.location.hash = '#imports';
  return { section, parts };
}

export function App() {
  const [route, setRoute] = useState(readRoute);
  const section = route.section;
  const [gate, setGate] = useState('checking');
  const [password, setPassword] = useState('');
  const [gateError, setGateError] = useState('');
  const [attempt, setAttempt] = useState(0);
  // 'owner' | 'support' | null (unknown). Support role sees only the Support queue.
  const [role, setRole] = useState(null);
  const restricted = role ? role === 'support' : SUPPORT_HOST;
  // Support role: the queue and the returns helper only.
  const supportSection = section === 'returns' ? 'returns' : 'support';
  const shown = restricted ? supportSection : section;

  useEffect(() => {
    if (restricted && section !== 'support' && section !== 'returns') window.location.hash = '#support';
  }, [restricted, section]);

  useEffect(() => {
    const onHash = () => setRoute(readRoute());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    const titles = {
      imports: 'Imports',
      picks: 'AI Picks',
      catalog: '1688 Catalog',
      spy: 'Spy',
      finds: 'Finds',
      mine: 'My Feeds',
      meta: 'Meta Launch',
      ads: 'Performance',
      tracking: 'Tracking',
      labels: 'Labels',
      lookup: 'Lookup',
      pnl: 'P&L',
      command: 'Command Center',
      pulse: 'Live Pulse',
      attribution: 'Attribution',
      support: 'Support',
      returns: 'Returns & claims',
      'support-settings': 'Support Settings',
      prompts: 'Prompts',
      copy: 'Copy',
      settings: 'Store Settings',
      approve: 'Approval',
      studio: 'Studio',
      snippets: 'Snippets',
    };
    document.title = `${titles[shown]} · MOAR Import`;
    markSectionSeen(shown);
  }, [shown]);

  useEffect(() => {
    let cancel = false;
    api('/api/desk-session')
      .then((session) => {
        if (cancel) return;
        setRole(session.role === 'support' ? 'support' : 'owner');
        setGate('open');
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
        <h1>Sign in</h1>
        <p>Enter your password.</p>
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
        <button className="btn" type="submit">Sign in</button>
      </form>
    );
  }

  if (restricted) {
    return (
      <Shell section={supportSection} role="support">
        {supportSection === 'returns' ? <ReturnsPage /> : <SupportPage />}
      </Shell>
    );
  }

  return (
    <Shell section={section} role={role || 'owner'}>
      {section === 'imports' && <ImportsPage />}
      {section === 'picks' && <ShelfPage />}
      {section === 'catalog' && <AiPicksPage />}
      {section === 'mine' && <MyFeeds />}
      {section === 'spy' && <SpyPage route={route.parts} />}
      {section === 'finds' && <FindsPage />}
      {section === 'ads' && <AdsPage route={route.parts} />}
      {section === 'tracking' && <TrackingPage />}
      {section === 'meta' && <MetaLaunchPage />}
      {section === 'lookup' && <LookupPage />}
      {section === 'pnl' && <PnlDesk />}
      {section === 'command' && <CommandCenter />}
      {section === 'pulse' && <PulsePage />}
      {section === 'attribution' && <AttributionPage />}
      {section === 'labels' && <LabelsPage route={route.parts} />}
      {section === 'support' && <SupportPage />}
      {section === 'returns' && <ReturnsPage />}
      {section === 'support-settings' && <SupportSettings />}
      {section === 'prompts' && <PromptsPage />}
      {section === 'copy' && <CopyPage />}
      {section === 'settings' && <SettingsPage route={route.parts} />}
      {section === 'approve' && <ApprovePage />}
      {section === 'studio' && <StudioPage />}
      {section === 'snippets' && <SnippetsPage />}
    </Shell>
  );
}
