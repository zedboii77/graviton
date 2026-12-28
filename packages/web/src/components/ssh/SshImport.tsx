import { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { SshConfigImportCandidate, SshHost } from '@graviton/shared';
import { api } from '../../lib/api';

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Pick hosts from ~/.ssh/config on the machine that runs Graviton. */
export function SshImport({ onImported, onClose }: { onImported: (host: SshHost) => void; onClose: () => void }) {
  const [found, setFound] = useState<SshConfigImportCandidate[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let stale = false;
    api.discoverSshConfig().then(
      (list) => {
        if (stale) return;
        setFound(list);
        setPicked(new Set(list.filter((c) => !c.alreadyExists).map((c) => c.name)));
      },
      (err) => {
        if (stale) return;
        setFound([]);
        setErrors([messageOf(err)]);
      },
    );
    return () => {
      stale = true;
    };
  }, []);

  const importPicked = async () => {
    setBusy(true);
    const failed: string[] = [];
    const done = new Set<string>();
    for (const c of found ?? []) {
      if (c.alreadyExists || !picked.has(c.name)) continue;
      const { alreadyExists: _, ...input } = c;
      try {
        onImported(await api.createSshHost(input));
        done.add(c.name);
      } catch (err) {
        failed.push(`${c.name}: ${messageOf(err)}`);
      }
    }
    setBusy(false);
    if (failed.length === 0) {
      onClose();
      return;
    }
    // Leave only what still needs attention ticked.
    setErrors(failed);
    setFound((list) => (list ?? []).map((c) => (done.has(c.name) ? { ...c, alreadyExists: true } : c)));
    setPicked((set) => new Set([...set].filter((name) => !done.has(name))));
  };

  return (
    <div className="ssh">
      <header className="pform-head">
        <button type="button" className="icon-btn" title="Back" aria-label="Back to hosts" onClick={onClose}>
          <ArrowLeft size={17} strokeWidth={1.6} />
        </button>
        <strong>Import from ~/.ssh/config</strong>
      </header>
      <div className="pform-body">
        {!found ? (
          <p className="ssh-privacy" role="status">
            Reading the file…
          </p>
        ) : found.length === 0 && errors.length === 0 ? (
          <div className="panel-empty">
            <strong>No hosts to import</strong>
            <span>There is no ~/.ssh/config on the machine that runs Graviton, or it lists no hosts.</span>
          </div>
        ) : (
          found.map((c) => (
            <label key={c.name} className="ssh-pick">
              <input
                type="checkbox"
                disabled={c.alreadyExists || busy}
                checked={!c.alreadyExists && picked.has(c.name)}
                onChange={() =>
                  setPicked((set) => {
                    const next = new Set(set);
                    if (!next.delete(c.name)) next.add(c.name);
                    return next;
                  })
                }
              />
              <span>
                {c.name}
                <small>
                  {c.username}@{c.host}
                  {c.port !== 22 && `:${c.port}`}
                </small>
              </span>
              {c.alreadyExists && <small>Already added</small>}
            </label>
          ))
        )}
      </div>
      <footer className="pform-foot">
        {errors.length > 0 && <p role="alert">{errors.join(' ')}</p>}
        <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || picked.size === 0}
          onClick={() => void importPicked()}
        >
          {busy ? 'Importing…' : picked.size > 0 ? `Import ${picked.size}` : 'Import'}
        </button>
      </footer>
    </div>
  );
}
