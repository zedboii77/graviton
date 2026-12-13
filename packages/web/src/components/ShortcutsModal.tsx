import React, { useEffect } from 'react';
import { X } from 'lucide-react';

export interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

interface ShortcutRow {
  label: string;
  /** Each inner array is one key combination; "Mod" becomes Cmd on Mac and Ctrl elsewhere. */
  keys: string[][];
}

interface ShortcutGroup {
  title: string;
  items: ShortcutRow[];
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: 'Navigation',
    items: [
      { label: 'Command palette', keys: [['Mod', 'K']] },
      { label: 'Toggle sidebar', keys: [['Mod', 'B']] },
      { label: 'Toggle right panel', keys: [['Mod', '\\']] },
      { label: 'Keyboard shortcuts', keys: [['?']] },
      { label: 'Close dialog', keys: [['Esc']] },
    ],
  },
  {
    title: 'Chat',
    items: [
      { label: 'Send or queue message', keys: [['Enter']] },
      { label: 'New line', keys: [['Shift', 'Enter']] },
      { label: 'Previous or next prompt', keys: [['↑'], ['↓']] },
      { label: 'Cycle execution mode (incl. Turbo)', keys: [['Shift', 'Tab']] },
      { label: 'Slash commands', keys: [['/']] },
      { label: 'Mention a file or SSH VM', keys: [['@']] },
    ],
  },
  {
    title: 'Editor and panels',
    items: [
      { label: 'Save file or notes', keys: [['Mod', 'S']] },
      { label: 'New session', keys: [['Mod', 'Shift', 'N']] },
      { label: 'Open settings', keys: [['Mod', ',']] },
    ],
  },
];

function isMac(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '');
}

function keyLabel(key: string, mac: boolean): string {
  if (key === 'Mod') return mac ? '⌘' : 'Ctrl';
  if (key === 'Shift' && mac) return '⇧';
  return key;
}

export function ShortcutsModal({ open, onClose }: ShortcutsModalProps) {
  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  const mac = isMac();

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard Shortcuts"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-card shortcuts-modal">
        <header className="modal-header">
          <div className="modal-title-row">
            <h2>Keyboard shortcuts</h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="Close keyboard shortcuts"
          >
            <X size={16} strokeWidth={1.75} />
          </button>
        </header>

        <div className="modal-body shortcuts-body">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group.title} className="shortcuts-group">
              <h3 className="shortcuts-group-title">{group.title}</h3>
              <ul className="shortcuts-list">
                {group.items.map((item) => (
                  <li key={item.label} className="shortcuts-row">
                    <span className="shortcuts-label">{item.label}</span>
                    <span className="shortcuts-keys">
                      {item.keys.map((combo, i) => (
                        <span key={i} className="shortcuts-combo">
                          {combo.map((k) => (
                            <kbd key={k} className="palette-kbd">
                              {keyLabel(k, mac)}
                            </kbd>
                          ))}
                        </span>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
