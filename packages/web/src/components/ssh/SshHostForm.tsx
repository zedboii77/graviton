import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, Eye, EyeOff, Upload } from 'lucide-react';
import type { SshAuthType, SshHost, SshHostInput, SshStrictHostKeyChecking } from '@graviton/shared';
import { api } from '../../lib/api';
import { ConfirmDialog } from '../files/ConfirmDialog';

interface FormState {
  name: string;
  host: string;
  port: string;
  username: string;
  authType: SshAuthType;
  privateKey: string;
  keyPath: string;
  password: string;
  passphrase: string;
  clearPassphrase: boolean;
  jumpHost: string;
  defaultDir: string;
  tags: string;
  notes: string;
  strictHostKeyChecking: SshStrictHostKeyChecking;
}

const AUTH_OPTIONS: Array<{ id: SshAuthType; label: string }> = [
  { id: 'key', label: 'Key' },
  { id: 'key_path', label: 'Key file' },
  { id: 'password', label: 'Password' },
  { id: 'agent', label: 'SSH agent' },
];

const MAX_KEY_BYTES = 64_000;

function initialForm(h: SshHost | null): FormState {
  return {
    name: h?.name ?? '',
    host: h?.host ?? '',
    port: String(h?.port ?? 22),
    username: h?.username ?? '',
    authType: h?.authType ?? 'key',
    // Secrets never come back from the server; leaving them blank keeps what is saved.
    privateKey: '',
    keyPath: h?.keyPath ?? '',
    password: '',
    passphrase: '',
    clearPassphrase: false,
    jumpHost: h?.jumpHost ?? '',
    defaultDir: h?.defaultDir ?? '',
    tags: (h?.tags ?? []).join(', '),
    notes: h?.notes ?? '',
    strictHostKeyChecking: h?.strictHostKeyChecking ?? 'accept-new',
  };
}

/** A half-filled form, kept in memory only, for when another panel section is opened. */
let unfinished: { hostId: string | null; form: FormState } | null = null;
export const unfinishedHostId = (): string | null | undefined => unfinished?.hostId;

function Field({
  label,
  optional,
  hint,
  action,
  children,
}: {
  label: string;
  optional?: boolean;
  hint?: ReactNode;
  action?: ReactNode;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="ssh-field">
      <div className="ssh-label">
        <label htmlFor={id}>
          {label}
          {optional && <small> optional</small>}
        </label>
        {action}
      </div>
      {children(id)}
      {hint && <p>{hint}</p>}
    </div>
  );
}

function SecretInput({
  id,
  value,
  onChange,
  ...rest
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  required?: boolean;
}) {
  const [shown, setShown] = useState(false);
  return (
    <div className="ssh-secret">
      <input
        id={id}
        type={shown ? 'text' : 'password'}
        className="field-input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="new-password"
        spellCheck={false}
        {...rest}
      />
      <button type="button" className="icon-btn" aria-label={shown ? 'Hide' : 'Show'} onClick={() => setShown(!shown)}>
        {shown ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </div>
  );
}

export function SshHostForm({
  host,
  onSaved,
  onClose,
}: {
  /** Null adds a new host. */
  host: SshHost | null;
  onSaved: (host: SshHost) => void;
  onClose: () => void;
}) {
  const [start] = useState(() => initialForm(host));
  const [form, setForm] = useState<FormState>(() =>
    unfinished && unfinished.hostId === (host?.id ?? null) ? unfinished.form : start,
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [moreOpen] = useState(
    Boolean(form.defaultDir || form.jumpHost || form.tags || form.notes || form.strictHostKeyChecking !== 'accept-new'),
  );
  const fileRef = useRef<HTMLInputElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  const dirty = (Object.keys(start) as Array<keyof FormState>).some((k) => form[k] !== start[k]);
  useEffect(() => {
    unfinished = dirty ? { hostId: host?.id ?? null, form } : null;
  }, [dirty, form, host?.id]);
  useEffect(() => {
    errorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [error]);

  const set = (change: Partial<FormState>) => {
    setForm((f) => ({ ...f, ...change }));
    setError(null);
  };
  const text = (key: 'name' | 'host' | 'username' | 'keyPath' | 'jumpHost' | 'defaultDir' | 'tags') => ({
    className: 'field-input',
    value: form[key],
    onChange: (e: { target: { value: string } }) => set({ [key]: e.target.value }),
    spellCheck: false,
    autoCapitalize: 'off',
    autoComplete: 'off',
  });
  const leave = () => {
    unfinished = null;
    onClose();
  };
  const requestLeave = () => (dirty ? setConfirmLeave(true) : leave());

  const readKeyFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_KEY_BYTES) {
      setError('That file is over 64 KB, which is too large for a private key.');
      return;
    }
    const content = await file.text().catch(() => '');
    if (!/PRIVATE KEY/.test(content)) {
      setError(
        /^ssh-|^ecdsa-/.test(content)
          ? 'That is the public key. Choose the file without .pub at the end.'
          : 'That file does not look like a private key.',
      );
      return;
    }
    set({ privateKey: content });
  };

  const submit = async () => {
    if (saving) return;
    const port = Number(form.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError('The port has to be a number from 1 to 65535.');
      return;
    }
    if (form.authType === 'key' && !form.privateKey.trim() && !host?.hasPrivateKey) {
      setError('Paste a private key or choose a key file.');
      return;
    }
    const usesKey = form.authType === 'key' || form.authType === 'key_path';
    const input: SshHostInput = {
      name: form.name.trim(),
      host: form.host.trim(),
      port,
      username: form.username.trim(),
      authType: form.authType,
      strictHostKeyChecking: form.strictHostKeyChecking,
      jumpHost: form.jumpHost.trim() || undefined,
      defaultDir: form.defaultDir.trim() || undefined,
      notes: form.notes.trim() || undefined,
      tags: form.tags.split(',').map((t) => t.trim()).filter(Boolean),
      privateKey: (form.authType === 'key' && form.privateKey.trim() && form.privateKey) || undefined,
      keyPath: (form.authType === 'key_path' && form.keyPath.trim()) || undefined,
      password: (form.authType === 'password' && form.password) || undefined,
      passphrase: (usesKey && form.passphrase) || undefined,
      clearPassphrase: (host && usesKey && form.clearPassphrase) || undefined,
    };
    setSaving(true);
    try {
      const saved = await (host ? api.updateSshHost(host.id, input) : api.createSshHost(input));
      unfinished = null;
      onSaved(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  const passphrase = (
    <Field label="Key passphrase" optional>
      {(id) => (
        <>
          <SecretInput
            id={id}
            value={form.passphrase}
            onChange={(v) => set({ passphrase: v, clearPassphrase: false })}
            placeholder={host?.hasPassphrase && !form.clearPassphrase ? 'Saved. Leave blank to keep it.' : ''}
          />
          {host?.hasPassphrase && (
            <label className="ssh-check">
              <input
                type="checkbox"
                checked={form.clearPassphrase}
                onChange={(e) => set({ clearPassphrase: e.target.checked, passphrase: '' })}
              />
              Remove the saved passphrase
            </label>
          )}
        </>
      )}
    </Field>
  );

  return (
    <form
      className="ssh"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        // Otherwise the same key press also closes the question it opens.
        e.preventDefault();
        requestLeave();
      }}
    >
      <header className="ssh-head">
        <button type="button" className="icon-btn" title="Back" aria-label="Back to hosts" onClick={requestLeave}>
          <ArrowLeft size={17} strokeWidth={1.6} />
        </button>
        <strong>{host ? `Edit ${host.name}` : 'Add a host'}</strong>
      </header>

      <div className="ssh-body">
        <Field
          label="Name"
          hint={
            <>
              Use it in a message as <code>@vm:{form.name.trim() || 'prod-api'}</code>
            </>
          }
        >
          {(id) => <input id={id} {...text('name')} placeholder="prod-api" required autoFocus />}
        </Field>
        <div className="ssh-address">
          <Field label="Address">
            {(id) => <input id={id} {...text('host')} placeholder="10.0.1.42" required />}
          </Field>
          <Field label="Port">
            {(id) => (
              <input
                id={id}
                className="field-input"
                inputMode="numeric"
                value={form.port}
                onChange={(e) => set({ port: e.target.value })}
                required
              />
            )}
          </Field>
        </div>
        <Field label="User name">{(id) => <input id={id} {...text('username')} placeholder="ubuntu" required />}</Field>

        <fieldset className="ssh-auth">
          <legend>Sign in with</legend>
          <div className="panel-switch" role="group">
            {AUTH_OPTIONS.map((o) => (
              <button key={o.id} type="button" aria-pressed={form.authType === o.id} onClick={() => set({ authType: o.id })}>
                {o.label}
              </button>
            ))}
          </div>
        </fieldset>

        {form.authType === 'key' && (
          <>
            <Field
              label="Private key"
              action={
                <button type="button" className="btn btn-ghost" onClick={() => fileRef.current?.click()}>
                  <Upload size={13} />
                  Choose file
                </button>
              }
            >
              {(id) => (
                <textarea
                  id={id}
                  className="field-input ssh-key"
                  rows={4}
                  value={form.privateKey}
                  onChange={(e) => set({ privateKey: e.target.value })}
                  placeholder={
                    host?.hasPrivateKey ? 'Saved. Paste a new key to replace it.' : '-----BEGIN OPENSSH PRIVATE KEY-----'
                  }
                  spellCheck={false}
                  autoComplete="off"
                />
              )}
            </Field>
            <input
              ref={fileRef}
              type="file"
              hidden
              onChange={(e) => {
                void readKeyFile(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
            {passphrase}
          </>
        )}
        {form.authType === 'key_path' && (
          <>
            <Field label="Key file" hint="A path on the machine that runs Graviton.">
              {(id) => <input id={id} {...text('keyPath')} placeholder="~/.ssh/id_ed25519" required />}
            </Field>
            {passphrase}
          </>
        )}
        {form.authType === 'password' && (
          <Field label="Password">
            {(id) => (
              <SecretInput
                id={id}
                value={form.password}
                onChange={(v) => set({ password: v })}
                placeholder={host?.hasPassword ? 'Saved. Leave blank to keep it.' : ''}
                required={!host?.hasPassword}
              />
            )}
          </Field>
        )}
        <p className="ssh-privacy">
          {form.authType === 'agent'
            ? 'Uses the SSH agent or default keys on the machine that runs Graviton.'
            : 'Stored on the machine that runs Graviton. The agent can use it but never sees it.'}
        </p>

        <details className="ssh-more" open={moreOpen}>
          <summary>More options</summary>
          <Field label="Start in folder" optional>
            {(id) => <input id={id} {...text('defaultDir')} placeholder="/srv/app" />}
          </Field>
          <Field label="Connect through" optional hint="Another saved host, or user@address.">
            {(id) => <input id={id} {...text('jumpHost')} placeholder="bastion" />}
          </Field>
          <Field label="Tags" optional>
            {(id) => <input id={id} {...text('tags')} placeholder="prod, docker" />}
          </Field>
          <Field label="Notes for the agent" optional hint="The agent reads these, so leave out anything secret.">
            {(id) => (
              <textarea
                id={id}
                className="field-input"
                rows={3}
                value={form.notes}
                onChange={(e) => set({ notes: e.target.value })}
                placeholder="Ubuntu 24.04, Docker Compose in /srv/app"
              />
            )}
          </Field>
          <Field label="Host identity check">
            {(id) => (
              <select
                id={id}
                className="field-select"
                value={form.strictHostKeyChecking}
                onChange={(e) => set({ strictHostKeyChecking: e.target.value as SshStrictHostKeyChecking })}
              >
                <option value="accept-new">Trust new hosts, warn if one changes</option>
                <option value="yes">Only hosts already in known_hosts</option>
                <option value="no">Do not check</option>
              </select>
            )}
          </Field>
        </details>
      </div>

      <footer className="ssh-foot">
        {error && (
          <p ref={errorRef} role="alert">
            {error}
          </p>
        )}
        <button type="button" className="btn btn-ghost" onClick={requestLeave}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={saving}>
          {saving ? 'Saving…' : host ? 'Save' : 'Add host'}
        </button>
      </footer>

      {confirmLeave && (
        <ConfirmDialog
          title="Discard what you entered?"
          confirmLabel="Discard"
          cancelLabel="Keep editing"
          danger
          onConfirm={leave}
          onCancel={() => setConfirmLeave(false)}
        />
      )}
    </form>
  );
}
