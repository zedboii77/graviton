/**
 * Registry of named, isolated `agy` account profiles (`--gemini-dir`).
 *
 * Design principles (Antigravity ToS-friendly):
 * - Every profile is a separate `--gemini-dir` directory authenticated solely via the official
 *   `agy acp --login` flow. Graviton never reads, copies, or proxies OAuth tokens.
 * - Switching profiles is strictly explicit and user-initiated. There is no automatic
 *   429/quota-exhaustion rotation, load-balancing, or background polling of inactive accounts.
 * - Only non-secret metadata (display name, timestamps, last observed plan tier) is persisted
 *   in `<dataDir>/profiles.json`.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AccountProfileSummary } from '@graviton/shared';
import {
  MANAGED_SETTINGS_KEYS,
  mirrorProfileMcpConfig,
  prepareAgyProfile,
  readProfileSettingsFile,
  resolveAgyProfile,
  writeProfileSettings,
  type AgyAuthConfig,
} from './agy-profile.js';

export const PRIMARY_PROFILE_ID = 'default';
const PRIMARY_DEFAULT_NAME = 'Primary';
const MAX_PROFILES = 10;
const MAX_PROFILE_NAME_LEN = 48;
const SAFE_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

export class ProfileRegistryError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

interface StoredProfileRecord {
  id: string;
  name: string;
  accountTier?: string;
  lastSignedInAt?: number;
  createdAt: number;
}

interface StoredProfileFile {
  activeProfileId: string;
  profiles: StoredProfileRecord[];
}

function sanitizeProfileName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ProfileRegistryError('Profile name is required.', 400);
  }
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) {
    throw new ProfileRegistryError('Profile name cannot be empty.', 400);
  }
  if (clean.length > MAX_PROFILE_NAME_LEN) {
    throw new ProfileRegistryError(
      `Profile name must be at most ${MAX_PROFILE_NAME_LEN} characters.`,
      400,
    );
  }
  return clean;
}

export class ProfileRegistry {
  private readonly storePath: string;
  private readonly primaryDir: string;
  private readonly secondaryRoot: string;
  private activeProfileId: string = PRIMARY_PROFILE_ID;
  private profiles: StoredProfileRecord[] = [];

  constructor(private readonly dataDir: string) {
    this.storePath = path.join(this.dataDir, 'profiles.json');
    this.primaryDir = path.resolve(this.dataDir, 'agy-profile');
    this.secondaryRoot = path.resolve(this.dataDir, 'agy-profiles');
  }

  async init(): Promise<void> {
    const now = Date.now();
    try {
      const raw = await fs.readFile(this.storePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredProfileFile>;
      if (Array.isArray(parsed.profiles)) {
        const seen = new Set<string>();
        const loaded: StoredProfileRecord[] = [];
        for (const item of parsed.profiles) {
          if (!item || typeof item !== 'object') continue;
          const id = typeof item.id === 'string' ? item.id.trim() : '';
          if (!id || seen.has(id)) continue;
          if (id !== PRIMARY_PROFILE_ID && !SAFE_PROFILE_ID_RE.test(id)) continue;
          const name =
            typeof item.name === 'string' && item.name.trim()
              ? item.name.trim().slice(0, MAX_PROFILE_NAME_LEN)
              : id === PRIMARY_PROFILE_ID
                ? PRIMARY_DEFAULT_NAME
                : id;
          seen.add(id);
          loaded.push({
            id,
            name,
            ...(typeof item.accountTier === 'string' && item.accountTier.trim()
              ? { accountTier: item.accountTier.trim() }
              : {}),
            ...(typeof item.lastSignedInAt === 'number' && Number.isFinite(item.lastSignedInAt)
              ? { lastSignedInAt: item.lastSignedInAt }
              : {}),
            createdAt:
              typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
                ? item.createdAt
                : now,
          });
        }
        this.profiles = loaded;
      }
      if (typeof parsed.activeProfileId === 'string') {
        this.activeProfileId = parsed.activeProfileId;
      }
    } catch {
      // First run or missing profiles.json
    }

    // Ensure the built-in primary profile always exists and is first.
    const primaryIdx = this.profiles.findIndex((p) => p.id === PRIMARY_PROFILE_ID);
    if (primaryIdx === -1) {
      this.profiles.unshift({
        id: PRIMARY_PROFILE_ID,
        name: PRIMARY_DEFAULT_NAME,
        createdAt: now,
      });
    } else if (primaryIdx > 0) {
      const [primary] = this.profiles.splice(primaryIdx, 1);
      this.profiles.unshift(primary);
    }

    if (!this.profiles.some((p) => p.id === this.activeProfileId)) {
      this.activeProfileId = PRIMARY_PROFILE_ID;
    }
  }

  private async persist(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    const payload: StoredProfileFile = {
      activeProfileId: this.activeProfileId,
      profiles: this.profiles,
    };
    await fs.writeFile(this.storePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }

  private resolveDirForId(id: string): string {
    if (id === PRIMARY_PROFILE_ID) return this.primaryDir;
    if (!SAFE_PROFILE_ID_RE.test(id)) {
      throw new ProfileRegistryError('Invalid profile ID.', 400);
    }
    const dir = path.resolve(this.secondaryRoot, id);
    if (!dir.startsWith(`${this.secondaryRoot}${path.sep}`)) {
      throw new ProfileRegistryError('Invalid profile path.', 400);
    }
    return dir;
  }

  private toSummary(record: StoredProfileRecord): AccountProfileSummary {
    return {
      id: record.id,
      name: record.name,
      isPrimary: record.id === PRIMARY_PROFILE_ID,
      active: record.id === this.activeProfileId,
      profilePath: this.resolveDirForId(record.id),
      ...(record.accountTier ? { accountTier: record.accountTier } : {}),
      ...(record.lastSignedInAt !== undefined ? { lastSignedInAt: record.lastSignedInAt } : {}),
      createdAt: record.createdAt,
    };
  }

  list(): AccountProfileSummary[] {
    return this.profiles.map((p) => this.toSummary(p));
  }

  getActive(): AccountProfileSummary {
    const found =
      this.profiles.find((p) => p.id === this.activeProfileId) ??
      this.profiles[0] ?? {
        id: PRIMARY_PROFILE_ID,
        name: PRIMARY_DEFAULT_NAME,
        createdAt: Date.now(),
      };
    return this.toSummary(found);
  }

  get(id: string): AccountProfileSummary | undefined {
    const found = this.profiles.find((p) => p.id === id);
    return found ? this.toSummary(found) : undefined;
  }

  getActiveProfileId(): string {
    return this.activeProfileId;
  }

  getActiveProfileDir(): string {
    return this.resolveDirForId(this.activeProfileId);
  }

  resolveProfileDir(profileId?: string): { profileId: string; profileDir: string } {
    if (!profileId || !profileId.trim()) {
      return { profileId: this.activeProfileId, profileDir: this.getActiveProfileDir() };
    }
    const target = this.profiles.find((p) => p.id === profileId);
    if (!target) {
      throw new ProfileRegistryError(`Account profile '${profileId}' not found.`, 404);
    }
    return { profileId: target.id, profileDir: this.resolveDirForId(target.id) };
  }

  async create(input: {
    name: string;
    auth: AgyAuthConfig;
    userHome?: string;
    copySettingsFromActive?: boolean;
  }): Promise<AccountProfileSummary> {
    const name = sanitizeProfileName(input.name);
    if (this.profiles.length >= MAX_PROFILES) {
      throw new ProfileRegistryError(
        `You can keep up to ${MAX_PROFILES} isolated account profiles.`,
        400,
      );
    }
    if (this.profiles.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
      throw new ProfileRegistryError(`An account profile named "${name}" already exists.`, 409);
    }

    const id = `acct-${randomBytes(4).toString('hex')}`;
    const dir = this.resolveDirForId(id);
    const targetProfile = resolveAgyProfile(dir);

    // Prepare the isolated directory and user ~/.gemini skill/rule symlinks.
    await prepareAgyProfile({
      profile: targetProfile,
      auth: input.auth,
      userHome: input.userHome,
    });

    // Optionally seed non-managed CLI preferences (permissions, MCP servers, verbosity, etc.)
    // from the active profile's settings.json. Never copies credentials or auth/gcp blocks.
    if (input.copySettingsFromActive !== false) {
      const sourceProfile = resolveAgyProfile(this.getActiveProfileDir());
      const sourceSettings = await readProfileSettingsFile(sourceProfile.settingsPath);
      const nonManaged: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(sourceSettings)) {
        if (!(MANAGED_SETTINGS_KEYS as readonly string[]).includes(k)) {
          nonManaged[k] = v;
        }
      }
      if (Object.keys(nonManaged).length > 0) {
        await writeProfileSettings(targetProfile.settingsPath, input.auth, nonManaged);
      }
      await mirrorProfileMcpConfig(sourceProfile.mcpConfigPath, targetProfile.mcpConfigPath, {
        onlyIfNonEmpty: true,
      });
    }

    const record: StoredProfileRecord = {
      id,
      name,
      createdAt: Date.now(),
    };
    this.profiles.push(record);
    await this.persist();
    return this.toSummary(record);
  }

  async rename(id: string, rawName: string): Promise<AccountProfileSummary> {
    const record = this.profiles.find((p) => p.id === id);
    if (!record) {
      throw new ProfileRegistryError(`Account profile '${id}' not found.`, 404);
    }
    const name = sanitizeProfileName(rawName);
    if (this.profiles.some((p) => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) {
      throw new ProfileRegistryError(`An account profile named "${name}" already exists.`, 409);
    }
    record.name = name;
    await this.persist();
    return this.toSummary(record);
  }

  async setActive(id: string): Promise<AccountProfileSummary> {
    const record = this.profiles.find((p) => p.id === id);
    if (!record) {
      throw new ProfileRegistryError(`Account profile '${id}' not found.`, 404);
    }
    this.activeProfileId = record.id;
    await this.persist();
    return this.toSummary(record);
  }

  async recordSignIn(id: string): Promise<void> {
    const record = this.profiles.find((p) => p.id === id);
    if (!record) return;
    record.lastSignedInAt = Date.now();
    await this.persist();
  }

  async clearSignIn(id: string): Promise<void> {
    const record = this.profiles.find((p) => p.id === id);
    if (!record) return;
    delete record.lastSignedInAt;
    delete record.accountTier;
    await this.persist();
  }

  async recordAccountTier(id: string, tier?: string): Promise<boolean> {
    const record = this.profiles.find((p) => p.id === id);
    if (!record) return false;
    const clean = tier?.trim() || undefined;
    if (record.accountTier === clean) return false;
    if (clean) record.accountTier = clean;
    else delete record.accountTier;
    await this.persist();
    return true;
  }

  async remove(id: string): Promise<{ removed: boolean; activeChanged: boolean }> {
    if (id === PRIMARY_PROFILE_ID) {
      throw new ProfileRegistryError('The primary account profile cannot be deleted.', 400);
    }
    const idx = this.profiles.findIndex((p) => p.id === id);
    if (idx === -1) {
      throw new ProfileRegistryError(`Account profile '${id}' not found.`, 404);
    }

    const dir = this.resolveDirForId(id);
    const activeChanged = this.activeProfileId === id;
    this.profiles.splice(idx, 1);
    if (activeChanged) {
      this.activeProfileId = PRIMARY_PROFILE_ID;
    }
    await this.persist();

    try {
      await fs.rm(dir, { recursive: true, force: true });
    } catch {
      // Non-fatal cleanup error; registry entry is already gone.
    }

    return { removed: true, activeChanged };
  }
}
