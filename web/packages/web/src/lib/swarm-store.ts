/**
 * What the Swarm panel remembers for each session while the page is open. The panel unmounts
 * whenever another section is shown, and a message written for one session's agents must never
 * end up with another session's.
 */
import { useSyncExternalStore } from 'react';
import type { SwarmSource } from '@graviton/shared';

export type SwarmView = 'agents' | 'messages' | 'plan';

export interface StartDraft {
  source: SwarmSource;
  name: string;
  brief: string;
  preset: string;
  role: string;
  workspace: 'inherit' | 'worktree' | 'share' | 'branch';
  /** Set when an agent that has ended is being run again. */
  againId?: string;
}

export interface SwarmPlace {
  /** Undefined until the user picks one; the panel then shows whatever has content. */
  view?: SwarmView;
  /** Message to the group. */
  draft: string;
  target: string;
  /** Unsent messages to single agents, by agent key. */
  agentDrafts: Record<string, string>;
  /** The open "start an agent" form. */
  start: StartDraft | null;
}

const EMPTY: SwarmPlace = { draft: '', target: '', agentDrafts: {}, start: null };
const places = new Map<string, SwarmPlace>();
const listeners = new Set<() => void>();

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

export const getSwarmPlace = (sessionId: string): SwarmPlace => places.get(sessionId) ?? EMPTY;

export function setSwarmPlace(sessionId: string, change: Partial<SwarmPlace>): void {
  places.set(sessionId, { ...getSwarmPlace(sessionId), ...change });
  for (const fn of listeners) fn();
}

export const useSwarmPlace = (sessionId: string) =>
  useSyncExternalStore(subscribe, () => getSwarmPlace(sessionId));

/** Forget a deleted session. */
export const dropSwarmPlace = (sessionId: string) => void places.delete(sessionId);
