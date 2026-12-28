import { useEffect, useRef, useState } from 'react';
import { ArrowUp } from 'lucide-react';
import type { SwarmActionResult, SwarmSnapshot, SwarmWorker } from '@graviton/shared';
import { api } from '../../lib/api';
import { formatDuration } from '../../lib/format';

export type Notify = (message: string, tone?: 'info' | 'error') => void;

export const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** Agents of the two kinds can share an id, so both parts are needed to tell them apart. */
export const keyOf = (w: SwarmWorker) => `${w.source}:${w.id}`;

/** An agent that asked for permission reports "waiting", like one that has simply finished its turn. */
export const needsApproval = (w: SwarmWorker) =>
  w.source === 'cswarm' && w.status === 'waiting' && /waiting for permission/i.test(w.currentStep ?? '');

export type AgentGroup = 'attention' | 'working' | 'waiting' | 'closed';

export function groupOf(w: SwarmWorker): AgentGroup {
  if (needsApproval(w) || w.status === 'error') return 'attention';
  if (w.status === 'running') return 'working';
  return w.status === 'waiting' ? 'waiting' : 'closed';
}

export function statusText(w: SwarmWorker): string {
  if (needsApproval(w)) return 'Needs your approval';
  switch (w.status) {
    case 'running':
      return 'Working';
    case 'waiting':
      return w.source === 'cswarm' ? 'Ready for more' : 'Waiting';
    case 'done':
      return 'Finished';
    case 'error':
      return 'Failed';
    case 'canceled':
      return 'Canceled';
    case 'stopped':
      return 'Interrupted';
    default:
      return 'Closed';
  }
}

/** The one line that says most about an agent right now. */
export function agentLine(w: SwarmWorker): string {
  const first = (text?: string) => text?.trim().split('\n')[0];
  if (needsApproval(w)) return 'Waiting for you to approve a step in the chat';
  if (w.status === 'error') return first(w.error) || first(w.summary) || '';
  const now = w.status === 'running' ? first(w.currentStep) : undefined;
  return now || first(w.task) || first(w.summary) || first(w.brief) || first(w.currentStep) || '';
}

export function StatusBall({ worker }: { worker: SwarmWorker }) {
  const tone = needsApproval(worker)
    ? 'waiting_permission'
    : { running: 'running', error: 'error', waiting: 'idle' }[worker.status as string] ?? 'closed';
  return <span className={`session-ball is-${tone}`} role="img" aria-label={statusText(worker)} />;
}

const clock = (s: number) => (s < 60 ? `${Math.floor(s)}s` : formatDuration(s));

/** Time worked so far. Only this text re-renders each second, not the whole list. */
export function Elapsed({ worker }: { worker: SwarmWorker }) {
  const running = worker.status === 'running';
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [running]);

  const { startedAt, finishedAt } = worker;
  if (!startedAt || startedAt <= 0) return null;
  const end = running ? now : finishedAt;
  if (!end || end <= startedAt) return null;
  return <span className="swarm-time">{clock((end - startedAt) / 1000)}</span>;
}

/** Runs an action, applies the board it returns, and reports a failure. Resolves to null when it failed. */
export type RunAction = (
  what: string,
  action: () => Promise<SwarmActionResult>,
) => Promise<SwarmActionResult | null>;

export function makeRunAction(onSnapshot: (s: SwarmSnapshot) => void, onNotify: Notify): RunAction {
  return async (what, action) => {
    try {
      const res = await action();
      if (res.snapshot) onSnapshot(res.snapshot);
      return res;
    } catch (err) {
      onNotify(`${what}: ${messageOf(err)}`, 'error');
      return null;
    }
  };
}

export async function sendToAgent(
  sessionId: string,
  worker: SwarmWorker,
  message: string,
  run: RunAction,
  onNotify: Notify,
): Promise<boolean> {
  const res = await run(`Your message did not reach ${worker.name}`, () =>
    api.messageSwarmWorker(sessionId, worker.id, {
      source: worker.source,
      message,
      workerName: worker.name,
      // Always allowed to join a turn in progress. The agent can start or finish one, or be
      // waiting for an approval, between the last update and this message.
      ...(worker.source === 'cswarm' ? { steer: true } : {}),
    }),
  );
  if (!res) return false;
  onNotify(res.routedVia === 'coordinator' ? `The main agent will pass this on to ${worker.name}` : `Sent to ${worker.name}`);
  return true;
}

/** Message field shared by the group and single agent views. Text stays put if sending fails. */
export function MessageBox({
  value,
  label,
  placeholder,
  hint,
  onChange,
  onSend,
  children,
}: {
  value: string;
  label: string;
  placeholder: string;
  hint?: string;
  onChange: (text: string) => void;
  onSend: (text: string) => Promise<boolean>;
  children?: React.ReactNode;
}) {
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
  }, [value]);

  const send = async () => {
    const text = value.trim();
    if (!text || sending) return;
    setSending(true);
    const ok = await onSend(text);
    setSending(false);
    if (ok) onChange('');
  };

  return (
    <div className="swarm-box" onClick={(e) => e.target === e.currentTarget && ref.current?.focus()}>
      {children}
      <textarea
        ref={ref}
        rows={1}
        value={value}
        readOnly={sending}
        aria-label={label}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          void send();
        }}
      />
      <button
        type="button"
        className="swarm-send"
        disabled={!value.trim() || sending}
        aria-label={sending ? 'Sending' : 'Send'}
        title={sending ? 'Sending…' : 'Send'}
        onClick={() => void send()}
      >
        <ArrowUp size={16} strokeWidth={2.2} />
      </button>
      {hint && <p>{hint}</p>}
    </div>
  );
}
