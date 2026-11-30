import { createHmac, timingSafeEqual } from 'node:crypto';
import { equal, hash, isToken, requireValue, SyncError, token } from './state.mjs';
import { PREFERENCE_GROUPS, PREFERENCES_LIMIT } from '../../src/shared/sync-preferences.js';
import { publicUserCode, publicUserName } from '../../src/shared/public-sync-account.js';
import { openSyncChanges } from './sync-changes.mjs';

export const VAULT_BYTES = 64 * 1024 * 1024;
export const STALE_VAULT_MS = 7 * 24 * 60 * 60 * 1000;
const LOCK_TIME = 30 * 60000;
const JOIN_LIMIT = 20;
const recordLimit = 40001 + PREFERENCE_GROUPS.length;

function validateRecords(records, max = recordLimit) {
  requireValue(Array.isArray(records) && records.length <= max, 'vault_limit', 413);
  const keys = new Set();
  for (const item of records) {
    requireValue(Array.isArray(item) && item.length === 3, 'invalid_ciphertext');
    const [kind, id, ciphertext] = item;
    requireValue(typeof id === 'string' && (kind === 'ledger' && id === 'details'
      || kind === 'event' && /^[a-z0-9-]{8,80}$/i.test(id)
      || kind === 'match' && /^[1-9][0-9]{0,19}$/.test(id)
      || kind === 'preferences' && PREFERENCE_GROUPS.includes(id)), 'invalid_record_id');
    const limit = kind === 'preferences' ? Math.ceil((PREFERENCES_LIMIT + 28) * 4 / 3) : 12 * 1024 * 1024;
    requireValue(typeof ciphertext === 'string' && ciphertext.length >= 38 && ciphertext.length <= limit
      && /^[A-Za-z0-9_-]+$/.test(ciphertext), 'invalid_ciphertext');
    const key = kind + ':' + id;
    requireValue(!keys.has(key), 'duplicate_record_id');
    keys.add(key);
  }
  return keys;
}

export function openPublicVaults(store, now, changes = openSyncChanges(store)) {
  const { db, transaction } = store;
  db.exec(`
    CREATE TABLE IF NOT EXISTS vaults (
      id TEXT PRIMARY KEY, credential TEXT NOT NULL, verifier TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
      bytes INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS vault_records (
      vault TEXT NOT NULL REFERENCES vaults(id), kind TEXT NOT NULL, record_id TEXT NOT NULL, ciphertext TEXT NOT NULL,
      PRIMARY KEY (vault, kind, record_id)
    );
    CREATE TABLE IF NOT EXISTS vault_migrations (
      source TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, vault TEXT NOT NULL UNIQUE REFERENCES vaults(id)
    );
    CREATE TABLE IF NOT EXISTS view_attempts (ip TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS join_attempts (ip TEXT PRIMARY KEY, failures TEXT NOT NULL, until INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS join_attempts_expiry ON join_attempts (until);
    CREATE TABLE IF NOT EXISTS vault_credentials (
      vault TEXT NOT NULL REFERENCES vaults(id), credential TEXT NOT NULL, PRIMARY KEY (vault, credential)
    );
    CREATE TABLE IF NOT EXISTS public_invitations (digest TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS public_invite_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT, digest TEXT NOT NULL UNIQUE, issued_at INTEGER, nonce TEXT,
      used_at INTEGER, user_code TEXT, user_name TEXT
    );
  `);
  transaction(() => {
    const columns = new Set(db.prepare('PRAGMA table_info(vaults)').all().map(column => column.name));
    if (!columns.has('user_code')) db.exec('ALTER TABLE vaults ADD COLUMN user_code TEXT');
    if (!columns.has('user_name')) db.exec('ALTER TABLE vaults ADD COLUMN user_name TEXT');
    if (!columns.has('seed')) db.exec('ALTER TABLE vaults ADD COLUMN seed TEXT');
    if (!columns.has('last_sync_at')) db.exec('ALTER TABLE vaults ADD COLUMN last_sync_at INTEGER');
    db.prepare('UPDATE vaults SET last_sync_at = ? WHERE revoked = 0 AND last_sync_at IS NULL').run(now());
    db.exec('CREATE INDEX IF NOT EXISTS vaults_active_user ON vaults (user_code) WHERE revoked = 0 AND user_code IS NOT NULL');
    db.exec('INSERT INTO public_invite_history (digest) SELECT digest FROM public_invitations WHERE digest NOT IN (SELECT digest FROM public_invite_history) ORDER BY rowid');
  });
  const lookup = db.prepare('SELECT * FROM vaults WHERE id = ? AND revoked = 0');
  const byUserCode = db.prepare(`SELECT id, seed, last_sync_at FROM vaults
    WHERE user_code = ? AND revoked = 0 ORDER BY bytes DESC, rowid ASC`);
  const countAccounts = db.prepare('SELECT count(DISTINCT COALESCE(user_code, id)) AS count FROM vaults WHERE revoked = 0');
  const activeCount = () => countAccounts.get().count;
  const accountLimit = () => store.get('publicAccountLimit') ?? 10;
  const invitationsEnabled = () => store.get('publicInvitations') === true;
  const insertInvite = db.prepare('INSERT INTO public_invitations (digest) VALUES (?)');
  const removeInvite = db.prepare('DELETE FROM public_invitations WHERE digest = ?');
  const insertInviteHistory = db.prepare('INSERT INTO public_invite_history (digest, issued_at, nonce) VALUES (?, ?, ?)');
  const useInviteHistory = db.prepare(`INSERT INTO public_invite_history (digest, used_at, user_code, user_name)
    VALUES (?, ?, ?, ?) ON CONFLICT(digest) DO UPDATE SET
    used_at = excluded.used_at, user_code = excluded.user_code, user_name = excluded.user_name, nonce = NULL`);
  const inviteInfo = db.prepare(`SELECT h.digest, h.nonce, p.digest IS NOT NULL AS unused
    FROM public_invite_history h LEFT JOIN public_invitations p ON p.digest = h.digest WHERE h.id = ?`);
  const invitePage = db.prepare(`SELECT h.id, h.issued_at AS issuedAt, h.used_at AS usedAt, h.user_code AS userCode, h.user_name AS name,
      p.digest IS NOT NULL AS unused, p.digest IS NOT NULL AND h.nonce IS NOT NULL AS canShow
    FROM public_invite_history h LEFT JOIN public_invitations p ON p.digest = h.digest
    WHERE h.id < ? AND (? IS NULL OR h.digest = ?) AND (? = 'all' OR (p.digest IS NOT NULL) = (? = 'unused'))
    ORDER BY h.id DESC LIMIT 21`);
  const invitationToken = nonce => createHmac('sha256', store.identity.pepper)
    .update('sgs-public-invite:').update(nonce).digest('base64url');
  function pendingInvite(id) {
    requireValue(Number.isSafeInteger(id) && id > 0, 'invalid_public_invite');
    const row = inviteInfo.get(id);
    requireValue(row, 'not_found', 404);
    requireValue(row.unused, 'public_invite_already_used', 409);
    return row;
  }
  const joinedCredential = db.prepare('SELECT 1 FROM vault_credentials WHERE vault = ? AND credential = ?');
  const addCredential = db.prepare('INSERT OR IGNORE INTO vault_credentials VALUES (?, ?)');
  const authenticate = ({ vault, credential }) => {
    const row = isToken(vault) && isToken(credential) && lookup.get(vault);
    requireValue(row, 'binding_required', 401);
    const digest = hash(credential);
    requireValue(equal(row.credential, digest) || joinedCredential.get(vault, digest), 'binding_required', 401);
    return row;
  };
  function conflictDetails(rows, time) {
    const { id: vault, seed, last_sync_at: lastSyncAt } = rows[0];
    const stale = rows.every(row => row.last_sync_at !== null && time - row.last_sync_at >= STALE_VAULT_MS);
    return { vault, seed, stale, lastSyncAt };
  }
  function accountProfile(profile) {
    if (profile === undefined) return null;
    const userCode = publicUserCode(profile?.userCode);
    requireValue(userCode && typeof profile.name === 'string' && profile.name.length <= 100, 'invalid_public_profile');
    return { userCode, name: publicUserName(profile.name) };
  }
  const writeProfile = db.prepare("UPDATE vaults SET user_code = ?, user_name = COALESCE(NULLIF(?, ''), user_name) WHERE id = ?");
  function noteProfile(current, profile) {
    if (!profile) return;
    requireValue(!current.user_code || current.user_code === profile.userCode, 'account_mismatch', 403);
    if (!current.user_code) {
      const rows = byUserCode.all(profile.userCode);
      if (rows.length) throw new SyncError(409, 'public_passcode_required', conflictDetails(rows, now()));
    }
    writeProfile.run(profile.userCode, profile.name, current.id);
  }
  const noteSync = db.prepare('UPDATE vaults SET last_sync_at = ?, seed = COALESCE(seed, ?) WHERE id = ?');
  function noteActivity(body) {
    requireValue(body.seed === undefined || isToken(body.seed), 'invalid_binding');
    noteSync.run(now(), body.seed ?? null, body.vault);
  }
  const read = db.prepare('SELECT kind, record_id AS id, ciphertext FROM vault_records WHERE vault = ? ORDER BY rowid');
  const readRecord = db.prepare('SELECT ciphertext FROM vault_records WHERE vault = ? AND kind = ? AND record_id = ?');
  const viewRead = db.prepare("SELECT kind, record_id AS id, ciphertext FROM vault_records WHERE vault = ? AND kind IN ('event', 'match') ORDER BY rowid");
  const upsert = db.prepare(`INSERT INTO vault_records VALUES (?, ?, ?, ?)
    ON CONFLICT (vault, kind, record_id) DO UPDATE SET ciphertext = excluded.ciphertext`);
  const readRecords = (statement, vault) => statement.all(vault).map(row => [row.kind, row.id, row.ciphertext]);
  const saveRecords = (vault, records) => {
    for (const item of records) upsert.run(vault, ...item);
    const { count, bytes } = db.prepare('SELECT count(*) AS count, COALESCE(sum(length(ciphertext) + length(record_id) + 24), 0) AS bytes FROM vault_records WHERE vault = ?').get(vault);
    requireValue(count <= recordLimit && bytes < VAULT_BYTES, 'vault_limit', 413);
    db.prepare('UPDATE vaults SET revision = revision + 1, bytes = ? WHERE id = ?').run(bytes, vault);
    changes.record('public:' + vault, records.map(([kind, id]) => [kind, id, true]));
  };
  function clearVault(id) {
    db.prepare('DELETE FROM vault_records WHERE vault = ?').run(id);
    db.prepare('DELETE FROM vault_credentials WHERE vault = ?').run(id);
    db.prepare('DELETE FROM vault_migrations WHERE vault = ?').run(id);
    changes.reset('public:' + id);
  }
  function register(body, enforceLimit, invitation) {
    const { vault, credential, verifier, seed, replaceStale } = body;
    requireValue([vault, credential, verifier].every(isToken), 'invalid_binding');
    requireValue(seed === undefined || isToken(seed), 'invalid_binding');
    requireValue(replaceStale === undefined || enforceLimit && typeof replaceStale === 'boolean', 'invalid_binding');
    const profile = accountProfile(body.profile);
    const current = lookup.get(vault);
    if (current) {
      authenticate(body);
      requireValue(equal(current.verifier, hash(verifier)), 'invalid_binding');
      noteProfile(current, profile);
      noteActivity(body);
      return;
    }
    requireValue(!db.prepare('SELECT id FROM vaults WHERE id = ?').get(vault), 'binding_required', 401);
    requireValue(profile, 'invalid_public_profile');
    const rows = byUserCode.all(profile.userCode), time = now();
    const details = rows.length ? conflictDetails(rows, time) : undefined;
    if (replaceStale) {
      if (!details?.stale) throw new SyncError(409, 'public_vault_not_stale', details);
      const revoke = db.prepare(`UPDATE vaults SET revoked = 1, bytes = 0, user_code = NULL, user_name = NULL,
        seed = NULL, credential = '', verifier = '' WHERE id = ?`);
      for (const row of rows) {
        clearVault(row.id);
        revoke.run(row.id);
      }
    } else if (details) {
      throw new SyncError(409, 'public_passcode_required', details);
    } else if (enforceLimit) {
      requireValue(activeCount() < accountLimit(), 'account_limit', 409);
      if (invitation !== undefined) {
        requireValue(invitationsEnabled(), 'public_invite_disabled', 409);
        requireValue(isToken(invitation), 'public_invite_unavailable', 409);
        const digest = hash(invitation);
        requireValue(removeInvite.run(digest).changes, 'public_invite_unavailable', 409);
        useInviteHistory.run(digest, time, profile.userCode, profile.name || null);
      } else {
        requireValue(!invitationsEnabled(), 'public_invite_required', 403);
      }
    }
    db.prepare('INSERT INTO vaults (id, credential, verifier, user_code, user_name, seed, last_sync_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(vault, hash(credential), hash(verifier), profile.userCode, profile.name || null, seed ?? null, time);
  }

  const readJoinAttempt = db.prepare('SELECT failures, until FROM join_attempts WHERE ip = ?');
  const pruneJoinAttempts = db.prepare('DELETE FROM join_attempts WHERE until <= ?');
  const recordJoinAttempt = db.prepare('INSERT OR REPLACE INTO join_attempts VALUES (?, ?, ?)');
  return {
    register(body, invitation) { transaction(() => register(body, true, invitation)); },
    join(body, remote) {
      const { vault, verifier, credential } = body;
      const ip = hash(remote), time = now();
      const rejected = transaction(() => {
        const attempt = readJoinAttempt.get(ip);
        const failures = attempt?.until > time ? JSON.parse(attempt.failures) : [];
        requireValue(failures.length < JOIN_LIMIT, 'join_locked', 429);
        requireValue(isToken(credential), 'invalid_binding');
        const userCode = publicUserCode(body.profile?.userCode);
        const row = isToken(vault) ? lookup.get(vault) : undefined;
        const expected = row?.verifier ?? hash('unregistered-vault');
        const digest = hash(isToken(verifier) ? verifier : 'invalid-verifier');
        if (timingSafeEqual(Buffer.from(expected), Buffer.from(digest)) && row && userCode && row.user_code === userCode
            && typeof body.profile.name === 'string' && body.profile.name.length <= 100 && byUserCode.get(userCode)?.id === vault) {
          addCredential.run(vault, hash(credential));
          noteSync.run(time, null, vault);
          return 0;
        }
        pruneJoinAttempts.run(time);
        const recent = [...failures.filter(at => time - at < LOCK_TIME), time];
        recordJoinAttempt.run(ip, JSON.stringify(recent), time + LOCK_TIME);
        return recent.length >= JOIN_LIMIT ? 429 : 403;
      });
      if (rejected) throw new SyncError(rejected, rejected === 429 ? 'join_locked' : 'invalid_passcode');
    },
    accountStatus: () => ({ active: activeCount(), limit: accountLimit() }),
    invitationsEnabled,
    setInvitationsEnabled(enabled) {
      requireValue(typeof enabled === 'boolean');
      store.set('publicInvitations', enabled);
    },
    issueInvitation() {
      return transaction(() => {
        requireValue(invitationsEnabled(), 'public_invite_disabled', 409);
        const nonce = token(), invitation = invitationToken(nonce), digest = hash(invitation);
        insertInvite.run(digest);
        const { lastInsertRowid: id } = insertInviteHistory.run(digest, now(), nonce);
        return { id, invitation };
      });
    },
    listInvitations({ before = null, filter = 'all', digest = null } = {}) {
      requireValue((before === null || Number.isSafeInteger(before) && before > 0)
        && ['all', 'unused', 'used'].includes(filter), 'invalid_public_invite');
      const rows = invitePage.all(before ?? Number.MAX_SAFE_INTEGER, digest, digest, filter, filter);
      const items = rows.slice(0, 20);
      return { items, next: rows.length > items.length ? items.at(-1).id : null };
    },
    showInvitation(id) {
      const { nonce } = pendingInvite(id);
      requireValue(nonce, 'public_invite_legacy', 409);
      return invitationToken(nonce);
    },
    deleteInvitation(id) {
      transaction(() => {
        removeInvite.run(pendingInvite(id).digest);
        db.prepare('DELETE FROM public_invite_history WHERE id = ?').run(id);
      });
    },
    setAccountLimit(limit) {
      requireValue(Number.isSafeInteger(limit) && limit >= 0, 'invalid_public_account_limit');
      store.set('publicAccountLimit', limit);
    },
    exchange(body) {
      const { vault, revision, records, keys } = body;
      requireValue(Number.isSafeInteger(revision) && revision >= -1, 'invalid_revision');
      validateRecords(records);
      if (keys !== undefined) {
        requireValue(Array.isArray(keys) && keys.every(key => Array.isArray(key) && key.length === 2), 'invalid_record_id');
        validateRecords(keys.map(([kind, id]) => [kind, id, 'A'.repeat(38)]));
      }
      requireValue(body.profile === undefined || revision === -1 && keys?.length === 0 && records.length === 0, 'invalid_public_profile');
      return transaction(() => {
        const current = authenticate(body);
        const profile = accountProfile(body.profile);
        noteProfile(current, profile);
        noteActivity(body);
        const registration = profile ? { profileRegistered: true } : {};
        if (current.revision !== revision) {
          const selected = keys === undefined ? readRecords(read, vault) : keys.flatMap(([kind, id]) => {
            const row = readRecord.get(vault, kind, id);
            return row ? [[kind, id, row.ciphertext]] : [];
          });
          return { revision: current.revision, records: selected, ...registration };
        }
        if (records.length) saveRecords(vault, records);
        return { revision: current.revision + Number(records.length > 0), records: null, ...registration };
      });
    },
    snapshot: vault => ({ snapshot: readRecords(read, vault), cursor: changes.cursor('public:' + vault) }),
    noteBackup(body) {
      transaction(() => {
        authenticate(body);
        noteActivity(body);
      });
    },
    changes(body) {
      return transaction(() => {
        authenticate(body);
        noteActivity(body);
        return changes.read('public:' + body.vault, body.after, (kind, id) => readRecord.get(body.vault, kind, id).ciphertext);
      });
    },
    stage(source, fingerprint, expectedKeys, body) {
      const keys = validateRecords(body.records);
      requireValue(keys.size === expectedKeys.length && expectedKeys.every(key => keys.has(key)), 'migration_records_changed', 409);
      transaction(() => {
        const prior = db.prepare('SELECT vault FROM vault_migrations WHERE source = ?').get(source);
        requireValue(!prior || prior.vault === body.vault, 'migration_already_staged', 409);
        register(body, false);
        db.prepare('DELETE FROM vault_records WHERE vault = ?').run(body.vault);
        changes.reset('public:' + body.vault);
        saveRecords(body.vault, body.records);
        db.prepare('INSERT OR REPLACE INTO vault_migrations VALUES (?, ?, ?)').run(source, fingerprint, body.vault);
      });
    },
    staged(source, fingerprint) {
      return Boolean(db.prepare('SELECT source FROM vault_migrations WHERE source = ? AND fingerprint = ?').get(source, fingerprint));
    },
    hasStage: source => Boolean(db.prepare('SELECT source FROM vault_migrations WHERE source = ?').get(source)),
    clearMigrationIndex() { db.exec('DELETE FROM vault_migrations'); },
    resetStage(source) {
      transaction(() => {
        const row = db.prepare('SELECT vault FROM vault_migrations WHERE source = ?').get(source);
        requireValue(row, 'not_found', 404);
        clearVault(row.vault);
        db.prepare('DELETE FROM vaults WHERE id = ?').run(row.vault);
      });
    },
    preview({ vault, verifier }, remote) {
      requireValue(isToken(vault) && isToken(verifier), 'invalid_view');
      const ip = hash(remote), time = now();
      const attempt = db.prepare('SELECT count, until FROM view_attempts WHERE ip = ?').get(ip);
      requireValue(!attempt || attempt.until <= time || attempt.count < 50, 'view_locked', 429);
      const row = lookup.get(vault);
      const digest = hash(verifier);
      const expected = row?.verifier ?? hash('unregistered-vault');
      if (timingSafeEqual(Buffer.from(expected), Buffer.from(digest)) && row) {
        return { records: readRecords(viewRead, vault) };
      }
      db.prepare('DELETE FROM view_attempts WHERE until <= ?').run(time);
      const count = attempt?.until > time ? attempt.count + 1 : 1;
      db.prepare('INSERT OR REPLACE INTO view_attempts VALUES (?, ?, ?)').run(ip, count,
        count === 50 ? time + LOCK_TIME : attempt?.until > time ? attempt.until : time + LOCK_TIME);
      throw new SyncError(count === 50 ? 429 : 403, count === 50 ? 'view_locked' : 'invalid_view');
    },
    authenticate,
    list: () => [
      ...db.prepare('SELECT id, bytes, revoked, user_code AS userCode, user_name AS name, last_sync_at AS lastSyncAt FROM vaults WHERE revoked = 0 ORDER BY rowid DESC').all(),
      ...db.prepare('SELECT id, bytes, revoked FROM vaults WHERE revoked = 1 ORDER BY rowid DESC LIMIT 100').all(),
    ],
    revoke(id) {
      requireValue(db.prepare('UPDATE vaults SET revoked = 1, user_code = NULL, user_name = NULL WHERE id = ?').run(id).changes, 'not_found', 404);
    },
  };
}
