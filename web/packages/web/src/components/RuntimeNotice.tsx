import { memo, useState } from 'react';
import { X } from 'lucide-react';
import type { RuntimeStatus } from '@graviton/shared';
import '../styles/runtime-notice.css';

/** Quiet inline notice shown just above the composer when agy is missing. */
export const RuntimeNotice = memo(function RuntimeNotice({
  runtime,
  onOpenSettings,
}: {
  runtime: RuntimeStatus | null;
  onOpenSettings: () => void;
}) {
  const [dismissed, setDismissed] = useState(false);
  // Claude works without agy, so then nothing is missing.
  if (!runtime || runtime.agyInstalled || runtime.claudeProvider?.ready || dismissed) return null;

  return (
    <div className="runtime-notice-wrap">
      <div className="chat-input-column">
        <div className="runtime-notice" role="status">
          <span className="runtime-notice-dot" aria-hidden="true" />
          <span className="runtime-notice-text">Antigravity CLI not found.</span>
          <button type="button" className="runtime-notice-link" onClick={onOpenSettings}>
            Set up
          </button>
          <button
            type="button"
            className="runtime-notice-close"
            aria-label="Dismiss"
            title="Dismiss"
            onClick={() => setDismissed(true)}
          >
            <X size={14} strokeWidth={1.75} />
          </button>
        </div>
      </div>
    </div>
  );
});
