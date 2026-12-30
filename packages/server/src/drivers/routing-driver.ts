import { isClaudeModelId } from '@graviton/shared';
import type { ClaudeDriver } from './claude-driver.js';
import type { CliDriver } from './types.js';

/** Sends each session to the backend that serves its model: agy over ACP, or the Claude CLI. */
export function createRoutingDriver(getAcp: () => CliDriver, claude: ClaudeDriver): CliDriver {
  const forModel = (model: string): CliDriver => (isClaudeModelId(model) ? claude : getAcp());
  // The model may be switched while a turn still runs on the previous backend.
  const running = (sessionId: string): CliDriver => (claude.hasActiveTurn(sessionId) ? claude : getAcp());
  return {
    sendPrompt: (config, prompt, attachments, callbacks) =>
      forModel(config.model).sendPrompt(config, prompt, attachments, callbacks),
    steerPrompt: async (config, prompt, attachments) =>
      (await running(config.sessionId).steerPrompt?.(config, prompt, attachments)) ?? {
        outcome: 'unsupported',
        message: 'This backend cannot be steered mid-turn.',
      },
    cancelTurn: (sessionId) => running(sessionId).cancelTurn(sessionId),
    closeSession: async (sessionId) => {
      await Promise.all([claude.closeSession(sessionId), getAcp().closeSession(sessionId)]);
    },
    updateSessionConfig: async (sessionId, patch) => {
      if (patch.model !== undefined) {
        await forModel(patch.model).updateSessionConfig?.(sessionId, patch);
        return;
      }
      await Promise.all([
        claude.updateSessionConfig(sessionId, patch),
        getAcp().updateSessionConfig?.(sessionId, patch),
      ]);
    },
    forkSession: async (config) => (await forModel(config.model).forkSession?.(config)) ?? null,
    dispose: async () => {
      await Promise.all([claude.dispose(), getAcp().dispose()]);
    },
  };
}
