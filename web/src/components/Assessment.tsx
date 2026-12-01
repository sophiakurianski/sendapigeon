import { useEffect, useRef, useState } from 'react';
import { api, recommendedAction, type AiStatus, type Assessment, type Person } from '../api';

export const actionLabels = { reach_out: 'Reach out', follow_up: 'Follow up', nurture: 'Nurture', do_not_contact: 'Do not contact', review: 'Review first' };
const labels: Record<string, string> = {
  ...actionLabels, unlikely: 'Unlikely buyer', possible: 'Possible buyer', likely: 'Likely buyer', unknown: 'Not enough information',
  poor: 'Poor fit', partial: 'Partial fit', strong: 'Strong fit', positive: 'Positive', neutral: 'Neutral', mixed: 'Mixed', negative: 'Negative', pursue: 'Pursue', pass: 'Pass',
};
function needsReview(a: Assessment) { return recommendedAction(a) === 'review'; }
function noOutreach(a: Assessment) { return recommendedAction(a) === 'do_not_contact'; }

export function AssessmentBadge({ assessment }: { assessment?: Assessment }) {
  if (!assessment) return null;
  return <span className="ai-badge" title={`Jev assessment · ${new Date(assessment.assessedAt).toLocaleString()} · open to review`}>
    Jev · {actionLabels[recommendedAction(assessment)]}
  </span>;
}

export function AiSettings({ onChange }: { onChange?: (status: AiStatus) => void }) {
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [context, setContext] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let cancelled = false;
    api.aiSettings().then((value) => {
      if (cancelled) return;
      setStatus(value); setContext(value.productContext); onChange?.(value);
    }).catch((e) => { if (!cancelled) setMessage(e.message); });
    return () => { cancelled = true; };
  }, [onChange]);
  return <details className="ai-settings">
    <summary>Jev settings {status && <small>· {status.configured ? 'Connected' : 'API key needed'}</small>}</summary>
    <form className="composer" onSubmit={async (event) => {
      event.preventDefault(); setBusy(true); setMessage('');
      try { const next = await api.saveAiSettings(context); setStatus(next); onChange?.(next); setMessage('Product context saved. Reassess existing ratings to use it.'); }
      catch (e) { setMessage((e as Error).message); } finally { setBusy(false); }
    }}>
      {status && !status.configured && <p>Set <code>TYPESAFE_API_KEY</code> in the project’s <code>.env</code> file or server environment, then restart the server. Get a key from <a href="https://console.typesafe.ai" target="_blank" rel="noreferrer">TypeSafe</a>.</p>}
      <label><span>What are you selling, and to whom?</span>
        <textarea rows={4} maxLength={6000} value={context} onChange={(e) => setContext(e.target.value)} placeholder="Product, ideal customer, problems you solve, pricing, and reasons someone would not be a fit." />
      </label>
      <p>Assessments send the selected contact’s business profile, linked notes and deals, and this context to TypeSafe AI. Fit describes this prospect’s match to your product.</p>
      <button className="btn ghost" disabled={busy || !status}>{busy ? 'Saving…' : 'Save product context'}</button>
      {message && <p role="status">{message}</p>}
    </form>
  </details>;
}

export function AssessmentPanel({ kind, id, assessment, stale, reload }: {
  kind: 'person' | 'note'; id: string; assessment?: Assessment; stale?: boolean; reload: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [status, setStatus] = useState<AiStatus | null>(null);
  const run = async (todo = false) => {
    setBusy(true); setMessage('');
    try {
      if (todo) { const result = await api.assessmentTodo(id); setMessage(result.done ? 'This suggested todo is already completed.' : `Todo ready: ${result.title}`); }
      else { await api.assess(kind, id); setMessage('Assessment saved.'); }
      reload();
    } catch (e) { setMessage((e as Error).message); } finally { setBusy(false); }
  };
  const fields = [['buyer', 'Buyer intent'], ['fit', 'Product fit'], ['vibe', 'Conversation vibe'], ['pursuit', 'Worth pursuing'], ['action', 'Next action']] as const;
  return <section className="ai-panel" aria-label="Jev assessment">
    <div className="ai-panel-head"><h3>Jev assessment</h3>
      <button className="btn ghost" disabled={busy || !status?.configured} onClick={() => void run()}>{busy ? 'Working…' : assessment ? 'Reassess' : kind === 'person' ? 'Classify person' : 'Rate conversation'}</button>
    </div>
    {stale && <p className="ai-warning">The source or product context has changed. Reassess before using these ratings.</p>}
    {!assessment ? <p>Get buyer intent, product fit, the conversation vibe, and a suggested next step.</p> : <>
      <div className="ai-ratings">{fields.map(([key, title]) => <div key={key}>
        <small>{title}</small><strong>{labels[assessment[key].value]}</strong>
        <span>{Math.round(assessment[key].confidence * 100)}% model confidence</span>
      </div>)}</div>
      <p className="ai-meta">Assessed {new Date(assessment.assessedAt).toLocaleString()} · {assessment.noteIds.length} linked {assessment.noteIds.length === 1 ? 'note' : 'notes'}</p>
      {kind === 'person' && (noOutreach(assessment) ? <p>No outreach recommended.</p> : <button className="btn ghost" disabled={busy || stale} onClick={() => void run(true)}>
        {needsReview(assessment) ? 'Add review todo' : 'Add suggested todo'}
      </button>)}
    </>}
    {message && <p role="status">{message}</p>}
    <AiSettings onChange={setStatus} />
  </section>;
}

export function BulkAssessment({ people, refresh }: { people: Person[]; refresh: () => void }) {
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [withTodos, setWithTodos] = useState(true);
  const [progress, setProgress] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const stopped = useRef(false);
  useEffect(() => { stopped.current = false; return () => { stopped.current = true; }; }, []);
  const run = async () => {
    const queue = [...people];
    const total = queue.length;
    let finished = 0;
    let failed = 0;
    stopped.current = false; setBusy(true); setErrors([]); setProgress(`0 / ${total} assessed`);
    await Promise.all(Array.from({ length: Math.min(3, total) }, async () => {
      while (queue.length && !stopped.current) {
        const person = queue.shift()!;
        try {
          const result = await api.assess('person', person.id);
          if (withTodos && !noOutreach(result)) await api.assessmentTodo(person.id);
        } catch (e) { failed++; setErrors((items) => [...items, `${person.name}: ${(e as Error).message}`]); }
        finished++; setProgress(`${finished} / ${total} processed${failed ? ` · ${failed} need attention` : ''}`);
      }
    }));
    if (stopped.current) setProgress(`Stopped · ${finished} / ${total} processed`);
    setBusy(false); refresh();
  };
  return <section className="ai-bulk" aria-label="Classify people with Jev">
    <div className="ai-panel-head"><div><h3>Who’s worth a follow-up?</h3><p>Classify the people shown below with Jev.</p></div>
      <button className="btn" disabled={busy || !people.length || !status?.configured} onClick={() => void run()}>{busy ? 'Classifying…' : `Classify ${people.length} ${people.length === 1 ? 'person' : 'people'}`}</button>
    </div>
    <label className="ai-todo-option"><input type="checkbox" checked={withTodos} onChange={(e) => setWithTodos(e.target.checked)} disabled={busy} /> Add suggested todos · uncertain prospects get a review task</label>
    {busy && <button className="btn ghost" onClick={() => { stopped.current = true; }}>Stop after current requests</button>}
    {progress && <p role="status">{progress}</p>}
    {!!errors.length && <details><summary>{errors.length} issues</summary><ul>{errors.map((error, i) => <li key={i}>{error}</li>)}</ul></details>}
    <AiSettings onChange={setStatus} />
  </section>;
}
