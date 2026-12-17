import { useEffect, useState } from 'react';
import { api } from '../api.js';

const FIELDS = [
  ['display_name', 'Store name (shown to customers)', 'text'],
  ['support_email', 'Send From / receive at', 'text'],
  ['aliases', 'Extra inbound addresses (comma separated)', 'text'],
  ['signature', 'Signature', 'text'],
  ['return_address', 'Return address', 'textarea'],
  ['refund_policy_url', 'Refund policy URL', 'text'],
  ['ships_from_statement', 'Ships-from statement', 'textarea'],
  ['delay_code', 'Delay code', 'text'],
  ['delay_code_pct', 'Delay code %', 'number'],
  ['ladder_first_pct', 'First offer %', 'number'],
  ['ladder_label_pct', 'Label-request offer %', 'number'],
  ['cancel_window_hours', 'Cancel window (hours)', 'number'],
  ['return_window_days', 'Return window (days)', 'number'],
  ['delay_comp_threshold_days', 'Delay threshold (days)', 'number'],
  ['vip_order_value', 'VIP order value', 'number'],
  ['sla_hours', 'Reply SLA (hours)', 'number'],
  ['qa_sample_rate', 'QA sample rate (0–1)', 'number'],
  ['jurisdiction', 'Jurisdiction', 'text'],
  ['currency', 'Currency', 'text'],
  ['ai_disclosure_mode', 'AI disclosure (on_ask / footer / off)', 'text'],
  ['tone_profile', 'Tone', 'text'],
];

const SEND_AS_MARK = { verified: '✓ verified', missing: '✗ missing', unknown: '? unknown' };

export function SupportSettings() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  function flash(message) {
    setToast(message);
    setTimeout(() => setToast(''), 3500);
  }

  function load() {
    return api('/api/cs/stores').then(setData).catch((err) => setError(err.message || 'Could not load support settings.'));
  }

  useEffect(() => { load(); }, []);

  if (error) return <p className="spy2-error" role="alert">{error}</p>;
  if (!data) return <p className="spy2-empty">Loading…</p>;

  const owners = data.stores.filter((store) => !store.mailbox_slug);
  const nameOf = (slug) => data.stores.find((s) => s.store_slug === slug)?.display_name || slug;

  return (
    <div className="cs-settings">
      {data.mock ? <p className="ads-sample cs-mock">Sample mail mode — nothing real connects or sends.</p> : null}

      {data.mailboxes.map((mailbox) => (
        <MailboxCard
          key={mailbox.mailbox_slug}
          mailbox={mailbox}
          ownerName={nameOf(mailbox.mailbox_slug)}
          nameOf={nameOf}
          gmailClientSet={data.gmail_client_set}
          onError={flash}
        />
      ))}

      {data.stores.map((store) => (
        <StoreCard
          key={store.store_slug}
          store={store}
          owners={owners}
          nameOf={nameOf}
          gmailClientSet={data.gmail_client_set}
          onSaved={() => { load(); flash('Saved'); }}
          onError={flash}
        />
      ))}

      {data.available_stores?.length ? (
        <AddStore available={data.available_stores} owners={owners} onAdded={() => { load(); flash('Store added'); }} onError={flash} />
      ) : null}

      <Team onError={flash} />
      <Macros stores={data.stores} onError={flash} />
      {toast ? <div className="spy2-toast">{toast}</div> : null}
    </div>
  );
}

function MailboxCard({ mailbox, ownerName, nameOf, gmailClientSet, onError }) {
  const gmail = mailbox.gmail || {};
  const sendAs = mailbox.send_as;

  async function connect() {
    try {
      const body = await api(`/api/cs/gmail/start?store=${mailbox.mailbox_slug}`);
      window.location.href = body.url;
    } catch (err) {
      onError(err.message || 'Gmail OAuth is not configured');
    }
  }

  return (
    <section className="cs-store cs-mailbox">
      <header className="cs-store-head">
        <div>
          <h2>Mailbox · {ownerName}</h2>
          <p className="cs-dim">One Gmail inbox serves {mailbox.stores.map(nameOf).join(' + ')}. Mail is filed by the address it was sent to; replies go out From that store&apos;s address.</p>
        </div>
      </header>
      <p className="cs-gmail">
        Gmail:{' '}
        {gmail.connected ? <b className="good">{gmail.email || 'connected'}</b> : <span className="cs-dim">not connected</span>}
        {gmail.last_error ? <span className="cs-risk"> · {gmail.last_error}{/invalid_grant/.test(gmail.last_error) ? ' (reconnect)' : ''}</span> : null}
        <button type="button" className="spy2-text" onClick={connect} disabled={!gmailClientSet}>{gmail.connected ? 'Reconnect' : 'Connect Gmail'}</button>
        {!gmailClientSet ? <span className="cs-dim"> set GMAIL_OAUTH_CLIENT_ID first</span> : null}
      </p>
      <table className="cs-sendas">
        <thead><tr><th>Send-as address</th><th>Store</th><th>Status</th></tr></thead>
        <tbody>
          {(sendAs?.addresses || []).map((row) => (
            <tr key={row.store_slug}>
              <td>{row.email || <span className="cs-dim">not set</span>}</td>
              <td className="cs-dim">{nameOf(row.store_slug)}</td>
              <td className={`cs-sendas-${row.status}`}>{SEND_AS_MARK[row.status] || row.status}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {sendAs && !sendAs.ok && sendAs.error ? <p className="cs-hint">{sendAs.error}. Add each address in Gmail › Settings › Accounts › Send mail as.</p> : null}
    </section>
  );
}

function StoreCard({ store, owners, nameOf, gmailClientSet, onSaved, onError }) {
  const [form, setForm] = useState(() => Object.fromEntries(FIELDS.map(([key]) => [key, store[key] ?? ''])));
  const [locale, setLocale] = useState(store.locale || 'en-US');
  const [mailbox, setMailbox] = useState(store.mailbox_slug || '');
  const [enabled, setEnabled] = useState(Boolean(store.enabled));
  const [claudeDrafting, setClaudeDrafting] = useState(store.claude_drafting !== 0);
  const [autoSend, setAutoSend] = useState(Boolean(store.auto_send_low_risk));
  const [saving, setSaving] = useState(false);

  const set = (key) => (event) => setForm((old) => ({ ...old, [key]: event.target.value }));

  async function save() {
    setSaving(true);
    try {
      const body = { ...form, enabled, claude_drafting: claudeDrafting, auto_send_low_risk: autoSend, locale, mailbox_slug: mailbox || null };
      for (const [key, , type] of FIELDS) {
        if (type === 'number') body[key] = Number(form[key]);
      }
      await api(`/api/cs/stores/${store.store_slug}`, { method: 'PUT', body });
      onSaved();
    } catch (err) {
      onError(err.message || 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  async function pickName() {
    setSaving(true);
    try {
      const body = await api(`/api/cs/stores/${store.store_slug}/pick-name`, { method: 'POST', body: {} });
      setForm((old) => ({ ...old, signature: body.store.signature }));
      onSaved();
    } catch (err) {
      onError(err.message || 'Could not pick a name');
    } finally {
      setSaving(false);
    }
  }

  const ownerChoices = owners.filter((owner) => owner.store_slug !== store.store_slug);

  return (
    <section className="cs-store">
      <header className="cs-store-head">
        <div>
          <h2>{store.display_name || nameOf(store.store_slug)}</h2>
          <p className="cs-dim">
            Agent <b>{store.agent_name}</b>
            <button type="button" className="ads-clear cs-pick" onClick={pickName} disabled={saving}>Pick a new name</button>
          </p>
        </div>
        <label className="cs-kill">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          Enabled
        </label>
        <label className="cs-kill" title="New tickets wait for a Claude draft; Gemini takes over after the fallback window.">
          <input type="checkbox" checked={claudeDrafting} onChange={(event) => setClaudeDrafting(event.target.checked)} />
          Claude drafts
        </label>
        <label className="cs-kill" title="Only simple WISMO replies with a tracking number and clean QA. Never refunds, cancellations, disputes or anything flagged. Manager only.">
          <input type="checkbox" checked={autoSend} onChange={(event) => setAutoSend(event.target.checked)} />
          Auto-send low-risk tracking replies — Off by default
        </label>
      </header>

      <div className="cs-grid">
        <label className="cs-field">
          <span>Language</span>
          <select value={locale} onChange={(event) => setLocale(event.target.value)}>
            <option value="en-US">American (en-US)</option>
            <option value="en-GB">British (en-GB)</option>
            <option value="de-DE">German (de-DE)</option>
            <option value="fr-FR">French (fr-FR)</option>
            <option value="es-ES">Spanish (es-ES)</option>
            <option value="nl-NL">Dutch (nl-NL)</option>
            <option value="it-IT">Italian (it-IT)</option>
          </select>
        </label>
        <label className="cs-field">
          <span>Mailbox</span>
          <select value={mailbox} onChange={(event) => setMailbox(event.target.value)}>
            <option value="">Own Gmail account</option>
            {ownerChoices.map((owner) => <option key={owner.store_slug} value={owner.store_slug}>Alias on {owner.display_name || owner.store_slug}</option>)}
          </select>
        </label>
        {FIELDS.map(([key, label, type]) => (
          <label key={key} className={`cs-field ${type === 'textarea' ? 'cs-field-wide' : ''}`}>
            <span>{label}</span>
            {type === 'textarea'
              ? <textarea rows={2} value={form[key]} onChange={set(key)} />
              : <input type={type} step={key === 'qa_sample_rate' ? '0.05' : undefined} value={form[key]} onChange={set(key)} />}
            {key === 'refund_policy_url' && store.refund_url_hint ? <small className="cs-hint">{store.refund_url_hint}</small> : null}
          </label>
        ))}
      </div>

      <div className="cs-actions">
        <button type="button" className="spy2-primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </section>
  );
}

function AddStore({ available, owners, onAdded, onError }) {
  const [slug, setSlug] = useState(available[0]?.slug || '');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [mailbox, setMailbox] = useState(owners[0]?.store_slug || '');
  const [locale, setLocale] = useState('en-US');
  const [saving, setSaving] = useState(false);

  async function add() {
    setSaving(true);
    try {
      const picked = available.find((row) => row.slug === slug);
      await api('/api/cs/stores', {
        method: 'POST',
        body: { store_slug: slug, display_name: name || picked?.name, support_email: email, mailbox_slug: mailbox || null, locale, currency: picked?.currency },
      });
      setName('');
      setEmail('');
      onAdded();
    } catch (err) {
      onError(err.message || 'Could not add the store');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="cs-store">
      <header className="cs-store-head"><div><h2>Add a store</h2><p className="cs-dim">Add it as another address on the same mailbox. No code change needed.</p></div></header>
      <div className="cs-grid">
        <label className="cs-field"><span>Store</span>
          <select value={slug} onChange={(event) => setSlug(event.target.value)}>
            {available.map((row) => <option key={row.slug} value={row.slug}>{row.name || row.slug}</option>)}
          </select>
        </label>
        <label className="cs-field"><span>Name shown to customers</span><input type="text" value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label className="cs-field"><span>Send From / receive at</span><input type="text" placeholder="support@store.com" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
        <label className="cs-field"><span>Mailbox</span>
          <select value={mailbox} onChange={(event) => setMailbox(event.target.value)}>
            <option value="">Own Gmail account</option>
            {owners.map((owner) => <option key={owner.store_slug} value={owner.store_slug}>Alias on {owner.display_name || owner.store_slug}</option>)}
          </select>
        </label>
        <label className="cs-field"><span>Language</span>
          <select value={locale} onChange={(event) => setLocale(event.target.value)}>
            <option value="en-US">American (en-US)</option>
            <option value="en-GB">British (en-GB)</option>
            <option value="de-DE">German (de-DE)</option>
            <option value="fr-FR">French (fr-FR)</option>
            <option value="es-ES">Spanish (es-ES)</option>
            <option value="nl-NL">Dutch (nl-NL)</option>
            <option value="it-IT">Italian (it-IT)</option>
          </select>
        </label>
      </div>
      <div className="cs-actions"><button type="button" className="spy2-primary" disabled={saving || !slug} onClick={add}>{saving ? 'Adding…' : 'Add store'}</button></div>
    </section>
  );
}

function Macros({ stores, onError }) {
  const [macros, setMacros] = useState(null);
  const [editing, setEditing] = useState(null); // { id?, title, body, store_slug }

  const reload = () => api('/api/cs/macros').then((body) => setMacros(body.macros)).catch((err) => onError(err.message || 'Could not load macros'));
  useEffect(() => { reload(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function save() {
    try {
      const payload = { title: editing.title, body: editing.body, store_slug: editing.store_slug || null };
      if (editing.id) await api(`/api/cs/macros/${editing.id}`, { method: 'PUT', body: payload });
      else await api('/api/cs/macros', { method: 'POST', body: payload });
      setEditing(null);
      reload();
    } catch (err) {
      onError(err.message || 'Could not save the macro');
    }
  }

  async function remove(id) {
    try {
      await api(`/api/cs/macros/${id}`, { method: 'DELETE' });
      if (editing?.id === id) setEditing(null);
      reload();
    } catch (err) {
      onError(err.message || 'Could not delete the macro');
    }
  }

  const label = (slug) => (slug ? stores.find((s) => s.store_slug === slug)?.display_name || slug : 'All stores');

  return (
    <section className="cs-store cs-macros">
      <header className="cs-store-head">
        <div><h2>Macros</h2><p className="cs-dim">Canned text that drops into the reply box. Use {'{{order_number}}'}, {'{{tracking_url}}'}, {'{{return_address}}'} and friends. Macros never send.</p></div>
        <button type="button" className="spy2-text" onClick={() => setEditing({ title: '', body: '', store_slug: '' })}>New macro</button>
      </header>
      {macros === null ? <p className="spy2-empty">Loading…</p> : (
        <ul className="cs-macro-list">
          {macros.map((macro) => (
            <li key={macro.id}>
              <button type="button" className="cs-macro-row" onClick={() => setEditing({ id: macro.id, title: macro.title, body: macro.body, store_slug: macro.store_slug || '' })}>
                <b>{macro.title}</b><span className="cs-dim">{label(macro.store_slug)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {editing ? (
        <div className="cs-macro-edit">
          <label className="cs-field"><span>Title</span><input type="text" value={editing.title} onChange={(event) => setEditing({ ...editing, title: event.target.value })} /></label>
          <label className="cs-field"><span>Store</span>
            <select value={editing.store_slug} onChange={(event) => setEditing({ ...editing, store_slug: event.target.value })}>
              <option value="">All stores</option>
              {stores.map((s) => <option key={s.store_slug} value={s.store_slug}>{s.display_name || s.store_slug}</option>)}
            </select>
          </label>
          <label className="cs-field cs-field-wide"><span>Text</span><textarea rows={5} value={editing.body} onChange={(event) => setEditing({ ...editing, body: event.target.value })} /></label>
          <div className="cs-actions">
            <button type="button" className="spy2-primary" onClick={save} disabled={!editing.title.trim() || !editing.body.trim()}>Save macro</button>
            {editing.id ? <button type="button" className="ghost cs-danger" onClick={() => remove(editing.id)}>Delete</button> : null}
            <button type="button" className="ghost" onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

// Team: VAs and managers for the "Working as" picker. A workflow role, not a security boundary.
function Team({ onError }) {
  const [agents, setAgents] = useState(null);
  const [name, setName] = useState('');
  const [role, setRole] = useState('va');

  const load = () => api('/api/cs/agents').then((body) => setAgents(body.agents)).catch((err) => onError(err.message || 'Could not load the team'));
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function change(id, patch) {
    try {
      await api(`/api/cs/agents/${id}`, { method: 'PUT', body: patch });
      await load();
    } catch (err) {
      onError(err.message || 'Could not save');
    }
  }

  async function add(event) {
    event.preventDefault();
    if (!name.trim()) return;
    try {
      await api('/api/cs/agents', { method: 'POST', body: { name: name.trim(), role } });
      setName('');
      await load();
    } catch (err) {
      onError(err.message || 'Could not add');
    }
  }

  return (
    <section className="cs-store cs-team">
      <header className="cs-store-head">
        <div>
          <h2>Team</h2>
          <p className="cs-dim">Pick who you are with &ldquo;Working as&rdquo; on the Support page. Roles shape the workflow (VAs cannot approve money actions); everyone still shares the admin password, so this is not a security boundary.</p>
        </div>
      </header>
      <ul className="cs-team-rows">
        {(agents || []).map((agent) => (
          <li key={agent.id} className={agent.active ? '' : 'cs-dim'}>
            <input type="text" defaultValue={agent.name} aria-label="Name" onBlur={(event) => { if (event.target.value.trim() && event.target.value !== agent.name) change(agent.id, { name: event.target.value }); }} />
            <select value={agent.role} aria-label="Role" onChange={(event) => change(agent.id, { role: event.target.value })}>
              <option value="va">VA</option>
              <option value="manager">Manager</option>
            </select>
            <label className="cs-kill"><input type="checkbox" checked={Boolean(agent.active)} onChange={(event) => change(agent.id, { active: event.target.checked })} />Active</label>
          </li>
        ))}
        {agents && !agents.length ? <li className="cs-dim">No team members yet.</li> : null}
      </ul>
      <form className="cs-team-add" onSubmit={add}>
        <input type="text" value={name} placeholder="Name" aria-label="New member name" onChange={(event) => setName(event.target.value)} />
        <select value={role} aria-label="New member role" onChange={(event) => setRole(event.target.value)}>
          <option value="va">VA</option>
          <option value="manager">Manager</option>
        </select>
        <button type="submit" className="spy2-text" disabled={!name.trim()}>Add</button>
      </form>
    </section>
  );
}
