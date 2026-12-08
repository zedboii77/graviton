import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  OPENUI_GUIDANCE,
  type AccountProfileSummary,
  type AccountQuotaSnapshot,
  type ElicitationRequest,
  type GoogleSignInStatus,
  type RuntimeStatus,
  type Session,
} from '@graviton/shared';
import { loadServerConfig, probeAgyRuntime } from '../config.js';
import {
  AcpCliDriver,
  agySessionMeta,
  agySupportsSystemPromptAppend,
  chooseSessionOpenMethod,
  formatAcpRpcError,
} from '../drivers/acp-driver.js';
import type { DriverCallbacks, DriverSessionConfig } from '../drivers/types.js';
import {
  agyAuthConfigIssue,
  agyLoginResponse,
  buildAcpArgs,
  buildAgySpawnEnv,
  buildProfileSettings,
  parseAuthorizationUrl,
  prepareAgyProfile,
  resolveAgyProfile,
  type AgyAuthConfig,
} from '../services/agy-profile.js';
import { GoogleSignInError, GoogleSignInService } from '../services/google-signin.js';
import {
  applyObservedContextWindows,
  canonicalModelContextKey,
  parseAcpModels,
  parseAgyModelsCliOutput,
  resolveAcpModelSelection,
} from '../services/model-catalog.js';
import { QuotaService, parseAgyUsageOutput } from '../services/quota-service.js';
import { SERVER_VERSION } from '../version.js';
import { startServer } from '../index.js';
import { readFakeAgyLog, writeFakeAgy } from './fake-agy.js';

const PERSONAL: AgyAuthConfig = { authMethod: 'oauth-personal', apiKey: '', gcpProject: '', gcpLocation: '' };

interface Harness {
  dir: string;
  bin: string;
  log: string;
  profileDir: string;
  userHome: string;
  cleanup: () => Promise<void>;
}

async function harness(): Promise<Harness> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gc-agy-int-'));
  const userHome = path.join(dir, 'home');
  await mkdir(userHome, { recursive: true });
  return {
    dir,
    bin: await writeFakeAgy(dir),
    log: path.join(dir, 'fake-agy.log'),
    profileDir: path.join(dir, 'profile'),
    userHome,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function callbacks(): DriverCallbacks & { text: () => string; result: () => { status: string; error?: string } } {
  let text = '';
  let result: { status: string; error?: string } = { status: 'none' };
  return {
    onTextDelta: (d) => {
      text += d;
    },
    onToolUpdate: () => {},
    onPermissionRequest: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
    onTurnComplete: (r) => {
      result = r;
    },
    text: () => text,
    result: () => result,
  };
}

function sessionConfig(h: Harness, extra: Partial<DriverSessionConfig> = {}): DriverSessionConfig {
  return {
    sessionId: 's1',
    cwd: h.dir,
    model: 'gemini-4-neon-medium',
    effort: 'medium',
    mode: 'default',
    ...extra,
  };
}

function driverFor(
  h: Harness,
  caps: unknown,
  auth: AgyAuthConfig = PERSONAL,
  errorSpec?: unknown,
  extraEnv?: Record<string, string>,
): AcpCliDriver {
  return new AcpCliDriver(h.bin, {
    profileDir: h.profileDir,
    userHome: h.userHome,
    getAuth: () => auth,
    baseEnv: {
      ...process.env,
      FAKE_AGY_LOG: h.log,
      FAKE_AGY_CAPS: JSON.stringify(caps ?? {}),
      ...(errorSpec ? { FAKE_AGY_ERROR: JSON.stringify(errorSpec) } : {}),
      ...(extraEnv ?? {}),
    },
  });
}

const rpcs = async (h: Harness, method: string) =>
  (await readFakeAgyLog(h.log)).filter((e) => e.kind === 'rpc' && e.method === method);

const APPEND_CAPS = { _meta: { antigravity: { systemPrompt: { append: true } } } };

describe('prompts and the system-prompt extension', () => {
  it('sends the prompt text untouched and the guidance only via _meta when advertised', async () => {
    const h = await harness();
    try {
      const driver = driverFor(h, APPEND_CAPS);
      const cb = callbacks();
      await driver.sendPrompt(
        sessionConfig(h, { systemPromptAppend: OPENUI_GUIDANCE }),
        'Build a clean REST API',
        undefined,
        cb,
      );
      assert.equal(cb.result().status, 'done');
      const [prompt] = await rpcs(h, 'session/prompt');
      const blocks = prompt.params?.prompt as Array<{ type: string; text?: string }>;
      assert.deepEqual(blocks, [{ type: 'text', text: 'Build a clean REST API' }]);
      assert.doesNotMatch(JSON.stringify(prompt.params), /ui_reporting_guidance|openui-lang/);

      const [created] = await rpcs(h, 'session/new');
      assert.deepEqual(created.params?._meta, {
        antigravity: { systemPrompt: { append: OPENUI_GUIDANCE } },
      });
      await driver.dispose();
    } finally {
      await h.cleanup();
    }
  });

  it('sends no _meta when the runtime does not advertise the extension, or the guidance is off', async () => {
    const h = await harness();
    try {
      const notAdvertised = driverFor(h, {});
      await notAdvertised.sendPrompt(
        sessionConfig(h, { systemPromptAppend: OPENUI_GUIDANCE }),
        'hi',
        undefined,
        callbacks(),
      );
      await notAdvertised.dispose();

      const guidanceOff = driverFor(h, APPEND_CAPS);
      await guidanceOff.sendPrompt(sessionConfig(h, { sessionId: 's2' }), 'hi', undefined, callbacks());
      await guidanceOff.dispose();

      const created = await rpcs(h, 'session/new');
      assert.equal(created.length, 2);
      for (const c of created) assert.equal(c.params && '_meta' in c.params, false);

      assert.equal(agySupportsSystemPromptAppend({ protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: 'yes' } } } } }), false);
      assert.equal(agySessionMeta({ protocolVersion: 1, agentCapabilities: {} }, 'x'), undefined);
    } finally {
      await h.cleanup();
    }
  });
});

describe('spawn arguments, identity and environment', () => {
  it('spawns exactly `agy acp --gemini-dir <profile> --app-data-dir antigravity-acp` with honest clientInfo', async () => {
    const h = await harness();
    const driver = driverFor(h, {});
    try {
      await driver.sendPrompt(sessionConfig(h), 'hi', undefined, callbacks());
      const [spawned] = (await readFakeAgyLog(h.log)).filter((e) => e.kind === 'spawn');
      assert.deepEqual(spawned.args, [
        'acp',
        '--gemini-dir',
        path.resolve(h.profileDir),
        '--app-data-dir',
        'antigravity-acp',
      ]);
      for (const flag of ['--sandbox', '--dangerously-skip-permissions', '--agent', '--add-dir']) {
        assert.equal(spawned.args?.includes(flag), false);
      }

      const [init] = await rpcs(h, 'initialize');
      assert.deepEqual(init.params?.clientInfo, {
        name: 'graviton',
        title: 'Graviton',
        version: SERVER_VERSION,
      });
      assert.match(SERVER_VERSION, /^\d+\.\d+\.\d+/);
      assert.notEqual(SERVER_VERSION, '0.0.0');
      assert.deepEqual(init.params?.clientCapabilities, {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      });
      const [auth] = await rpcs(h, 'authenticate');
      assert.deepEqual(auth.params, { methodId: 'oauth-personal' });
    } finally {
      await driver.dispose();
      await h.cleanup();
    }
  });

  it('scrubs ambient credentials (case-insensitively) and adds back only what the method needs', () => {
    const profile = resolveAgyProfile('/tmp/gc-profile', {});
    const ambient: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/home/x',
      GEMINI_API_KEY: 'ambient-gemini',
      google_api_key: 'ambient-google',
      GOOGLE_APPLICATION_CREDENTIALS: '/creds.json',
      GOOGLE_CLOUD_PROJECT: 'p',
      GOOGLE_CLOUD_LOCATION: 'l',
      GOOGLE_CLOUD_QUOTA_PROJECT: 'q',
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      GCLOUD_PROJECT: 'p',
      CLOUDSDK_CORE_PROJECT: 'p',
      AGY_ACP_CCPA_PROJECT: 'p',
      AGY_ACP_ENABLE_OAUTH: '1',
      GEMINI_HOME: '/elsewhere',
      Browser: 'firefox',
      ELECTRON_RUN_AS_NODE: '1',
      CHROME_CRASHPAD_PIPE_NAME: 'pipe',
      AGY_CLI_DISABLE_AUTO_UPDATE: '0',
    };
    const removed = Object.keys(ambient).filter((k) => !['PATH', 'HOME'].includes(k));

    const personal = buildAgySpawnEnv(ambient, profile, PERSONAL);
    for (const key of removed) {
      assert.equal(
        Object.keys(personal).some((k) => k.toUpperCase() === key.toUpperCase() && personal[k] === ambient[key]),
        false,
        `${key} should be removed`,
      );
    }
    assert.equal(personal.PATH, '/usr/bin');
    assert.equal(personal.GEMINI_API_KEY, undefined);
    assert.equal(personal.GOOGLE_API_KEY, undefined);
    assert.equal(personal.GEMINI_HOME, path.resolve('/tmp/gc-profile'));
    assert.equal(personal.AGY_ACP_FORCE_FILE_STORAGE, '1');
    assert.equal(personal.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(personal.PYTHONUNBUFFERED, '1');
    assert.equal(personal.SSH_CONNECTION, '127.0.0.1 0 127.0.0.1 0');
    assert.equal(personal.BROWSER, undefined);

    const withSsh = buildAgySpawnEnv({ SSH_CONNECTION: '1.2.3.4 1 5.6.7.8 22' }, profile, PERSONAL);
    assert.equal(withSsh.SSH_CONNECTION, '1.2.3.4 1 5.6.7.8 22');

    const geminiKey = buildAgySpawnEnv(ambient, profile, { ...PERSONAL, authMethod: 'gemini-api-key', apiKey: 'k1' });
    assert.equal(geminiKey.GEMINI_API_KEY, 'k1');
    assert.equal(geminiKey.GOOGLE_API_KEY, undefined);
    assert.equal(geminiKey.SSH_CONNECTION, undefined);

    const platformKey = buildAgySpawnEnv(ambient, profile, { ...PERSONAL, authMethod: 'agent-platform', apiKey: 'k2' });
    assert.equal(platformKey.GOOGLE_API_KEY, 'k2');
    assert.equal(platformKey.GEMINI_API_KEY, undefined);

    const platformProject = buildAgySpawnEnv(ambient, profile, {
      authMethod: 'agent-platform',
      apiKey: '',
      gcpProject: 'proj',
      gcpLocation: 'us-central1',
    });
    assert.equal(platformProject.GOOGLE_API_KEY, undefined);
    assert.equal(platformProject.GOOGLE_CLOUD_PROJECT, undefined);

    const enterprise = buildAgySpawnEnv(ambient, profile, { ...PERSONAL, authMethod: 'oauth-business', apiKey: 'nope' });
    assert.equal(enterprise.GEMINI_API_KEY, undefined);
    assert.equal(enterprise.GOOGLE_API_KEY, undefined);
    assert.deepEqual(buildAcpArgs(profile).slice(0, 1), ['acp']);
  });

  it('passes the scrubbed environment to the real child process', async () => {
    const h = await harness();
    const prev = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'ambient-should-not-reach-agy';
    try {
      const driver = new AcpCliDriver(h.bin, {
        profileDir: h.profileDir,
        userHome: h.userHome,
        baseEnv: { ...process.env, FAKE_AGY_LOG: h.log },
      });
      await driver.sendPrompt(sessionConfig(h), 'hi', undefined, callbacks());
      const [spawned] = (await readFakeAgyLog(h.log)).filter((e) => e.kind === 'spawn');
      assert.equal(spawned.env?.GEMINI_API_KEY, undefined);
      assert.equal(spawned.env?.GEMINI_HOME, path.resolve(h.profileDir));
      assert.equal(spawned.env?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      assert.equal(spawned.env?.AGY_ACP_FORCE_FILE_STORAGE, '1');
      await driver.dispose();
    } finally {
      if (prev === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prev;
      await h.cleanup();
    }
  });
});

describe('profile settings.json and user config links', () => {
  it('writes auth.type and the gcp block, never credentials, and keeps user keys', async () => {
    const h = await harness();
    try {
      const profile = resolveAgyProfile(h.profileDir, {});
      await prepareAgyProfile({ profile, auth: PERSONAL, userHome: h.userHome });
      assert.deepEqual(JSON.parse(await readFile(profile.settingsPath, 'utf8')), {
        auth: { type: 'oauth-personal' },
      });

      // User edits survive a re-prepare; managed keys are replaced.
      await writeFile(
        profile.settingsPath,
        JSON.stringify({ auth: { type: 'stale' }, toolPermission: 'strict', permissions: { deny: ['Bash(rm *)'] } }),
      );
      const enterprise: AgyAuthConfig = {
        authMethod: 'oauth-business',
        apiKey: 'must-not-be-written',
        gcpProject: 'my-proj',
        gcpLocation: 'us-central1',
      };
      await prepareAgyProfile({ profile, auth: enterprise, userHome: h.userHome });
      const written = await readFile(profile.settingsPath, 'utf8');
      assert.deepEqual(JSON.parse(written), {
        toolPermission: 'strict',
        permissions: { deny: ['Bash(rm *)'] },
        auth: { type: 'oauth-business' },
        gcp: { project: 'my-proj', location: 'us-central1' },
      });
      assert.doesNotMatch(written, /must-not-be-written/);
      assert.deepEqual(buildProfileSettings({ ...PERSONAL, authMethod: 'gemini-api-key', apiKey: 'k' }), {
        auth: { type: 'gemini-api-key' },
      });
    } finally {
      await h.cleanup();
    }
  });

  it('links global skills and rules from the real ~/.gemini and warns instead of failing', async () => {
    const h = await harness();
    try {
      const gemini = path.join(h.userHome, '.gemini');
      await mkdir(path.join(gemini, 'config', 'skills'), { recursive: true });
      await mkdir(path.join(gemini, 'antigravity-cli', 'skills'), { recursive: true });
      await writeFile(path.join(gemini, 'AGENTS.md'), '# rules');
      const profile = resolveAgyProfile(h.profileDir, {});
      const warnings: string[] = [];
      await prepareAgyProfile({ profile, auth: PERSONAL, userHome: h.userHome, warn: (m) => warnings.push(m) });

      assert.equal(
        await readlink(path.join(profile.geminiHome, 'config', 'skills')),
        path.join(gemini, 'config', 'skills'),
      );
      assert.equal(
        await readlink(path.join(profile.geminiHome, 'antigravity-cli', 'skills')),
        path.join(gemini, 'antigravity-cli', 'skills'),
      );
      assert.equal(await readlink(path.join(profile.geminiHome, 'AGENTS.md')), path.join(gemini, 'AGENTS.md'));
      // Missing sources are not linked
      await assert.rejects(lstat(path.join(profile.geminiHome, 'GEMINI.md')));
      assert.equal(warnings.length, 0);

      // Idempotent
      await prepareAgyProfile({ profile, auth: PERSONAL, userHome: h.userHome, warn: (m) => warnings.push(m) });
      assert.equal(warnings.length, 0);

      // A non-empty real folder in the way is left alone with a warning
      await rm(path.join(profile.geminiHome, 'config', 'skills'));
      await mkdir(path.join(profile.geminiHome, 'config', 'skills'), { recursive: true });
      await writeFile(path.join(profile.geminiHome, 'config', 'skills', 'mine.txt'), 'x');
      await prepareAgyProfile({ profile, auth: PERSONAL, userHome: h.userHome, warn: (m) => warnings.push(m) });
      assert.equal(warnings.length, 1);
      assert.equal((await lstat(path.join(profile.geminiHome, 'config', 'skills'))).isDirectory(), true);
    } finally {
      await h.cleanup();
    }
  });

  it('validates auth configuration like t3code', () => {
    assert.equal(agyAuthConfigIssue(PERSONAL), null);
    assert.match(agyAuthConfigIssue({ ...PERSONAL, authMethod: 'oauth-business' }) ?? '', /project and location/);
    assert.match(
      agyAuthConfigIssue({ ...PERSONAL, authMethod: 'oauth-business', gcpProject: 'p' }) ?? '',
      /project and location/,
    );
    assert.equal(
      agyAuthConfigIssue({ ...PERSONAL, authMethod: 'oauth-business', gcpProject: 'p', gcpLocation: 'global' }),
      null,
    );
    assert.match(agyAuthConfigIssue({ ...PERSONAL, authMethod: 'gemini-api-key' }) ?? '', /API key/);
    assert.match(agyAuthConfigIssue({ ...PERSONAL, authMethod: 'agent-platform' }) ?? '', /API key, or a GCP/);
    assert.equal(agyAuthConfigIssue({ ...PERSONAL, authMethod: 'agent-platform', apiKey: 'k' }), null);
    assert.equal(
      agyAuthConfigIssue({ ...PERSONAL, authMethod: 'agent-platform', gcpProject: 'p', gcpLocation: 'l' }),
      null,
    );
  });
});

describe('reopening saved conversations', () => {
  it('picks resume, then load, then a new session', () => {
    const init = (caps: Record<string, unknown>) => ({ protocolVersion: 1, agentCapabilities: caps });
    assert.equal(chooseSessionOpenMethod(init({ sessionCapabilities: { resume: {} }, loadSession: true }), true), 'session/resume');
    assert.equal(chooseSessionOpenMethod(init({ loadSession: true }), true), 'session/load');
    assert.equal(chooseSessionOpenMethod(init({ loadSession: false }), true), 'session/new');
    assert.equal(chooseSessionOpenMethod(init({}), true), 'session/new');
    assert.equal(chooseSessionOpenMethod(init({ sessionCapabilities: { resume: {} } }), false), 'session/new');
  });

  for (const [name, caps, expected] of [
    ['resume', { sessionCapabilities: { resume: {} }, loadSession: true, ..._meta() }, 'session/resume'],
    ['load', { loadSession: true, ..._meta() }, 'session/load'],
    ['new', { ..._meta() }, 'session/new'],
  ] as const) {
    it(`uses ${name} for a saved conversation when the runtime allows it`, async () => {
      const h = await harness();
      try {
        const driver = driverFor(h, caps);
        await driver.sendPrompt(
          sessionConfig(h, { cliConversationId: 'saved-conv-9', systemPromptAppend: 'GUIDE' }),
          'continue',
          undefined,
          callbacks(),
        );
        const methods = (await readFakeAgyLog(h.log))
          .filter((e) => e.kind === 'rpc')
          .map((e) => e.method)
          .filter((m) => m?.startsWith('session/') && m !== 'session/prompt' && m !== 'session/set_mode' && m !== 'session/set_config_option');
        assert.deepEqual(methods, [expected]);
        const [call] = await rpcs(h, expected);
        if (expected !== 'session/new') {
          assert.equal(call.params?.sessionId, 'saved-conv-9');
          // Do not re-append systemPrompt on resume/load (agy stacks appends on saved conversations).
          assert.equal(call.params && '_meta' in call.params, false);
        } else {
          assert.deepEqual(call.params?._meta, { antigravity: { systemPrompt: { append: 'GUIDE' } } });
        }
        await driver.dispose();
      } finally {
        await h.cleanup();
      }
    });
  }

  it('falls back to a new session with systemPrompt.append when the saved conversation cannot be reopened', async () => {
    const h = await harness();
    try {
      const driver = driverFor(h, { loadSession: true, ..._meta() }, PERSONAL, {
        method: 'session/load',
        code: -32002,
        message: 'Session not found',
      });
      const cb = callbacks();
      await driver.sendPrompt(
        sessionConfig(h, { cliConversationId: 'gone', systemPromptAppend: 'GUIDE' }),
        'hi',
        undefined,
        cb,
      );
      assert.equal(cb.result().status, 'done');
      const [failedLoad] = await rpcs(h, 'session/load');
      assert.equal(failedLoad.params && '_meta' in failedLoad.params, false);
      const created = await rpcs(h, 'session/new');
      assert.equal(created.length, 1);
      assert.deepEqual(created[0]?.params?._meta, {
        antigravity: { systemPrompt: { append: 'GUIDE' } },
      });
      await driver.dispose();
    } finally {
      await h.cleanup();
    }
  });
});

function _meta() {
  return APPEND_CAPS;
}

describe('friendly sign-in errors', () => {
  it('points -32000, -32603 and SUBSCRIPTION_REQUIRED at Sign in with Google', () => {
    assert.match(formatAcpRpcError(-32000, 'auth required').message, /Sign in with Google/);
    assert.match(
      formatAcpRpcError(-32603, 'No browser is available here to sign in').message,
      /Sign in with Google.*link to open on any device/,
    );
    assert.match(formatAcpRpcError(-32603, 'No browser is available here').message, /Settings → Connection/);
    assert.match(formatAcpRpcError(-1, 'boom SUBSCRIPTION_REQUIRED').message, /SUBSCRIPTION_REQUIRED.*Sign in with Google/);
    assert.doesNotMatch(formatAcpRpcError(-32000, 'x', 'gemini-api-key').message, /Sign in with Google/);
    assert.match(formatAcpRpcError(-32000, 'x', 'oauth-business').message, /terminal/);
    assert.equal(formatAcpRpcError(-32601, 'nope').message, 'nope (code -32601)');
  });

  it('surfaces the friendly message as the turn error', async () => {
    const h = await harness();
    try {
      const driver = driverFor(h, {}, PERSONAL, {
        method: 'authenticate',
        code: -32603,
        message: 'No browser is available here',
      });
      const cb = callbacks();
      await driver.sendPrompt(sessionConfig(h), 'hi', undefined, cb);
      assert.equal(cb.result().status, 'error');
      assert.match(cb.result().error ?? '', /Sign in with Google/);
      await driver.dispose();
    } finally {
      await h.cleanup();
    }
  });

  it('refuses to start agy when the configured method is incomplete', async () => {
    const h = await harness();
    try {
      const driver = driverFor(h, {}, { ...PERSONAL, authMethod: 'oauth-business' });
      const cb = callbacks();
      await driver.sendPrompt(sessionConfig(h), 'hi', undefined, cb);
      assert.equal(cb.result().status, 'error');
      assert.match(cb.result().error ?? '', /GCP project and location/);
      assert.equal((await readFakeAgyLog(h.log)).length, 0);
    } finally {
      await h.cleanup();
    }
  });
});

describe('Google sign-in link handling', () => {
  const good =
    'https://accounts.google.com/o/oauth2/auth?client_id=x&response_type=code&redirect_uri=' +
    encodeURIComponent('https://antigravity.google/oauth-callback') +
    '&state=abc';

  it('validates the authorization URL', () => {
    assert.ok(parseAuthorizationUrl(good, 'code'));
    assert.equal(parseAuthorizationUrl(good.replace('accounts.google.com', 'accounts.evil.com'), 'code'), undefined);
    assert.equal(parseAuthorizationUrl(good.replace('/o/oauth2/auth', '/o/oauth2/v2/auth'), 'code'), undefined);
    assert.equal(parseAuthorizationUrl(good + '&state=second', 'code'), undefined);
    assert.equal(parseAuthorizationUrl(good.replace(encodeURIComponent('https://antigravity.google/oauth-callback'), 'https%3A%2F%2Fevil.example%2F'), 'code'), undefined);
    assert.equal(parseAuthorizationUrl(good.replace('http', 'ftp'), 'code'), undefined);
    assert.equal(parseAuthorizationUrl(`${good} extra`, 'code'), undefined);
  });

  it('accepts a code or the matching callback URL, nothing else', () => {
    const pending = parseAuthorizationUrl(good, 'code');
    assert.ok(pending);
    assert.equal(agyLoginResponse(pending, '  4/0AbCd-123  '), '4/0AbCd-123');
    const callback = 'https://antigravity.google/oauth-callback?state=abc&code=4%2F0Abc';
    assert.equal(agyLoginResponse(pending, callback), callback);
    assert.equal(agyLoginResponse(pending, callback.replace('state=abc', 'state=zzz')), undefined);
    assert.equal(agyLoginResponse(pending, 'https://evil.example/?state=abc&code=1'), undefined);
    assert.equal(agyLoginResponse(pending, 'two words'), undefined);
    assert.equal(agyLoginResponse(pending, 'code\nsecond-line'), undefined);
  });
});

function signInService(h: Harness, extra: Partial<ConstructorParameters<typeof GoogleSignInService>[0]> = {}) {
  return new GoogleSignInService({
    agyBin: () => h.bin,
    profileDir: h.profileDir,
    userHome: h.userHome,
    getAuth: () => PERSONAL,
    baseEnv: { ...process.env, FAKE_AGY_LOG: h.log, DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' },
    ...extra,
  });
}

async function waitFor<T>(read: () => T, done: (v: T) => boolean, ms = 4000): Promise<T> {
  const start = Date.now();
  let value = read();
  while (!done(value) && Date.now() - start < ms) {
    await new Promise((r) => setTimeout(r, 25));
    value = read();
  }
  return value;
}

describe('remote Google sign-in flow', () => {
  it('shows the link, writes the pasted code plus newline to agy, and reports success', async () => {
    const h = await harness();
    let signedIn = 0;
    try {
      const svc = signInService(h, { onSignedIn: () => void signedIn++ });
      const started = await svc.start();
      assert.equal(started.phase, 'awaiting-code');
      assert.match(started.authorizationUrl ?? '', /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
      assert.ok((started.expiresInMs ?? 0) > 0);

      // One flow at a time
      await assert.rejects(svc.start(), (e: unknown) => e instanceof GoogleSignInError && e.statusCode === 409);
      // Bad input is rejected without touching agy
      assert.throws(() => svc.submit('two words'), (e: unknown) => e instanceof GoogleSignInError && e.statusCode === 400);
      assert.equal(svc.status().phase, 'awaiting-code');

      const verifying = svc.submit('  good-code ');
      assert.equal(verifying.phase, 'verifying');
      const done = await waitFor(() => svc.status(), (s) => s.phase === 'success');
      assert.equal(done.phase, 'success');
      assert.equal(signedIn, 1);

      const log = await readFakeAgyLog(h.log);
      const login = log.find((e) => e.kind === 'spawn' && e.args?.includes('--login'));
      assert.deepEqual(login?.args, [
        'acp',
        '--gemini-dir',
        path.resolve(h.profileDir),
        '--app-data-dir',
        'antigravity-acp',
        '--login',
      ]);
      assert.equal(login?.env?.DISPLAY, undefined);
      assert.equal(login?.env?.WAYLAND_DISPLAY, undefined);
      assert.equal(login?.env?.SSH_CONNECTION, '127.0.0.1 0 127.0.0.1 0');
      assert.equal(login?.env?.GEMINI_HOME, path.resolve(h.profileDir));
      assert.notEqual(login?.cwd, h.dir);
      assert.deepEqual(log.find((e) => e.kind === 'login-input')?.line, 'good-code');

      // A finished flow can be started again
      const again = await svc.start();
      assert.equal(again.phase, 'awaiting-code');
      svc.cancel();
    } finally {
      await h.cleanup();
    }
  });

  it('reports a wrong code, supports cancel, and times out', async () => {
    const h = await harness();
    try {
      const svc = signInService(h);
      await svc.start();
      svc.submit('wrong-code');
      const failed = await waitFor(() => svc.status(), (s) => s.phase === 'error');
      assert.equal(failed.phase, 'error');
      assert.match(failed.error ?? '', /Start sign-in again/);
      assert.equal(failed.authorizationUrl, undefined);

      await svc.start();
      const canceled = svc.cancel();
      assert.equal(canceled.phase, 'canceled');
      await assert.rejects(async () => svc.submit('good-code'), GoogleSignInError);

      const slow = signInService(h, { timeoutMs: 150 });
      await slow.start();
      const timedOut = await waitFor(() => slow.status(), (s) => s.phase === 'error');
      assert.match(timedOut.error ?? '', /timed out/);
    } finally {
      await h.cleanup();
    }
  });

  it('only runs for the Google account method', async () => {
    const h = await harness();
    try {
      const svc = signInService(h, { getAuth: () => ({ ...PERSONAL, authMethod: 'gemini-api-key', apiKey: 'k' }) });
      await assert.rejects(svc.start(), (e: unknown) => e instanceof GoogleSignInError && e.statusCode === 400);
    } finally {
      await h.cleanup();
    }
  });

  it('is exposed over HTTP (start, status, submit, cancel) and refreshes runtime status', async () => {
    const h = await harness();
    const workspace = path.join(h.dir, 'ws');
    await mkdir(workspace);
    const prevLog = process.env.FAKE_AGY_LOG;
    process.env.FAKE_AGY_LOG = h.log;
    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: workspace,
      dataDir: path.join(h.dir, 'data'),
      agyBin: h.bin,
      userHome: h.userHome,
    });
    const base = `http://127.0.0.1:${srv.port}`;
    const post = (p: string, body?: unknown) =>
      fetch(`${base}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
    try {
      assert.equal(((await (await fetch(`${base}/api/agy/signin/status`)).json()) as GoogleSignInStatus).phase, 'idle');

      const start = await post('/api/agy/signin/start');
      assert.equal(start.status, 200);
      const started = (await start.json()) as GoogleSignInStatus;
      assert.equal(started.phase, 'awaiting-code');
      assert.ok(started.authorizationUrl);

      assert.equal((await post('/api/agy/signin/start')).status, 409);
      assert.equal((await post('/api/agy/signin/submit', { code: '' })).status, 400);
      assert.equal((await post('/api/agy/signin/submit', { code: 'bad code' })).status, 400);

      // The status endpoint returns the link again (e.g. after a page reload)
      const again = (await (await fetch(`${base}/api/agy/signin/status`)).json()) as GoogleSignInStatus;
      assert.equal(again.authorizationUrl, started.authorizationUrl);

      assert.equal((await post('/api/agy/signin/submit', { code: 'good-code' })).status, 200);
      const done = await waitFor(
        () => fetch(`${base}/api/agy/signin/status`).then((r) => r.json() as Promise<GoogleSignInStatus>),
        () => false,
        10,
      );
      void done;
      let status: GoogleSignInStatus = { phase: 'verifying' };
      for (let i = 0; i < 80 && status.phase !== 'success'; i++) {
        await new Promise((r) => setTimeout(r, 50));
        status = (await (await fetch(`${base}/api/agy/signin/status`)).json()) as GoogleSignInStatus;
      }
      assert.equal(status.phase, 'success');
      const rt = (await (await fetch(`${base}/api/runtime`)).json()) as RuntimeStatus;
      assert.equal(rt.agyInstalled, true);

      const cancel = await post('/api/agy/signin/cancel');
      assert.equal(cancel.status, 200);
    } finally {
      await srv.close();
      if (prevLog === undefined) delete process.env.FAKE_AGY_LOG;
      else process.env.FAKE_AGY_LOG = prevLog;
      await h.cleanup();
    }
  });
});

describe('Gemini Enterprise and Agent Platform settings', () => {
  it('stores GCP project and location server-side and writes them to the profile settings.json', async () => {
    const h = await harness();
    const workspace = path.join(h.dir, 'ws');
    await mkdir(workspace);
    const dataDir = path.join(h.dir, 'data');
    const startOpts = { port: 0, host: '127.0.0.1', defaultCwd: workspace, dataDir, agyBin: h.bin, userHome: h.userHome };
    let srv = await startServer(startOpts);
    const post = (base: string, body: unknown) =>
      fetch(`${base}/api/runtime/env`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const settingsPath = path.join(dataDir, 'agy-profile', 'antigravity-acp', 'settings.json');
    try {
      let base = `http://127.0.0.1:${srv.port}`;
      const bad = await post(base, { gcpProject: 'bad project!' });
      assert.equal(bad.status, 400);
      assert.equal((await post(base, { gcpLocation: 'Not A Region' })).status, 400);
      assert.equal((await post(base, { authMethod: 'nonsense' })).status, 400);

      const res = await post(base, { authMethod: 'oauth-business', gcpProject: 'my-proj-1', gcpLocation: 'us-central1' });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { runtime: RuntimeStatus; authMethod: string };
      assert.equal(body.authMethod, 'oauth-business');
      assert.equal(body.runtime.gcpProject, 'my-proj-1');
      assert.equal(body.runtime.authConfigIssue, undefined);
      assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), {
        auth: { type: 'oauth-business' },
        gcp: { project: 'my-proj-1', location: 'us-central1' },
      });

      // Incomplete configuration is reported, not silently accepted
      const cleared = await post(base, { gcpLocation: '' });
      const clearedBody = (await cleared.json()) as { runtime: RuntimeStatus };
      assert.match(clearedBody.runtime.authConfigIssue ?? '', /project and location/);

      // Agent Platform accepts project + location without a key
      const platform = await post(base, { authMethod: 'agent-platform', gcpLocation: 'global' });
      const platformBody = (await platform.json()) as { runtime: RuntimeStatus };
      assert.equal(platformBody.runtime.authConfigIssue, undefined);

      // CLI settings editor reads/writes the profile file without exposing managed keys
      const cli = (await (await fetch(`${base}/api/cli-settings`)).json()) as Record<string, unknown>;
      assert.equal('auth' in cli, false);
      assert.equal('gcp' in cli, false);
      await fetch(`${base}/api/cli-settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolPermission: 'strict', auth: { type: 'hijack' }, gcp: { project: 'hijack' } }),
      });
      assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), {
        toolPermission: 'strict',
        auth: { type: 'agent-platform' },
        gcp: { project: 'my-proj-1', location: 'global' },
      });

      // Non-secret settings survive a restart; the API key does not
      await post(base, { geminiApiKey: 'secret-key-value' });
      await srv.close();
      srv = await startServer(startOpts);
      base = `http://127.0.0.1:${srv.port}`;
      const env = (await (await fetch(`${base}/api/runtime/env`)).json()) as Record<string, unknown>;
      assert.equal(env.gcpProject, 'my-proj-1');
      assert.equal(env.hasGeminiApiKey, false);
      assert.doesNotMatch(await readFile(path.join(dataDir, 'runtime.json'), 'utf8'), /secret-key-value/);
    } finally {
      await srv.close();
      await h.cleanup();
    }
  });
});

describe('legacy data', () => {
  it('loads sessions that still carry removed fields and ignores them', async () => {
    const h = await harness();
    const workspace = path.join(h.dir, 'ws');
    await mkdir(workspace);
    const dataDir = path.join(h.dir, 'data');
    await mkdir(dataDir, { recursive: true });
    const legacy = {
      id: 'old-1',
      workspaceId: 'w',
      cwd: workspace,
      title: 'Old',
      pinned: false,
      archived: false,
      driver: 'stream-json',
      model: 'm',
      effort: 'medium',
      mode: 'auto',
      agent: 'planner',
      sandbox: true,
      skipPermissions: true,
      goal: { enabled: true, objective: 'x', completionCriteria: 'y', maxIterations: 3, currentIteration: 1, status: 'running' },
      status: 'running',
      turns: [],
      pendingPermissions: [],
      cumulativeUsage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
      numTurns: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    await writeFile(path.join(dataDir, 'sessions.json'), JSON.stringify([legacy]));
    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: workspace,
      dataDir,
      agyBin: h.bin,
      userHome: h.userHome,
      // @ts-expect-error legacy option from before ACP became the only driver
      driver: 'stream-json',
    });
    try {
      const base = `http://127.0.0.1:${srv.port}`;
      const session = (await (await fetch(`${base}/api/sessions/old-1`)).json()) as Record<string, unknown>;
      assert.equal(session.status, 'idle');
      for (const key of ['driver', 'agent', 'sandbox', 'skipPermissions', 'goal']) {
        assert.equal(key in session, false, `${key} should be dropped`);
      }
      const patched = await fetch(`${base}/api/sessions/old-1`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sandbox: true, goal: { enabled: true }, driver: 'stream-json', title: 'Renamed' }),
      });
      const after = (await patched.json()) as Record<string, unknown>;
      assert.equal(after.title, 'Renamed');
      assert.equal('sandbox' in after, false);
      assert.equal('goal' in after, false);
      // The old driver endpoint still works and ignores the driver field
      const legacyDriver = await fetch(`${base}/api/runtime/driver`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ driver: 'stream-json' }),
      });
      assert.equal(legacyDriver.status, 200);
    } finally {
      await srv.close();
      await h.cleanup();
    }
  });
});

describe('account-driven model list and composer turbo mode', () => {
  it('parses only account-returned ACP and CLI models without merging hardcoded defaults', () => {
    const acp = parseAcpModels({
      sessionId: 's-1',
      models: {
        currentModelId: 'gemini-4-hydrogen-high',
        availableModels: [
          { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
          { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
          { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
          { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
          { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
          { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
          { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
        ],
      },
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: 'gemini-4-hydrogen',
          options: [
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
            { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'Extra' },
          ],
        },
      ],
      _meta: { antigravity: { tier: { name: 'Google AI Pro' } } },
    });

    assert.deepEqual(
      acp.models.map((m) => m.id),
      ['gemini-4-hydrogen', 'claude-opus-5-5', 'gpt-oss-120b-medium'],
    );
    assert.equal(acp.models.some((m) => m.id.includes('neon')), false);
    assert.deepEqual(acp.models[0].efforts, ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(acp.models[1].efforts, ['low', 'high']);
    assert.equal(acp.models[1].family, 'Claude');
    assert.deepEqual(acp.models[2].efforts, ['medium']);
    assert.equal(acp.models[2].family, 'OpenAI');
    assert.equal(acp.defaultModelId, 'gemini-4-hydrogen');
    assert.equal(acp.defaultEffort, 'high');
    assert.equal(acp.accountTier, 'Google AI Pro');

    // Legacy effort-suffixed model IDs still map to ACP base model + thought_level
    const resolved = resolveAcpModelSelection(
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          options: [{ value: 'gemini-4-hydrogen' }, { value: 'claude-opus-5-5' }],
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
        },
      ],
      { model: 'gemini-4-hydrogen-medium' },
    );
    assert.equal(resolved.modelValue, 'gemini-4-hydrogen');
    assert.equal(resolved.effortValue, 'medium');

    // CLI output parser strips spinner noise and never adds DEFAULT_MODELS
    const cliModels = parseAgyModelsCliOutput(
      '\r⠋ Fetching available models...\r⠙ Fetching available models...\n' +
        'gemini-4-hydrogen-high    Gemini 4 Hydrogen (High)\n' +
        'gemini-4-hydrogen-low     Gemini 4 Hydrogen (Low)\n' +
        'claude-sonnet-4-6         Claude Sonnet 4.6 (Thinking)\n',
    );
    assert.deepEqual(
      cliModels.map((m) => m.id),
      ['gemini-4-hydrogen', 'claude-sonnet-4-6'],
    );
    assert.deepEqual(cliModels[0].efforts, ['low', 'high']);
  });

  it('serves account-only models over /api/runtime and syncs Turbo mode with profile settings.json', async () => {
    const h = await harness();
    const workspace = path.join(h.dir, 'ws');
    await mkdir(workspace);
    const dataDir = path.join(h.dir, 'data');
    const prevSessionNew = process.env.FAKE_AGY_SESSION_NEW;
    process.env.FAKE_AGY_SESSION_NEW = JSON.stringify({
      models: {
        currentModelId: 'gemini-4-hydrogen-medium',
        availableModels: [
          { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
          { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
          { modelId: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
        ],
      },
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: 'gemini-4-hydrogen',
          options: [
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
          ],
        },
      ],
      _meta: { antigravity: { tier: { name: 'Google AI Pro' } } },
    });

    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: workspace,
      dataDir,
      agyBin: h.bin,
      userHome: h.userHome,
    });
    const base = `http://127.0.0.1:${srv.port}`;
    const settingsPath = path.join(dataDir, 'agy-profile', 'antigravity-acp', 'settings.json');
    try {
      const rt = (await (await fetch(`${base}/api/runtime`)).json()) as RuntimeStatus;
      assert.equal(rt.modelsSource, 'account');
      assert.equal(rt.accountTier, 'Google AI Pro');
      assert.equal(rt.defaultModelId, 'gemini-4-hydrogen');
      assert.deepEqual(
        rt.availableModels.map((m) => m.id),
        ['gemini-4-hydrogen', 'claude-sonnet-5-5'],
      );

      // New sessions inherit the account's default model
      const created = (await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd: workspace }),
        })
      ).json()) as { id: string; model: string; mode: string };
      assert.equal(created.model, 'gemini-4-hydrogen');

      // Enabling Turbo in the composer sets toolPermission=always-proceed & allowNonWorkspaceAccess=true
      const turboRes = await fetch(`${base}/api/sessions/${created.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'turbo' }),
      });
      assert.equal(turboRes.status, 200);
      assert.equal(((await turboRes.json()) as { mode: string }).mode, 'turbo');
      const turboSettings = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(turboSettings.toolPermission, 'always-proceed');
      assert.equal(turboSettings.allowNonWorkspaceAccess, true);
      assert.equal(turboSettings.enableTerminalSandbox, false);

      // Leaving Turbo restores non-turbo settings
      const askRes = await fetch(`${base}/api/sessions/${created.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'default' }),
      });
      assert.equal(askRes.status, 200);
      const restoredSettings = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
      assert.notEqual(restoredSettings.toolPermission, 'always-proceed');
      assert.notEqual(restoredSettings.allowNonWorkspaceAccess, true);

      // Account quota endpoint returns 5h and weekly limits for Google account auth
      const quotaRes = await fetch(`${base}/api/runtime/quota?refresh=1`);
      assert.equal(quotaRes.status, 200);
      const quota = (await quotaRes.json()) as AccountQuotaSnapshot;
      assert.equal(quota.available, true);
      assert.equal(quota.accountTier, 'Google AI Pro');
      assert.equal(quota.groups.length, 1);
      assert.deepEqual(
        quota.groups[0].buckets.map((b) => [b.window, b.remainingFraction]),
        [
          ['5h', 0.75],
          ['weekly', 0.92],
        ],
      );

      // Switching to API-key auth reports quota unavailable cleanly
      await fetch(`${base}/api/runtime/env`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ geminiApiKey: 'test-key' }),
      });
      const apiKeyQuota = (await (await fetch(`${base}/api/runtime/quota?refresh=1`)).json()) as AccountQuotaSnapshot;
      assert.equal(apiKeyQuota.available, false);
      assert.match(apiKeyQuota.error ?? '', /Google account/i);
    } finally {
      await srv.close();
      if (prevSessionNew === undefined) delete process.env.FAKE_AGY_SESSION_NEW;
      else process.env.FAKE_AGY_SESSION_NEW = prevSessionNew;
      await h.cleanup();
    }
  });

  it('parses structured JSON and TSV /usage quota output and filters epoch reset timestamps', () => {
    const jsonSnap = parseAgyUsageOutput(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  {
                    id: 'gemini-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 0.96,
                    reset_time: '2026-12-03T12:17:56Z',
                  },
                  {
                    id: 'gemini-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 0.85,
                    reset_time: '2026-11-27T07:08:05Z',
                  },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  {
                    id: '3p-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 1,
                    reset_time: '1970-01-01T00:00:00Z',
                  },
                  {
                    id: '3p-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 1,
                    reset_time: '1970-01-01T00:00:00Z',
                  },
                ],
              },
            ],
          },
        },
      }),
      'Google AI Pro',
    );
    assert.equal(jsonSnap.available, true);
    assert.equal(jsonSnap.groups.length, 2);
    // 5h is sorted before weekly
    assert.equal(jsonSnap.groups[0].buckets[0].window, '5h');
    assert.equal(jsonSnap.groups[0].buckets[1].window, 'weekly');
    assert.equal(jsonSnap.groups[0].buckets[0].resetTime, '2026-11-27T07:08:05.000Z');
    // Epoch reset timestamps are omitted
    assert.equal(jsonSnap.groups[1].buckets[0].resetTime, undefined);

    const tsvSnap = parseAgyUsageOutput(
      'Gemini Models\tWeekly Limit Remaining\t80%\t2026-12-03T12:00:00Z\n' +
        'Gemini Models\tFive Hour Limit Remaining\t45%\t2026-11-27T07:00:00Z\n',
    );
    assert.equal(tsvSnap.available, true);
    assert.deepEqual(
      tsvSnap.groups[0].buckets.map((b) => [b.window, b.remainingFraction]),
      [
        ['5h', 0.45],
        ['weekly', 0.8],
      ],
    );
  });
});

describe('isolated fallback Google account profiles (ToS-friendly)', () => {
  it('supports adding, signing into, manually switching, renaming, persisting, and deleting fallback profiles', async () => {
    const h = await harness();
    const workspace = path.join(h.dir, 'ws');
    await mkdir(workspace);
    const dataDir = path.join(h.dir, 'data');
    const prevLog = process.env.FAKE_AGY_LOG;
    process.env.FAKE_AGY_LOG = h.log;
    let srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: workspace,
      dataDir,
      agyBin: h.bin,
      userHome: h.userHome,
    });

    const req = (base: string, p: string, method = 'GET', body?: unknown) =>
      fetch(`${base}${p}`, {
        method,
        ...(body !== undefined
          ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
          : {}),
      });

    try {
      let base = `http://127.0.0.1:${srv.port}`;

      // 1. Default primary profile exists and points to <dataDir>/agy-profile
      const initial = (await (await req(base, '/api/agy/profiles')).json()) as {
        activeProfileId: string;
        profiles: AccountProfileSummary[];
      };
      assert.equal(initial.activeProfileId, 'default');
      assert.equal(initial.profiles.length, 1);
      assert.equal(initial.profiles[0].isPrimary, true);
      assert.equal(initial.profiles[0].profilePath, path.join(dataDir, 'agy-profile'));

      // Seed a user CLI preference on Primary (e.g. official useG1Credits) to verify non-managed settings seed cleanly.
      await req(base, '/api/cli-settings', 'PUT', { toolPermission: 'strict', useG1Credits: true });

      // 2. Create a fallback Google account profile without auto-activating it
      const createRes = await req(base, '/api/agy/profiles', 'POST', { name: 'Backup Account' });
      assert.equal(createRes.status, 201);
      const createdBody = (await createRes.json()) as {
        profile: AccountProfileSummary;
        activeProfileId: string;
        profiles: AccountProfileSummary[];
        runtime: RuntimeStatus;
      };
      const backup = createdBody.profile;
      assert.equal(backup.name, 'Backup Account');
      assert.equal(backup.isPrimary, false);
      assert.equal(backup.active, false);
      assert.equal(createdBody.activeProfileId, 'default');
      assert.ok(backup.profilePath.startsWith(path.join(dataDir, 'agy-profiles') + path.sep));

      // Non-managed settings were seeded into the new profile; managed keys remain clean (no secrets).
      const backupSettings = JSON.parse(
        await readFile(path.join(backup.profilePath, 'antigravity-acp', 'settings.json'), 'utf8'),
      ) as Record<string, unknown>;
      assert.equal(backupSettings.toolPermission, 'strict');
      assert.equal(backupSettings.useG1Credits, true);
      assert.deepEqual(backupSettings.auth, { type: 'oauth-personal' });

      // Duplicate names are rejected with 409
      assert.equal((await req(base, '/api/agy/profiles', 'POST', { name: 'backup account' })).status, 409);

      // 3. Sign into the inactive fallback profile directly via `agy acp --gemini-dir <backup> --login`
      const logBeforeSignIn = (await readFakeAgyLog(h.log)).length;
      const startRes = await req(base, '/api/agy/signin/start', 'POST', { profileId: backup.id });
      assert.equal(startRes.status, 200);
      const started = (await startRes.json()) as GoogleSignInStatus;
      assert.equal(started.phase, 'awaiting-code');
      assert.equal(started.profileId, backup.id);

      assert.equal((await req(base, '/api/agy/signin/submit', 'POST', { code: 'good-code' })).status, 200);
      let status: GoogleSignInStatus = { phase: 'verifying' };
      for (let i = 0; i < 80 && status.phase !== 'success'; i++) {
        await new Promise((r) => setTimeout(r, 40));
        status = (await (await req(base, '/api/agy/signin/status')).json()) as GoogleSignInStatus;
      }
      assert.equal(status.phase, 'success');
      assert.equal(status.profileId, backup.id);

      // Verify `--login` targeted the fallback profile's isolated `--gemini-dir` and did NOT probe it in the background
      const newSpawns = (await readFakeAgyLog(h.log))
        .slice(logBeforeSignIn)
        .filter((e) => e.kind === 'spawn');
      assert.equal(newSpawns.length, 1);
      assert.deepEqual(newSpawns[0].args, [
        'acp',
        '--gemini-dir',
        backup.profilePath,
        '--app-data-dir',
        'antigravity-acp',
        '--login',
      ]);

      // Runtime is still on Primary; Backup now records lastSignedInAt
      const rtBeforeSwitch = (await (await req(base, '/api/runtime')).json()) as RuntimeStatus;
      assert.equal(rtBeforeSwitch.activeProfileId, 'default');
      const backupMeta = rtBeforeSwitch.profiles?.find((p) => p.id === backup.id);
      assert.ok(backupMeta?.lastSignedInAt);

      // 4. Explicitly switch active profile to Backup
      const actRes = await req(base, `/api/agy/profiles/${backup.id}/activate`, 'POST', {});
      assert.equal(actRes.status, 200);
      const actBody = (await actRes.json()) as { activeProfileId: string; runtime: RuntimeStatus };
      assert.equal(actBody.activeProfileId, backup.id);
      assert.equal(actBody.runtime.profilePath, backup.profilePath);
      assert.equal(
        actBody.runtime.settingsPath,
        path.join(backup.profilePath, 'antigravity-acp', 'settings.json'),
      );

      // 5. Rename Backup and verify persistence across restart
      const renameRes = await req(base, `/api/agy/profiles/${backup.id}`, 'PATCH', { name: 'Work Account' });
      assert.equal(renameRes.status, 200);

      await srv.close();
      srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        defaultCwd: workspace,
        dataDir,
        agyBin: h.bin,
        userHome: h.userHome,
      });
      base = `http://127.0.0.1:${srv.port}`;

      const afterRestart = (await (await req(base, '/api/runtime')).json()) as RuntimeStatus;
      assert.equal(afterRestart.activeProfileId, backup.id);
      assert.equal(afterRestart.activeProfileName, 'Work Account');
      assert.equal(afterRestart.profilePath, backup.profilePath);

      // 6. Primary cannot be deleted; deleting active secondary profile falls back to Primary & removes dir
      assert.equal((await req(base, '/api/agy/profiles/default', 'DELETE')).status, 400);

      const delRes = await req(base, `/api/agy/profiles/${backup.id}`, 'DELETE');
      assert.equal(delRes.status, 200);
      const delBody = (await delRes.json()) as { activeProfileId: string; runtime: RuntimeStatus };
      assert.equal(delBody.activeProfileId, 'default');
      assert.equal(delBody.runtime.profilePath, path.join(dataDir, 'agy-profile'));
      await assert.rejects(lstat(backup.profilePath));

      // 7. Quota exhaustion error gives a clear ToS-friendly hint
      assert.match(
        formatAcpRpcError(-32000, 'RESOURCE_EXHAUSTED: quota limit', 'oauth-personal').message,
        /AI credit overages.*switch to another signed-in profile/i,
      );
    } finally {
      await srv.close();
      if (prevLog === undefined) delete process.env.FAKE_AGY_LOG;
      else process.env.FAKE_AGY_LOG = prevLog;
      await h.cleanup();
    }
  });

  it('learns live ACP context windows per model, updates runtime, and persists them across restarts', async () => {
    // Unit checks for canonical key and overlay behavior
    assert.equal(canonicalModelContextKey('claude-opus-5-5-high'), 'claude-opus-5-5');
    const overlaid = applyObservedContextWindows(
      [
        {
          id: 'claude-opus-5-5',
          label: 'Claude Opus 5.5',
          family: 'Claude',
          contextWindow: 200_000,
          contextWindowSource: 'estimated',
          efforts: ['medium', 'high'],
          defaultEffort: 'medium',
          description: 'Claude',
        },
        {
          id: 'claude-sonnet-5-5',
          label: 'Claude Sonnet 5.5',
          family: 'Claude',
          contextWindow: 200_000,
          contextWindowSource: 'estimated',
          efforts: ['medium'],
          defaultEffort: 'medium',
          description: 'Claude',
        },
      ],
      { 'claude-opus-5-5': 1_000_000 },
    );
    assert.equal(overlaid[0].contextWindow, 1_000_000);
    assert.equal(overlaid[0].contextWindowSource, 'observed');
    assert.equal(overlaid[1].contextWindow, 200_000);
    assert.equal(overlaid[1].contextWindowSource, 'estimated');

    const h = await harness();
    const workspace = path.join(h.dir, 'ws');
    await mkdir(workspace);
    const dataDir = path.join(h.dir, 'data');
    const prevSessionNew = process.env.FAKE_AGY_SESSION_NEW;
    const prevUsageUpdate = process.env.FAKE_AGY_USAGE_UPDATE;
    process.env.FAKE_AGY_SESSION_NEW = JSON.stringify({
      models: {
        currentModelId: 'claude-opus-5-5-medium',
        availableModels: [
          { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
          { modelId: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
        ],
      },
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: 'claude-opus-5-5',
          options: [
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
            { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
          ],
        },
      ],
      _meta: { antigravity: { tier: { name: 'Google AI Pro' } } },
    });
    process.env.FAKE_AGY_USAGE_UPDATE = JSON.stringify({ used: 4200, size: 1_000_000 });

    let srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: workspace,
      dataDir,
      agyBin: h.bin,
      userHome: h.userHome,
    });
    try {
      let base = `http://127.0.0.1:${srv.port}`;
      const before = (await (await fetch(`${base}/api/runtime`)).json()) as RuntimeStatus;
      const opusBefore = before.availableModels.find((m) => m.id === 'claude-opus-5-5');
      assert.equal(opusBefore?.contextWindow, 200_000);
      assert.equal(opusBefore?.contextWindowSource, 'estimated');

      // Run a turn on claude-opus-5-5 so fake-agy emits usage_update with size=1_000_000
      const created = (await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd: workspace, model: 'claude-opus-5-5' }),
        })
      ).json()) as { id: string };

      const sendRes = await fetch(`${base}/api/sessions/${created.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'ping' }),
      });
      assert.equal(sendRes.status, 200);

      // Wait until the turn finishes and runtime updates with the observed context window
      let opusAfter: RuntimeStatus['availableModels'][number] | undefined;
      for (let i = 0; i < 40; i++) {
        const rt = (await (await fetch(`${base}/api/runtime`)).json()) as RuntimeStatus;
        opusAfter = rt.availableModels.find((m) => m.id === 'claude-opus-5-5');
        if (opusAfter?.contextWindowSource === 'observed') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(opusAfter?.contextWindow, 1_000_000);
      assert.equal(opusAfter?.contextWindowSource, 'observed');

      // Unvisited models remain estimated
      const after = (await (await fetch(`${base}/api/runtime`)).json()) as RuntimeStatus;
      const sonnetAfter = after.availableModels.find((m) => m.id === 'claude-sonnet-5-5');
      assert.equal(sonnetAfter?.contextWindow, 200_000);
      assert.equal(sonnetAfter?.contextWindowSource, 'estimated');

      // Restart server and verify the observed context window persists from runtime.json
      await srv.close();
      srv = await startServer({
        port: 0,
        host: '127.0.0.1',
        defaultCwd: workspace,
        dataDir,
        agyBin: h.bin,
        userHome: h.userHome,
      });
      base = `http://127.0.0.1:${srv.port}`;
      const afterRestart = (await (await fetch(`${base}/api/runtime`)).json()) as RuntimeStatus;
      const opusRestart = afterRestart.availableModels.find((m) => m.id === 'claude-opus-5-5');
      assert.equal(opusRestart?.contextWindow, 1_000_000);
      assert.equal(opusRestart?.contextWindowSource, 'observed');

      // Switching to a separate profile isolates observed context windows per profile
      const createProf = await fetch(`${base}/api/agy/profiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Other Plan' }),
      });
      assert.equal(createProf.status, 201);
      const otherProf = (await createProf.json()) as { profile: { id: string } };
      const actRes = await fetch(`${base}/api/agy/profiles/${otherProf.profile.id}/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(actRes.status, 200);
      const otherRt = (await (await fetch(`${base}/api/runtime`)).json()) as RuntimeStatus;
      const opusOther = otherRt.availableModels.find((m) => m.id === 'claude-opus-5-5');
      assert.equal(opusOther?.contextWindow, 200_000);
      assert.equal(opusOther?.contextWindowSource, 'estimated');
    } finally {
      await srv.close();
      if (prevSessionNew === undefined) delete process.env.FAKE_AGY_SESSION_NEW;
      else process.env.FAKE_AGY_SESSION_NEW = prevSessionNew;
      if (prevUsageUpdate === undefined) delete process.env.FAKE_AGY_USAGE_UPDATE;
      else process.env.FAKE_AGY_USAGE_UPDATE = prevUsageUpdate;
      await h.cleanup();
    }
  });
});

describe('newest agy ACP fixes and 1.5.16–1.5.25 capabilities', () => {
  it('sends session/close as a JSON-RPC request and cleans up probe conversation artifacts', async () => {
    const h = await harness();
    const prevLog = process.env.FAKE_AGY_LOG;
    const prevCaps = process.env.FAKE_AGY_CAPS;
    const prevCreateDb = process.env.FAKE_AGY_CREATE_PROBE_DB;
    try {
      process.env.FAKE_AGY_LOG = h.log;
      process.env.FAKE_AGY_CAPS = JSON.stringify({
        loadSession: true,
        promptCapabilities: { embeddedContext: true },
        sessionCapabilities: {
          resume: {},
          close: {},
          fork: {},
          list: {},
          additionalDirectories: {},
        },
        auth: { logout: {} },
        _meta: { antigravity: { systemPrompt: { append: true }, autoReview: true } },
      });
      process.env.FAKE_AGY_CREATE_PROBE_DB = '1';

      const cfg = loadServerConfig({
        agyBin: h.bin,
        dataDir: h.dir,
        defaultCwd: h.dir,
        userHome: h.userHome,
      });
      const rt = await probeAgyRuntime(cfg, PERSONAL, h.profileDir);
      assert.deepEqual(rt.acpCapabilities, {
        load: true,
        resume: true,
        close: true,
        fork: true,
        list: true,
        additionalDirectories: true,
        embeddedContext: true,
        systemPromptAppend: true,
        logout: true,
        autoReview: true,
      });

      const closeRpcs = await rpcs(h, 'session/close');
      assert.equal(closeRpcs.length, 1);
      assert.notEqual(closeRpcs[0]?.id, undefined, 'session/close must include JSON-RPC id');

      // Probe conversation artifacts must have been deleted
      const acpDir = path.join(h.profileDir, 'antigravity-acp');
      await assert.rejects(() => lstat(path.join(acpDir, 'conversations', 'fake-sess-1.db')));
      await assert.rejects(() => lstat(path.join(acpDir, 'brain', 'fake-sess-1')));

      // Also verify AcpCliDriver.closeSession sends session/close with an id
      const driver = driverFor(h, { sessionCapabilities: { close: {} } });
      await driver.sendPrompt(sessionConfig(h), 'hello', undefined, callbacks());
      await driver.closeSession('s1');
      const allCloseRpcs = await rpcs(h, 'session/close');
      assert.equal(allCloseRpcs.length, 2);
      assert.notEqual(allCloseRpcs[1]?.id, undefined);
    } finally {
      if (prevLog === undefined) delete process.env.FAKE_AGY_LOG;
      else process.env.FAKE_AGY_LOG = prevLog;
      if (prevCaps === undefined) delete process.env.FAKE_AGY_CAPS;
      else process.env.FAKE_AGY_CAPS = prevCaps;
      if (prevCreateDb === undefined) delete process.env.FAKE_AGY_CREATE_PROBE_DB;
      else process.env.FAKE_AGY_CREATE_PROBE_DB = prevCreateDb;
      await h.cleanup();
    }
  });

  it('isolates session/load replay notifications from active turn callbacks', async () => {
    const h = await harness();
    const driver = driverFor(h, { loadSession: true }, PERSONAL, undefined, {
      FAKE_AGY_LOAD_REPLAY: '1',
    });
    try {
      const cb = callbacks();
      const toolIds: string[] = [];
      cb.onToolUpdate = (t) => toolIds.push(t.id);
      await driver.sendPrompt(
        sessionConfig(h, { cliConversationId: 'old-conv-1' }),
        'new turn',
        undefined,
        cb,
      );
      assert.equal(cb.text(), 'ok');
      assert.ok(!cb.text().includes('REPLAYED_OLD_TEXT'));
      assert.deepEqual(toolIds, []);
    } finally {
      await driver.dispose();
      await h.cleanup();
    }
  });

  it('encodes resource_link URIs with spaces, uses embeddedContext resources, and passes additionalDirectories', async () => {
    const h = await harness();
    const driver = driverFor(h, {
      promptCapabilities: { embeddedContext: true },
      sessionCapabilities: { additionalDirectories: {} },
    });
    try {
      const extraDir = path.join(h.dir, 'extra-lib');
      await driver.sendPrompt(
        sessionConfig(h, {
          additionalDirectories: [extraDir],
          quotes: [
            {
              id: 'q1',
              kind: 'file',
              source: 'docs/my file #1.md',
              filePath: 'docs/my file #1.md',
              lineRange: '10-20',
              text: 'hello embedded context',
            },
          ],
        }),
        'inspect',
        ['notes/dir with space/file #2.txt'],
        callbacks(),
      );

      const [sessionNew] = await rpcs(h, 'session/new');
      assert.deepEqual(sessionNew?.params?.additionalDirectories, [extraDir]);

      const [promptRpc] = await rpcs(h, 'session/prompt');
      const blocks = (promptRpc?.params?.prompt ?? []) as Array<Record<string, unknown>>;
      const resourceBlock = blocks.find((b) => b.type === 'resource') as
        | { resource?: { uri?: string; text?: string } }
        | undefined;
      assert.ok(resourceBlock?.resource);
      assert.match(resourceBlock!.resource!.uri!, /^file:\/\/.*my%20file%20%231\.md#L10-20$/);
      assert.equal(resourceBlock!.resource!.text, 'hello embedded context');

      const linkBlock = blocks.find((b) => b.type === 'resource_link') as
        | { uri?: string; name?: string }
        | undefined;
      assert.ok(linkBlock?.uri);
      assert.match(linkBlock!.uri!, /^file:\/\/.*dir%20with%20space\/file%20%232\.txt$/);
    } finally {
      await driver.dispose();
      await h.cleanup();
    }
  });

  it('recovers automatically from mid-session -32002 by opening a fresh session', async () => {
    const h = await harness();
    const marker = path.join(h.dir, '32002-once');
    const driver = driverFor(h, {}, PERSONAL, undefined, {
      FAKE_AGY_FAIL_FIRST_PROMPT_32002: '1',
      FAKE_AGY_32002_MARKER: marker,
    });
    try {
      const cb = callbacks();
      await driver.sendPrompt(sessionConfig(h), 'retry me', undefined, cb);
      assert.equal(cb.result().status, 'done');
      assert.equal(cb.text(), 'ok');
      const prompts = await rpcs(h, 'session/prompt');
      assert.equal(prompts.length, 2);
      const news = await rpcs(h, 'session/new');
      assert.equal(news.length, 2);
    } finally {
      await driver.dispose();
      await h.cleanup();
    }
  });

  it('supports native session/fork, elicitation/create, autoReview, live mode/commands, config_option_update default preservation, and ACP logout over HTTP', async () => {
    const h = await harness();
    const workspace = path.join(h.dir, 'repo');
    const dataDir = path.join(h.dir, 'data');
    await mkdir(workspace, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const prevLog = process.env.FAKE_AGY_LOG;
    const prevCaps = process.env.FAKE_AGY_CAPS;
    const prevSessionNew = process.env.FAKE_AGY_SESSION_NEW;
    const prevPromptEmit = process.env.FAKE_AGY_PROMPT_EMIT;
    const prevError = process.env.FAKE_AGY_ERROR;

    process.env.FAKE_AGY_LOG = h.log;
    process.env.FAKE_AGY_CAPS = JSON.stringify({
      sessionCapabilities: { resume: {}, close: {}, fork: {} },
      auth: { logout: {} },
    });
    process.env.FAKE_AGY_SESSION_NEW = JSON.stringify({
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking',
          category: 'thought_level',
          currentValue: 'high',
          options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
        },
      ],
    });
    process.env.FAKE_AGY_PROMPT_EMIT = JSON.stringify([
      {
        method: 'session/update',
        params: {
          sessionId: 'fake-sess-1',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'review-pr', description: 'Review current pull request', input: { hint: '<pr-number>' } },
            ],
          },
        },
      },
      {
        method: 'session/update',
        params: {
          sessionId: 'fake-sess-1',
          update: { sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' },
        },
      },
      {
        method: 'session/update',
        params: {
          sessionId: 'fake-sess-1',
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                currentValue: 'gemini-4-hydrogen',
                options: [
                  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                  { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
                ],
              },
              {
                id: 'thought_level',
                name: 'Thinking',
                category: 'thought_level',
                currentValue: 'low',
                options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
              },
            ],
          },
        },
      },
      {
        method: 'session/update',
        params: {
          sessionId: 'fake-sess-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-auto-1',
            kind: 'command',
            title: 'Run tests',
            status: 'completed',
            _meta: {
              antigravity: {
                autoReview: { decision: 'auto_approved', reason: 'Safe test command' },
              },
            },
          },
        },
      },
      {
        id: 777,
        method: 'elicitation/create',
        params: {
          elicitationId: 'el-1',
          mode: 'form',
          message: 'Choose deploy target',
          requestedSchema: {
            type: 'object',
            required: ['target'],
            properties: {
              target: { type: 'string', enum: ['staging', 'prod'] },
            },
          },
        },
      },
    ]);

    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: workspace,
      dataDir,
      agyBin: h.bin,
      userHome: h.userHome,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
      const rtBefore = (await (await fetch(`${base}/api/runtime`)).json()) as RuntimeStatus;
      assert.equal(rtBefore.defaultModelId, 'gemini-4-neon');
      assert.equal(rtBefore.defaultEffort, 'high');

      // Start session & run prompt triggering commands, mode, config update, autoReview, and elicitation
      const created = (await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cwd: workspace, mode: 'default' }),
        })
      ).json()) as Session;

      const sendRes = await fetch(`${base}/api/sessions/${created.id}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'deploy' }),
      });
      assert.equal(sendRes.status, 200);

      // Wait for elicitation card to appear on session
      let pendingEl: ElicitationRequest | undefined;
      for (let i = 0; i < 60; i++) {
        const s = (await (await fetch(`${base}/api/sessions/${created.id}`)).json()) as Session;
        pendingEl = (s.pendingElicitations ?? []).find((e) => !e.resolved);
        if (pendingEl) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(pendingEl, 'expected pending elicitation on session');
      assert.equal(pendingEl!.message, 'Choose deploy target');
      assert.equal(pendingEl!.fields[0]?.name, 'target');

      // Answer the elicitation over HTTP
      const ansRes = await fetch(
        `${base}/api/sessions/${created.id}/elicitations/${pendingEl!.id}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'accept', content: { target: 'staging' } }),
        },
      );
      assert.equal(ansRes.status, 200);

      // Wait for turn to finish
      let finishedSession: Session | undefined;
      for (let i = 0; i < 60; i++) {
        const s = (await (await fetch(`${base}/api/sessions/${created.id}`)).json()) as Session;
        if (s.status === 'idle') {
          finishedSession = s;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(finishedSession);
      assert.equal(finishedSession!.mode, 'accept-edits');
      assert.equal(finishedSession!.availableCommands?.[0]?.command, '/review-pr');
      assert.equal(finishedSession!.availableCommands?.[0]?.argsHint, '<pr-number>');
      const assistantTurn = finishedSession!.turns.find((t) => t.role === 'assistant');
      assert.match(assistantTurn?.content ?? '', /elicited:\{"action":"accept","content":\{"target":"staging"\}\}/);
      assert.equal(assistantTurn?.toolCalls[0]?.autoReview?.decision, 'auto_approved');
      assert.equal(assistantTurn?.toolCalls[0]?.autoReview?.reason, 'Safe test command');

      // config_option_update must NOT have clobbered global defaultModelId / defaultEffort
      const rtAfter = (await (await fetch(`${base}/api/runtime`)).json()) as RuntimeStatus;
      assert.equal(rtAfter.defaultModelId, 'gemini-4-neon');
      assert.equal(rtAfter.defaultEffort, 'high');

      // Native session/fork without upToTurnId preserves forked cliConversationId
      const forkFull = (await (
        await fetch(`${base}/api/sessions/${created.id}/fork`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json()) as Session;
      assert.equal(forkFull.cliConversationId, 'fork-fake-sess-1');
      assert.equal((await rpcs(h, 'session/fork')).length, 1);

      // Fork WITH upToTurnId stays local and does NOT invoke session/fork
      const firstTurnId = finishedSession!.turns[0]!.id;
      const forkPartial = (await (
        await fetch(`${base}/api/sessions/${created.id}/fork`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ upToTurnId: firstTurnId }),
        })
      ).json()) as Session;
      assert.equal(forkPartial.cliConversationId, undefined);
      assert.equal((await rpcs(h, 'session/fork')).length, 1);

      // Native ACP logout via POST /api/agy/profiles/:id/logout
      const logoutRes = await fetch(`${base}/api/agy/profiles/default/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(logoutRes.status, 200);
      const logoutRpcs = await rpcs(h, 'logout');
      assert.equal(logoutRpcs.length, 1);
      assert.notEqual(logoutRpcs[0]?.id, undefined);

      // Unsupported logout (-32601) returns 501 cleanly
      process.env.FAKE_AGY_ERROR = JSON.stringify({
        method: 'logout',
        code: -32601,
        message: 'Method not found',
      });
      const unsupportedRes = await fetch(`${base}/api/agy/profiles/default/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(unsupportedRes.status, 501);
    } finally {
      await srv.close();
      if (prevLog === undefined) delete process.env.FAKE_AGY_LOG;
      else process.env.FAKE_AGY_LOG = prevLog;
      if (prevCaps === undefined) delete process.env.FAKE_AGY_CAPS;
      else process.env.FAKE_AGY_CAPS = prevCaps;
      if (prevSessionNew === undefined) delete process.env.FAKE_AGY_SESSION_NEW;
      else process.env.FAKE_AGY_SESSION_NEW = prevSessionNew;
      if (prevPromptEmit === undefined) delete process.env.FAKE_AGY_PROMPT_EMIT;
      else process.env.FAKE_AGY_PROMPT_EMIT = prevPromptEmit;
      if (prevError === undefined) delete process.env.FAKE_AGY_ERROR;
      else process.env.FAKE_AGY_ERROR = prevError;
      await h.cleanup();
    }
  });

  it('QuotaService prefers `agy usage --json` and falls back to `agy -p /usage --output-format json`', async () => {
    const h = await harness();
    try {
      // 1. Primary path: `agy usage --json`
      const svc1 = new QuotaService({
        agyBin: () => h.bin,
        isAgyInstalled: () => true,
        profileDir: h.profileDir,
        getAuth: () => PERSONAL,
        userHome: h.userHome,
        baseEnv: { ...process.env, FAKE_AGY_LOG: h.log },
      });
      const snap1 = await svc1.getQuota(true);
      assert.equal(snap1.available, true);
      assert.equal(snap1.groups[0]?.name, 'Gemini Models');
      const spawns1 = (await readFakeAgyLog(h.log)).filter((e) => e.kind === 'spawn');
      assert.deepEqual(spawns1[0]?.args, ['usage', '--json']);

      // 2. Fallback path when `usage` subcommand is rejected on older CLI
      const log2 = path.join(h.dir, 'fake-agy-fallback.log');
      const svc2 = new QuotaService({
        agyBin: () => h.bin,
        isAgyInstalled: () => true,
        profileDir: h.profileDir,
        getAuth: () => PERSONAL,
        userHome: h.userHome,
        baseEnv: {
          ...process.env,
          FAKE_AGY_LOG: log2,
          FAKE_AGY_USAGE_SUBCMD_UNSUPPORTED: '1',
        },
      });
      const snap2 = await svc2.getQuota(true);
      assert.equal(snap2.available, true);
      const spawns2 = (await readFakeAgyLog(log2)).filter((e) => e.kind === 'spawn');
      assert.deepEqual(spawns2[0]?.args, ['usage', '--json']);
      assert.deepEqual(spawns2[1]?.args, ['-p', '/usage', '--output-format', 'json']);
    } finally {
      await h.cleanup();
    }
  });

  it('AcpCliDriver.steerPrompt injects concurrent session/prompt without session/cancel, keeps tools intact, and folds usage', async () => {
    const h = await harness();
    const driver = driverFor(h, {}, PERSONAL, undefined, { FAKE_AGY_STEER_MODE: 'handoff' });
    try {
      const tools: Array<{ id: string; status: string; title: string; output?: string; parameters?: Record<string, unknown> }> = [];
      let text = '';
      let completeCount = 0;
      let finalResult: { status: string; usage?: { inputTokens: number; outputTokens: number; totalTokens: number } } | undefined;
      let sawToolStart!: () => void;
      const toolStarted = new Promise<void>((r) => { sawToolStart = r; });

      const turnPromise = driver.sendPrompt(
        sessionConfig(h),
        'run initial task',
        undefined,
        {
          onTextDelta: (d) => { text += d; },
          onToolUpdate: (t) => {
            tools.push({ id: t.id, status: t.status, title: t.title, output: t.output, parameters: t.parameters });
            if (t.id === 'fc-steer-1' && t.status === 'running') sawToolStart();
          },
          onPermissionRequest: async () => ({ optionId: 'allow_once', kind: 'allow_once' }),
          onTurnComplete: (r) => {
            completeCount += 1;
            finalResult = r;
          },
        },
      );

      await toolStarted;
      const steerRes = await driver.steerPrompt(sessionConfig(h), 'also check banana');
      assert.deepEqual(steerRes, { outcome: 'delivered' });
      // Early P1 handoff must NOT settle the turn prematurely
      assert.equal(completeCount, 0);

      await turnPromise;
      assert.equal(completeCount, 1);
      assert.equal(finalResult?.status, 'done');
      assert.equal(finalResult?.usage?.inputTokens, 300);
      assert.equal(finalResult?.usage?.outputTokens, 35);
      assert.equal(finalResult?.usage?.totalTokens, 335);
      assert.equal(text, 'part1 steered:also check banana');

      // In-flight tool completion kept original parameters & title from before the handoff
      const finalTool = tools[tools.length - 1];
      assert.equal(finalTool?.id, 'fc-steer-1');
      assert.equal(finalTool?.status, 'done');
      assert.equal(finalTool?.title, 'Run slow test');
      assert.equal(finalTool?.parameters?.CommandLine, 'npm test');
      assert.equal(finalTool?.output, 'TOOL_OK');

      // Never sent session/cancel
      const cancels = await rpcs(h, 'session/cancel');
      assert.equal(cancels.length, 0);
      const prompts = await rpcs(h, 'session/prompt');
      assert.equal(prompts.length, 2);
    } finally {
      await driver.dispose();
      await h.cleanup();
    }
  });

  it('AcpCliDriver.steerPrompt reports waiting_permission on -32603 without breaking the active turn, then delivers after approval', async () => {
    const h = await harness();
    const driver = driverFor(h, {}, PERSONAL, undefined, { FAKE_AGY_STEER_MODE: 'permission' });
    try {
      let resolvePermission!: (d: { optionId: string; kind: 'allow_once' }) => void;
      let permArrived!: () => void;
      const permReady = new Promise<void>((r) => { permArrived = r; });
      let text = '';
      let finalStatus = '';

      const turnPromise = driver.sendPrompt(
        sessionConfig(h),
        'need approval',
        undefined,
        {
          onTextDelta: (d) => { text += d; },
          onToolUpdate: () => {},
          onPermissionRequest: () => {
            permArrived();
            return new Promise((resolve) => { resolvePermission = resolve; });
          },
          onTurnComplete: (r) => { finalStatus = r.status; },
        },
      );

      await permReady;
      const blocked = await driver.steerPrompt(sessionConfig(h), 'steer while waiting');
      assert.equal(blocked.outcome, 'waiting_permission');
      assert.equal(finalStatus, '');

      // Approving permission lets the turn continue and accept the retry steer cleanly
      resolvePermission({ optionId: 'allow_once', kind: 'allow_once' });
      await new Promise((r) => setTimeout(r, 20));
      const delivered = await driver.steerPrompt(sessionConfig(h), 'steer after approval');
      assert.deepEqual(delivered, { outcome: 'delivered' });

      await turnPromise;
      assert.equal(finalStatus, 'done');
      assert.equal(text, 'after-perm-ok');
    } finally {
      await driver.dispose();
      await h.cleanup();
    }
  });
});
