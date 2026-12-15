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
import { ImportsPage } from './importv2/ImportsPage.jsx';
import { AiPicksPage } from './importv2/AiPicksPage.jsx';
import { ShelfPage } from './ShelfPage.jsx';
import { OverviewPage } from './OverviewPage.jsx';
import { LookupPage } from './lookup/LookupPage.jsx';
import { MetaLaunchPage } from './meta/MetaLaunchPage.jsx';
import { PnlPanel } from './PnlPanel.jsx';
import { CommandCenter } from './CommandCenter.jsx';
import { AttributionPage } from './AttributionPage.jsx';

const SECTIONS = ['overview', 'imports', 'picks', 'catalog', 'mine', 'spy', 'finds', 'meta', 'ads', 'tracking', 'labels', 'lookup', 'pnl', 'command', 'attribution', 'support', 'support-settings', 'prompts', 'copy', 'settings'];

function readRoute() {
  const parts = window.location.hash.replace('#', '').toLowerCase().split('/').filter(Boolean);
  let section = parts[0] || 'imports';
  if (section === 'queue') { section = 'imports'; window.location.hash = '#imports'; }
  if (!SECTIONS.includes(section)) section = 'imports';
  return { section, parts };
}

export function App() {
  const [route, setRoute] = useState(readRoute);
  const section = route.section;
  const [gate, setGate] = useState('checking');
  const [password, setPassword] = useState('');
  const [gateError, setGateError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const onHash = () => setRoute(readRoute());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    const titles = {
      overview: 'Overview',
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
      attribution: 'Attribution',
      support: 'Support',
      'support-settings': 'Support Settings',
      prompts: 'Prompts',
      copy: 'Copy',
      settings: 'Store Settings',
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
      {section === 'overview' && <OverviewPage />}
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
      {section === 'pnl' && <PnlPanel />}
      {section === 'command' && <CommandCenter />}
      {section === 'attribution' && <AttributionPage />}
      {section === 'labels' && <LabelsPage route={route.parts} />}
      {section === 'support' && <SupportPage />}
      {section === 'support-settings' && <SupportSettings />}
      {section === 'prompts' && <PromptsPage />}
      {section === 'copy' && <CopyPage />}
      {section === 'settings' && <SettingsPage route={route.parts} />}
    </Shell>
  );
}
