import http from 'node:http';
import https from 'node:https';
import { createSecureContext } from 'node:tls';
import { createHmac, randomBytes, randomInt, sign, webcrypto, X509Certificate } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { base64url, readPairingRequest, sealPairing, syncProofBytes } from '../../src/core/sync-pairing-code.js';
import { sealPrivateCredential } from '../../src/core/private-sync-code.js';
import { describeSyncDevice } from './device-info.mjs';
import { vaultRecords } from '../../src/core/sync-vault-records.js';
import { syncAccountSeed } from '../../src/core/dev-appearance-sync.js';
import { publicUserCode } from '../../src/shared/public-sync-account.js';
import { publicSharePath, publicViewPath } from '../../src/shared/public-sync-view.js';
import { PUBLIC_INVITE_PATH, publicBindingTarget, publicInviteCode } from '../../src/shared/public-sync-invite.js';
import { EXISTING_SYNC_FILE, openAppearanceSyncData, readJson, send, syncOrigins } from '../appearance-sync.mjs';
import { equal, hash, isToken, openState, requireValue, SyncError, token } from './state.mjs';
import { openPublicVaults, VAULT_BYTES } from './public-vault.mjs';
import { openPrivatePreferences } from './preferences.mjs';
import { PREFERENCES_LIMIT, PREFERENCES_SYNC_PATH } from '../../src/shared/sync-preferences.js';
import { BACKUP_READ_PATH, PUBLIC_CHANGES_PATH, SYNC_CHANGES_PATH } from '../../src/shared/sync-paths.js';
import { openBackupReads } from './backup-reads.mjs';
import { openSyncChanges } from './sync-changes.mjs';
import { openPrivateHistory } from './private-history.mjs';
import { SYNC_SOURCE_HEADER } from '../../src/shared/private-sync-http.js';
import { STARGAZING_SYNC_PATH } from '../../src/shared/stargazing-source.js';
import { openUpdateMirror } from './update-mirror.mjs';
import { openServerUpdate } from './server-update.mjs';
import { openStargazing } from './stargazing.mjs';
import { openAdminPassword, resetAdminPassword, validAdminPassword } from './admin-password.mjs';
import { createSetupCode, readInitialSetup } from './initial-setup.mjs';
import { adminPathMatches, httpAdminOrigin, httpAdminRequestOrigin, localAdminPath, validateAdminEntry } from './admin-entry.mjs';

const host = '127.0.0.1';
const grace = 60 * 60000;
const settings = { requestTimeout: 10000, headersTimeout: 5000, keepAliveTimeout: 2000 };
const assets = { '/admin/': ['index.html', 'text/html'], '/admin/app.js': ['app.js', 'text/javascript'], '/admin/style.css': ['style.css', 'text/css'] };
const shareAssets = new Map([
  [publicSharePath, ['../ledger-preview/share.html', 'text/html']],
  [publicSharePath + 'preview.css', ['../ledger-preview/preview.css', 'text/css']],
  [publicSharePath + 'share.js', ['../ledger-preview/share.js', 'text/javascript']],
  ...['public-sync-view.js', 'base64url.js', 'match-sync-records.js'].map(file =>
    [publicSharePath + file, ['../../src/shared/' + file, 'text/javascript']]),
]);
const pairingPaths = new Set(['/v1/proof', '/v1/bind', '/v1/recover', '/v1/confirm', '/v1/unbind',
  '/v1/private/request', '/v1/private/join', '/v1/private/release', '/v1/private/view', '/v1/private/bind-credential', PREFERENCES_SYNC_PATH, BACKUP_READ_PATH, SYNC_CHANGES_PATH]);
const vaultPaths = new Set(['/v2/vault/register', '/v2/vault/join', '/v2/vault/exchange', '/v2/vault/backup', publicViewPath, '/v2/migrate/read', '/v2/migrate/stage',
  PUBLIC_CHANGES_PATH, PUBLIC_INVITE_PATH]);
const nonceFormat = /^[A-Za-z0-9_-]{22}$/;
const maxAdminBody = 128 * 1024;
const setupNetworkPaths = ['/admin/status', '/admin/network', '/admin/cancel', '/admin/public/enable'];
const httpUrl = port => new URL(`http://${host}:${port}`).origin;
const endpointUrl = ({ tls, domain, port }) => new URL(`${tls ? 'https' : 'http'}://${domain || host}:${port}`).origin;
const asInvite = config => ({ ...config, ipv4: host, local: true });
const isLocalDomain = domain => !domain || /^(?:[a-z0-9-]+\.)*localhost$/.test(domain) || isIPv4(domain) && domain.startsWith('127.');
const isLan = value => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(value) && isIPv4(value);
const isPublicIp = value => isIPv4(value) && !isLan(value) &&
  !/^(?:0\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.|169\.254\.|192\.0\.[02]\.|198\.(?:18\.|19\.|51\.100\.)|203\.0\.113\.|22[4-9]\.|2[34]\d\.|25[0-5]\.)/.test(value);
const localAddresses = check => Object.entries(networkInterfaces()).flatMap(([name, entries]) => entries
  .filter(item => !item.internal && check(item.address)).map(({ address }) => ({ name, address })));
const adminAuthorization = ['status', 'enroll', 'pair', 'credential', 'remove', 'restore', 'promote', 'mirror', 'refresh', 'https', 'stop'];
const adminProof = (secret, value) => createHmac('sha256', secret).update(value).digest('hex');

const listen = (server, port, address = host) => new Promise((ready, reject) => {
  server.once('error', reject);
  server.listen(port, address, () => { server.off('error', reject); ready(); });
});
const closeServer = server => new Promise(done => {
  if (!server?.listening) return done();
  server.close(done);
  server.closeIdleConnections();
});
function safeHandler(handler) {
  return (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    Promise.resolve().then(() => handler(request, response)).catch(error => {
      if (response.destroyed) return;
      if (response.headersSent) return response.destroy();
      const status = error instanceof SyncError ? error.status : error instanceof RangeError ? 413 : error instanceof SyntaxError ? 400 : 500;
      send(response, status, { error: error instanceof SyncError ? error.message : status === 500 ? 'storage_error' : 'invalid_request',
        ...(error instanceof SyncError && error.details !== undefined && { details: error.details }) });
    });
  };
}
async function readPost(request, limit) {
  requireValue(request.method === 'POST', 'method_not_allowed', 405);
  requireValue(/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? ''), 'invalid_type', 415);
  const body = await readJson(request, limit);
  requireValue(body && typeof body === 'object' && !Array.isArray(body));
  return body;
}
function validateConfig(input, previous, external, privateMode) {
  const { port, tls, redirectPort = 0 } = input;
  const domain = typeof input.domain === 'string' ? input.domain.trim().toLowerCase() : '';
  requireValue(Number.isInteger(port) && port > 0 && port <= 65535
    && Number.isInteger(redirectPort) && redirectPort >= 0 && redirectPort <= 65535
    && (!redirectPort || tls && redirectPort !== port) && typeof tls === 'boolean', 'invalid_port');
  const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  requireValue(!domain || domain.length <= 253 && (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*localhost$/.test(domain)
    || external && (isIPv4(domain) ? privateMode : dnsName.test(domain))), 'invalid_loopback_domain');
  if (!tls) return { port, tls, domain, redirectPort };
  const cert = input.cert || previous.cert;
  const key = input.key || previous.key;
  requireValue(typeof cert === 'string' && typeof key === 'string' && cert.length <= 65536 && key.length <= 16384, 'invalid_certificate');
  try {
    const blocks = cert.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
    if (!blocks.length || cert.replace(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g, '').trim()) throw new Error();
    const chain = blocks.map(block => new X509Certificate(block));
    for (const [index, item] of chain.entries()) {
      if (Date.now() < Date.parse(item.validFrom) || Date.now() >= Date.parse(item.validTo)) throw new Error();
      if (index && (!chain[index - 1].checkIssued(item) || !chain[index - 1].verify(item.publicKey))) throw new Error();
    }
    if (domain && !isIPv4(domain) ? !chain[0].checkHost(domain, { subject: 'never' }) : !chain[0].checkIP(domain || host)) throw new Error();
    createSecureContext({ key, cert, minVersion: 'TLSv1.2' });
    return { port, tls, domain, redirectPort, cert, key, certificateExpires: chain[0].validTo };
  } catch { throw new SyncError(400, 'invalid_certificate'); }
}

function statusOf(config) {
  const { port, tls, domain, redirectPort, certificateExpires } = config;
  return { port, tls, domain, redirectPort, certificateExpires };
}

export async function startManagedSync({ dataDir, dataFile, catalogue, legacy = false, port = 17429, adminPort = 17430, now = Date.now,
  interval = true, allowedOrigins = syncOrigins, publicNetwork = false, privateNetwork = false, relocate = false, legacyInvitations = false,
  httpsAdmin = false, updateFetch, updateToken, serverUpdateDir, stargazingFetch,
  setupHost, setupPort = 17431, httpAdminEnabled = Boolean(setupHost), embedded } = {}) {
  requireValue(!httpsAdmin || publicNetwork, 'https_admin_requires_public_network');
  requireValue(!embedded || isToken(embedded.secret) && !publicNetwork && !httpAdminEnabled && !legacy &&
    !relocate && !legacyInvitations, 'invalid_embedded_configuration');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const adminFile = join(dataDir, 'admin-token');
  const adminPassword = embedded ? null : await openAdminPassword(adminFile);
  let initialSetup = httpAdminEnabled ? await readInitialSetup(dataDir, now) : null;
  const store = openState(join(dataDir, 'sync.sqlite3'), port, now);
  if (embedded && store.get('mode') === 'public') {
    store.close();
    throw new Error('embedded_private_only');
  }
  let adminEntry = validateAdminEntry((!embedded && store.get('adminEntry')) ||
    { enabled: httpAdminEnabled, host: setupHost, port: setupPort, path: localAdminPath });
  let httpAdmin, httpAdminError;
  const changes = openSyncChanges(store);
  const vaults = openPublicVaults(store, now, changes);
  const backupReads = openBackupReads(store, now);
  const preferences = openPrivatePreferences(store, changes);
  let data;
  try { data = await openAppearanceSyncData({ file: dataFile ?? join(dataDir, 'store.json'), catalogue,
    history: openPrivateHistory(store, changes) }); }
  catch (error) { store.close(); throw error; }
  const mirrorEnabled = () => embedded ? store.get('updateMirror') === true : store.get('updateMirror') !== false;
  const updates = await openUpdateMirror({ dataDir, enabled: mirrorEnabled, auto: interval,
    pollInterval: embedded ? 15 * 60000 : undefined, fetchImpl: updateFetch, token: updateToken, now });
  const serverUpdate = openServerUpdate(serverUpdateDir);
  const stargazingEnabled = () => store.get('stargazing') !== false;
  const stargazing = openStargazing({ enabled: stargazingEnabled, fetchImpl: stargazingFetch, now });
  let network = store.get('network'), active, candidate, admin, counter, closed = false, migrationError = '', retryAt = 0;
  let embeddedHttps, embeddedHttpsError;
  const adminRequests = embedded && new Map();
  if (embedded) network = { active: { port, tls: false, domain: '', redirectPort: 0 }, candidate: null, revision: 1 };
  let legacyPort = legacy ? store.get('legacyPort') : null;
  let pending = Promise.resolve();
  const sessions = new Map(), attempts = new Map(), httpsAdminAttempts = new Map(), privateRequests = new Map();
  const publicMode = () => store.get('mode') === 'public';
  const externalSync = () => publicMode() ? publicNetwork : privateNetwork;
  const externalEndpoint = config => externalSync() && !isLocalDomain(config.domain) && (config.tls || !publicMode());
  const publicConfig = () => [candidate, active].find(listener => listener?.enabled && listener.server.listening && listener.config.tls)?.config;
  const httpsReady = config => Boolean(config && Date.parse(config.certificateExpires) > now());
  const canPreview = () => publicMode() && store.get('publicPreview') !== false;
  const snapshot = key => {
    const { matches, ledger } = data.snapshot(key);
    const { updatedAt, balances, events, ...details } = ledger;
    // Keep the migration fingerprint stable when SQLite reconstructs the ledger from records.
    const dataSnapshot = { matches, ledger: { updatedAt, balances, events, ...details } };
    const saved = preferences.snapshot(key);
    if (Object.keys(saved).length) dataSnapshot.preferences = saved;
    return { snapshot: dataSnapshot, fingerprint: hash(JSON.stringify(dataSnapshot)) };
  };
  const activeHistory = () => [...new Map([...preferences.accounts(), ...data.listAccounts()].map(row => [row.key, row])).values()]
    .filter(({ key }) => !store.isArchivedStore(key));
  const migrationStatus = () => activeHistory().map(({ key, label }) => ({
    key, label, ready: vaults.staged(key, snapshot(key).fingerprint), hasStage: vaults.hasStage(key),
  }));
  function confirmCandidate(listener, remote) {
    if (externalEndpoint(listener.config) && remote === host) return;
    if (listener === candidate && !network.candidate.confirmedAt) {
      save({ ...network, candidate: { ...network.candidate, confirmedAt: now() } });
    }
  }
  async function finishConversion() {
    await data.clearPlaintext();
    preferences.clear();
    store.clearPrivateCredentials();
    vaults.clearMigrationIndex();
    store.set('plaintextCleanupPending', false);
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }
  async function purgeRemoved() {
    const expired = store.archivedStores().filter(row => row.recoverUntil <= now());
    if (!expired.length) return;
    await data.serialize(async () => {
      for (const row of expired) {
        await data.removeAccount(row.storeKey);
        preferences.remove(row.storeKey);
        if (vaults.hasStage(row.storeKey)) vaults.resetStage(row.storeKey);
        store.markPurged(row.id);
      }
    });
  }
  const existingKeyFor = key => typeof key === 'string' && data.hasAccount(key) && !store.isManagedStore(key) ? key : null;
  function prunePrivateRequests() {
    for (const [pin, item] of privateRequests) if (now() >= item.expires) privateRequests.delete(pin);
  }

  async function issuePrivate(pin) {
    prunePrivateRequests();
    const item = privateRequests.get(pin);
    requireValue(item, 'private_request_expired', 404);
    const inviteToken = token();
    const entry = store.issue({ ...item, inviteToken, privatePair: true, parallel: Boolean(embedded) });
    try {
      const endpoint = item.origin ? new URL(item.origin) : null;
      const config = endpoint ? { tls: endpoint.protocol === 'https:', domain: endpoint.hostname,
        port: Number(endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80)) } : (candidate ?? active).config;
      const code = await sealPairing(item.recipient, asInvite(config),
        Math.floor(entry.expires / 1000), store.identity.signer, inviteToken);
      privateRequests.delete(pin);
      return { code };
    } catch (error) { store.revoke('invitation', entry.id); throw error; }
  }
  const save = next => { store.set('network', next); network = next; };
  function serialize(work) {
    const result = pending.then(work);
    pending = result.catch(() => {});
    return result;
  }
  function attempt(key, limit, duration, attemptsBySource = attempts) {
    const time = now();
    if (attemptsBySource.size >= 1024) {
      for (const [key, attempt] of attemptsBySource) if (attempt.until <= time) attemptsBySource.delete(key);
      requireValue(attemptsBySource.size < 1024 || attemptsBySource.has(key), 'rate_limited', 429);
    }
    const previous = attemptsBySource.get(key);
    const entry = !previous || previous.until <= time ? { until: time + duration, count: 0 } : previous;
    entry.count++;
    attemptsBySource.set(key, entry);
    requireValue(entry.count <= limit, 'rate_limited', 429);
  }
  const checkHost = (request, expected, external = false) => requireValue((external || request.socket.remoteAddress === host)
    && expected.includes(request.headers.host), 'invalid_host', 403);
  function redirectToHttps(request, response, config) {
    requireValue(config && (request.method === 'GET' || request.method === 'HEAD'), 'https_required', 426);
    const path = request.url.startsWith('/') && !request.url.startsWith('//') ? request.url : '/';
    return response.writeHead(308, { Location: endpointUrl(config) + path }).end();
  }

  async function openData(config, enabled = true, previous = null, kind) {
    const listener = { config, enabled, challenges: new Map(), redirect: null };
    const handler = safeHandler(async (request, response) => {
      requireValue(listener.enabled, 'listener_unavailable', 503);
      const current = listener.config;
      const origins = [current.domain, host].filter(Boolean).map(domain => endpointUrl({ ...current, domain }));
      const local = request.socket.localAddress;
      const remote = request.socket.remoteAddress;
      const lan = kind === 'lan' && isLan(local) && isLan(remote);
      const external = kind === 'https' || lan || externalEndpoint(current);
      const authorities = lan ? [`http://${local}:${current.port}`] :
        current.domain && (current.tls || external) ? origins.slice(0, 1) : origins;
      checkHost(request, authorities.map(origin => new URL(origin).host), external);
      const tls = publicConfig();
      // A private client can still discover the signed HTTPS address before migrating its history.
      const discovery = !publicMode() && request.method === 'POST' && request.url === '/v1/proof';
      if (!current.tls && (publicMode() || tls && !discovery)) return redirectToHttps(request, response, tls);
      const browserOrigin = request.headers.origin;
      const bridgeOrigin = request.headers[SYNC_SOURCE_HEADER.toLowerCase()];
      const usingBridge = !current.tls && (external || kind === 'lan' && remote === host) &&
        request.method === 'POST' && allowedOrigins.has(bridgeOrigin) &&
        (!browserOrigin || /^(?:null|(?:chrome|moz|safari-web)-extension:\/\/[^/]+)$/.test(browserOrigin));
      const origin = usingBridge ? bridgeOrigin : browserOrigin;
      if (httpsAdmin && publicMode() && current.tls && adminPathMatches(request.url, adminEntry.path)) {
        return handleAdmin(request, response, origins[0], { prefix: adminEntry.path });
      }
      if (request.url.startsWith('/updates/')) return updates.serve(request, response);
      if (request.method === 'GET' && request.url === '/health') {
        return send(response, 200, { ok: true, service: 'appearances-sync', mode: publicMode() ? 'public' : 'private' });
      }
      if (current.tls && publicMode() && request.method === 'GET' && shareAssets.has(request.url)) {
        const [file, type] = shareAssets.get(request.url);
        const asset = await readFile(new URL(file, import.meta.url), 'utf8');
        const disabled = request.url === publicSharePath && !canPreview();
        response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
        response.writeHead(disabled ? 403 : 200, { 'Content-Type': type + '; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow' });
        return response.end(disabled ? asset.replace('<body>', '<body data-preview-disabled>') : asset);
      }
      if (embedded && vaultPaths.has(request.url)) return send(response, 404, { error: 'not_found' });
      if (!pairingPaths.has(request.url) && !vaultPaths.has(request.url) && request.url !== STARGAZING_SYNC_PATH) {
        requireValue(!publicMode(), 'public_mode_required', 404);
        const url = new URL(request.url, origins[0]);
        if (url.pathname === '/ledger/' || url.pathname === '/ledger/read') {
          const view = url.searchParams.get('view');
          if (view !== null) {
            const previewAccount = store.privatePreview(view);
            requireValue(previewAccount, 'not_found', 404);
            return data.handle(request, response, { preview: true, previewAccount, previewUrl: url.pathname,
              allowPreviewAccount: key => store.privatePreview(view) === key });
          }
        }
        if (['/ledger/preview.css', '/ledger/preview.js'].includes(request.url)) return data.handle(request, response, { preview: true });
        const compatibility = current.port === legacyPort && !request.headers.authorization;
        if (compatibility && request.method === 'GET' && request.url === '/ledger/' && admin?.listening) {
          return response.writeHead(302, { Location: httpUrl(admin.address().port) + '/admin/' }).end();
        }
        return data.handle(request, response, { allowedOrigins, origin, preview: false,
          device: store.authenticate(request.headers.authorization), legacy: compatibility && !usingBridge,
          deviceStillAuthorized: () => Boolean(store.authenticate(request.headers.authorization)),
          allowLegacyAccount: compatibility ? key => data.hasAccount(key) && !store.isManagedStore(key) : undefined,
          canWrite: key => publicMode() ? 'public_mode_required' : vaults.hasStage(key) ? 'migration_staged' : true });
      }
      const sameOriginView = request.url === publicViewPath && request.method === 'POST'
        && current.tls && authorities.includes(origin) && new URL(origin).host === request.headers.host;
      requireValue(allowedOrigins.has(origin) || sameOriginView, 'origin_not_allowed', 403);
      response.setHeader('Vary', 'Origin');
      response.setHeader('Access-Control-Allow-Origin', origin);
      if (request.method === 'OPTIONS') {
        response.setHeader('Access-Control-Allow-Methods', 'POST');
        response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        if (request.headers['access-control-request-private-network'] === 'true') response.setHeader('Access-Control-Allow-Private-Network', 'true');
        return response.writeHead(204).end();
      }
      if (request.url === STARGAZING_SYNC_PATH) {
        const body = await readPost(request, 4096);
        if (publicMode()) vaults.authenticate(body);
        else requireValue(store.authenticate(request.headers.authorization), 'binding_required', 401);
        return send(response, 200, await stargazing.read());
      }
      if (vaultPaths.has(request.url)) {
        requireValue(current.tls, 'https_required', 426);
        const migrating = request.url.startsWith('/v2/migrate/');
        const body = await readPost(request, request.url.endsWith('/stage') || request.url.endsWith('/exchange') ? VAULT_BYTES : 4096);
        if (migrating) {
          return data.serialize(() => {
            requireValue(!publicMode(), 'public_mode_required', 409);
            const device = store.authenticate(request.headers.authorization);
            requireValue(device, 'binding_required', 401);
            const row = snapshot(device.storeKey);
            if (request.url.endsWith('/read')) return send(response, 200, row);
            requireValue(row.fingerprint === body.fingerprint, 'migration_records_changed', 409);
            if (body.profile !== undefined) {
              const code = publicUserCode(body.profile?.userCode);
              requireValue(code && equal(device.gameKey, hash(syncAccountSeed(String(Number(code))))), 'account_mismatch', 403);
            }
            const keys = vaultRecords(row.snapshot).map(([kind, id]) => kind + ':' + id);
            vaults.stage(device.storeKey, row.fingerprint, keys, body);
            return send(response, 200, { ok: true });
          });
        }
        requireValue(publicMode(), 'not_public', 409);
        if (request.url === PUBLIC_CHANGES_PATH) {
          const reply = vaults.changes(body);
          await serialize(() => confirmCandidate(listener, request.socket.remoteAddress));
          return send(response, 200, reply);
        }
        if (request.url.endsWith('/backup')) {
          requireValue(isToken(body.device));
          vaults.noteBackup(body);
          const reply = backupReads.download('public:' + body.vault + ':' + body.device, () => vaults.snapshot(body.vault));
          await serialize(() => confirmCandidate(listener, request.socket.remoteAddress));
          return send(response, 200, reply);
        }
        if (request.url === '/v2/vault/register' || request.url === PUBLIC_INVITE_PATH) {
          attempt('vault-register:' + request.socket.remoteAddress, 15, 3600000);
          const invitation = request.url === PUBLIC_INVITE_PATH ? body.invitation : undefined;
          requireValue(request.url !== PUBLIC_INVITE_PATH || isToken(invitation), 'public_invite_unavailable', 409);
          vaults.register(body, invitation);
          return send(response, 200, { signer: store.identity.signer, revision: network.revision });
        }
        if (request.url === '/v2/vault/join') {
          vaults.join(body, request.socket.remoteAddress);
          return send(response, 200, { signer: store.identity.signer, revision: network.revision });
        }
        if (request.url.endsWith('/exchange')) {
          const reply = vaults.exchange(body);
          await serialize(() => confirmCandidate(listener, request.socket.remoteAddress));
          return send(response, 200, reply);
        }
        requireValue(canPreview(), 'public_preview_disabled', 403);
        return send(response, 200, vaults.preview(body, request.socket.remoteAddress));
      }
      if (request.url === BACKUP_READ_PATH || request.url === SYNC_CHANGES_PATH) {
        const body = await readPost(request, 4096);
        return data.serialize(() => {
          requireValue(!publicMode(), 'public_mode_required', 409);
          const device = store.authenticate(request.headers.authorization);
          requireValue(device, 'binding_required', 401);
          requireValue(body.account === device.gameKey, 'account_mismatch', 403);
          const stream = 'private:' + device.storeKey;
          if (request.url === SYNC_CHANGES_PATH || Object.hasOwn(body, 'after')) {
            return send(response, 200, store.transaction(() => changes.read(stream, body.after)));
          }
          const binding = stream + ':' + (device.installation || device.id);
          return send(response, 200, backupReads.page(binding, body, () => ({
            snapshot: { ...data.snapshot(device.storeKey), preferences: preferences.snapshot(device.storeKey) },
            cursor: changes.cursor(stream),
          })));
        });
      }
      if (request.url === PREFERENCES_SYNC_PATH) {
        const body = await readPost(request, PREFERENCES_LIMIT + 4096);
        return data.serialize(() => {
          requireValue(!publicMode(), 'public_mode_required', 409);
          const device = store.authenticate(request.headers.authorization);
          requireValue(device, 'binding_required', 401);
          requireValue(body.account === device.gameKey, 'account_mismatch', 403);
          requireValue(body.values === undefined || !vaults.hasStage(device.storeKey), 'migration_staged', 409);
          return send(response, 200, preferences.exchange(device.storeKey, body));
        });
      }
      const body = await readPost(request, 4096);
      const address = authorities.find(value => new URL(value).host === request.headers.host);
      if (publicMode()) requireValue(current.tls && request.url === '/v1/proof', 'public_mode_required', 409);
      if (request.url === '/v1/private/request') {
        attempt('request:' + request.socket.remoteAddress, 10, 60000);
        const recipient = await readPairingRequest(webcrypto, body.request).catch(() => null);
        requireValue(recipient, 'invalid_pairing_request');
        prunePrivateRequests();
        requireValue(privateRequests.size < 100, 'rate_limited', 429);
        let pin;
        do { pin = String(randomInt(10000)).padStart(4, '0'); } while (privateRequests.has(pin));
        privateRequests.set(pin, { recipient, request: body.request.trim(), requestId: base64url(recipient.id),
          expires: now() + 5 * 60000, ...(embedded && { origin: address }) });
        return send(response, 200, { pin });
      }
      if (request.url === '/v1/private/join') {
        attempt('join:' + request.socket.remoteAddress, 30, 60000);
        return send(response, 200, store.joinPrivate(body, existingKeyFor(body.gameKey)));
      }
      if (request.url === '/v1/private/bind-credential') {
        attempt('private-credential:' + request.socket.remoteAddress, 20, 60000);
        const recipient = await readPairingRequest(webcrypto, body.request).catch(() => null);
        requireValue(recipient && base64url(recipient.id) === body.requestId, 'invalid_pairing_request');
        return send(response, 200, store.bindPrivateGrant(body));
      }
      if (request.url === '/v1/private/release') {
        store.detachInstallation(body.installation);
        return send(response, 200, { ok: true });
      }
      if (request.url === '/v1/proof') {
        requireValue(typeof body.nonce === 'string' && nonceFormat.test(body.nonce), 'invalid_nonce');
        const time = now();
        if (listener.challenges.size >= 256) {
          for (const [key, expires] of listener.challenges) if (expires <= time) listener.challenges.delete(key);
          if (listener.challenges.size >= 256) listener.challenges.delete(listener.challenges.keys().next().value);
        }
        const challenge = randomBytes(16).toString('base64url');
        listener.challenges.set(challenge, time + 60000);
        const proof = { nonce: body.nonce, origin: address, revision: network.revision, challenge,
          next: listener === active && candidate?.enabled ? endpointUrl(candidate.config) : null,
          ...(body.stargazing === true && { stargazing: stargazingEnabled() }),
          ...(embedded && body.privateOnly === true && { privateOnly: true }) };
        const signature = sign('sha256', syncProofBytes(proof), { key: store.identity.privateKey, dsaEncoding: 'ieee-p1363' });
        return send(response, 200, { ...proof, signature: signature.toString('base64url') });
      }
      if (request.url === '/v1/bind') {
        attempt('bind:' + request.socket.remoteAddress, 120, 60000);
        return send(response, 200, store.bind(body, existingKeyFor(body.gameKey), { parallel: Boolean(embedded) }));
      }
      if (request.url === '/v1/recover') {
        attempt('recover:' + request.socket.remoteAddress, 20, 60000);
        const recipient = await readPairingRequest(webcrypto, body.request).catch(() => null);
        requireValue(recipient && base64url(recipient.id) === body.requestId, 'invalid_pairing_request');
        return send(response, 200, store.recover(body));
      }
      const device = store.authenticate(request.headers.authorization);
      requireValue(device, 'binding_required', 401);
      if (request.url === '/v1/private/view') {
        return send(response, 200, { view: store.privateViewToken(device.account) });
      }
      if (request.url === '/v1/unbind') {
        store.revoke('device', device.id);
        return send(response, 200, { ok: true });
      }
      requireValue(listener.challenges.get(body.challenge) > now(), 'invalid_challenge', 403);
      listener.challenges.delete(body.challenge);
      store.noteDevice(device, describeSyncDevice(request.headers['user-agent'], body.clientInfo));
      await serialize(() => confirmCandidate(listener, request.socket.remoteAddress));
      return send(response, 200, { ok: true });
    });
    listener.server = config.tls
      ? https.createServer({ ...settings, cert: config.cert, key: config.key, minVersion: 'TLSv1.2' }, handler)
      : http.createServer(settings, handler);
    await listen(listener.server, config.port, kind || externalEndpoint(config) ? '0.0.0.0' : host);
    listener.config = { ...config, port: listener.server.address().port };
    try {
      if (config.redirectPort) {
        listener.redirect = previous?.config.redirectPort === config.redirectPort
          ? previous.redirect : await openRedirect(listener, config.redirectPort);
      }
    } catch (error) { await closeServer(listener.server); throw error; }
    return listener;
  }
  function embeddedEndpoints() {
    return localAddresses(isLan).map(({ name, address }) => ({ name, url: `http://${address}:${active.config.port}` }));
  }
  function embeddedStatus() {
    const { active: count, accounts, primaryReady } = store.list();
    return { api: 1, version: embedded.version, count, primaryReady, endpoints: embeddedEndpoints(),
      https: embeddedHttps && endpointUrl(embeddedHttps.config), httpsError: embeddedHttpsError, publicIps: localAddresses(isPublicIp),
      updates: updates.status(), accounts: accounts.filter(row => !row.revoked || row.recoverUntil)
        .map(({ id, userCode, role, recoverUntil }) => ({ id, userCode, role, recoverUntil })) };
  }
  async function setEmbeddedHttps(body) {
    const config = body.enabled ? validateConfig({ ...body, tls: true, redirectPort: 0 }, embeddedHttps?.config ?? {}, true, true) : null;
    requireValue(!config || config.domain && !isLocalDomain(config.domain) &&
      (!isIPv4(config.domain) || isPublicIp(config.domain)) &&
      ![active.config.port, admin.address().port].includes(config.port), 'invalid_embedded_https');
    const previous = embeddedHttps;
    if (config && previous?.config.port === config.port) {
      previous.server.setSecureContext({ cert: config.cert, key: config.key, minVersion: 'TLSv1.2' });
      store.set('embeddedHttps', config);
      previous.config = config;
    } else {
      const next = config && await openData(config, true, null, 'https');
      try { store.set('embeddedHttps', config); }
      catch (error) { await closeData(next); throw error; }
      embeddedHttps = next;
      await closeData(previous);
    }
    embeddedHttpsError = undefined;
  }
  async function handleEmbedded(request, response) {
    const action = request.url.slice('/embedded/'.length);
    const challenge = request.headers['x-sgs-sync-challenge'];
    const issued = typeof challenge === 'string' && /^\d{13}:[a-f0-9]{32}$/.test(challenge) && Number(challenge.slice(0, 13));
    const time = Date.now();
    requireValue(request.url.startsWith('/embedded/') && adminAuthorization.includes(action) &&
      !request.headers.origin && issued && Math.abs(time - issued) <= 15000 && !adminRequests.has(challenge) &&
      equal(request.headers['x-sgs-sync-auth'], adminProof(embedded.secret, 'request:' + action + ':' + challenge)), 'not_found', 404);
    for (const [key, expires] of adminRequests) if (expires < time) adminRequests.delete(key);
    adminRequests.set(challenge, issued + 15000);
    response.setHeader('X-SGS-Sync-Proof', adminProof(embedded.secret, 'response:' + action + ':' + challenge));
    if (request.method === 'GET' && action === 'status') return send(response, 200, embeddedStatus());
    requireValue(!closed, 'listener_unavailable', 503);
    const body = await readPost(request, action === 'https' ? maxAdminBody : 4096);
    const result = await serialize(async () => {
      switch (action) {
        case 'enroll': {
          const { request: code, requestId, userCode, device } = body;
          const recipient = await readPairingRequest(webcrypto, code).catch(() => null);
          const accountId = String(Number(userCode));
          requireValue(recipient && base64url(recipient.id) === requestId && publicUserCode(userCode) && isToken(device), 'invalid_binding');
          const gameKey = hash(syncAccountSeed(accountId));
          const existing = store.authenticate('Bearer ' + device);
          const inviteToken = existing ? null : token();
          const item = inviteToken && store.issue({ request: code, requestId, inviteToken, privatePair: true, parallel: true });
          let binding;
          try { binding = store.bind({ ...body, gameKey, invite: inviteToken }, existingKeyFor(gameKey), { automatic: true, parallel: true }); }
          catch (error) { if (item) store.revoke('invitation', item.id); throw error; }
          return { account: binding.account, signer: store.identity.signer, origin: endpointUrl(active.config), revision: network.revision };
        }
        case 'pair': return issuePrivate(body.pin);
        case 'credential': {
          requireValue([embeddedHttps && endpointUrl(embeddedHttps.config), ...embeddedEndpoints().map(item => item.url)]
            .some(origin => origin && origin === body.origin), 'invalid_endpoint');
          const { gameKey, grant, expires } = store.issuePrivateGrant();
          return { expires, code: await sealPrivateCredential(webcrypto, gameKey, { origin: body.origin, signer: store.identity.signer, grant }) };
        }
        case 'remove': await data.serialize(() => store.revoke('account', body.id)); break;
        case 'restore': await data.serialize(() => store.restoreChild(body.id)); break;
        case 'promote': store.promoteChild(body.id); break;
        case 'mirror':
          requireValue(typeof body.enabled === 'boolean');
          store.set('updateMirror', body.enabled);
          if (body.enabled) void updates.check();
          break;
        case 'refresh': void updates.check(); break;
        case 'https': await setEmbeddedHttps(body); break;
        case 'stop': response.once('finish', () => void close()); return { ok: true };
        default: throw new SyncError(404, 'not_found');
      }
      return embeddedStatus();
    });
    return send(response, 200, result);
  }
  async function openRedirect(listener, port) {
    const redirect = { listener };
    redirect.server = http.createServer(settings, safeHandler((request, response) => {
      requireValue(redirect.listener.enabled, 'listener_unavailable', 503);
      const current = redirect.listener.config;
      checkHost(request, [host, current.domain].filter(Boolean).map(domain => new URL(`http://${domain}:${port}`).host), externalSync() && Boolean(current.domain));
      return redirectToHttps(request, response, current);
    }));
    await listen(redirect.server, port, (publicNetwork || privateNetwork) && listener.config.domain ? '0.0.0.0' : host);
    return redirect;
  }
  const closeData = async (listener, retained = null) => {
    if (!listener) return;
    listener.enabled = false;
    await Promise.all([closeServer(listener.server), listener.redirect !== retained && closeServer(listener.redirect?.server)]);
  };
  async function settle() {
    await purgeRemoved();
    if (!network.candidate || closed) return;
    if (!candidate && retryAt <= now()) {
      try {
        candidate = await openData(network.candidate.config, true, active);
        migrationError = '';
      } catch {
        retryAt = now() + 5000;
        migrationError = 'candidate_unavailable';
        if (network.candidate.confirmedAt !== null) save({ ...network, candidate: { ...network.candidate, confirmedAt: null } });
      }
    }
    const confirmedAt = network.candidate.confirmedAt;
    if (!candidate || confirmedAt === null || now() < confirmedAt + grace) return;
    const previous = active;
    save({ active: candidate.config, candidate: null, revision: network.revision });
    active = candidate;
    if (active.redirect) active.redirect.listener = active;
    candidate = null;
    await closeData(previous, active.redirect);
  }
  async function changeNetwork(input) {
    requireValue(!network.candidate, 'migration_in_progress', 409);
    const config = validateConfig(input, active.config, externalSync(), !publicMode());
    requireValue(!(publicMode() || publicConfig()) || config.tls, 'https_required', 426);
    requireValue(!publicMode() || !publicNetwork || !isLocalDomain(config.domain) && !isIPv4(config.domain), 'public_domain_required');
    const adminPort = admin.address().port;
    const reserved = adminEntry.enabled ? [adminPort, adminEntry.port] : [adminPort];
    requireValue(!reserved.includes(config.port) && !reserved.includes(config.redirectPort), 'port_in_use', 409);
    if (config.port === active.config.port) {
      requireValue(config.tls === active.config.tls && config.domain === active.config.domain, 'new_port_required', 409);
      const oldRedirect = active.redirect;
      let redirect = oldRedirect;
      try {
        if (config.redirectPort !== active.config.redirectPort) redirect = config.redirectPort ? await openRedirect(active, config.redirectPort) : null;
        if (config.tls) active.server.setSecureContext({ key: config.key, cert: config.cert, minVersion: 'TLSv1.2' });
        save({ ...network, active: config });
      } catch (error) {
        if (redirect !== oldRedirect) await closeServer(redirect?.server);
        if (config.tls) active.server.setSecureContext({ key: active.config.key, cert: active.config.cert, minVersion: 'TLSv1.2' });
        throw error;
      }
      active.config = config;
      active.redirect = redirect;
      if (oldRedirect !== redirect) await closeServer(oldRedirect?.server);
      return;
    }
    const next = await openData(config, false, active);
    try {
      save({ ...network, revision: network.revision + 1, candidate: { config: next.config, confirmedAt: null } });
      candidate = next;
      candidate.enabled = true;
      migrationError = '';
      retryAt = 0;
    } catch (error) { await closeData(next, active.redirect); throw error; }
  }
  async function cancelNetwork() {
    const previous = candidate;
    if (!network.candidate) return;
    requireValue(!publicMode() || active.config.tls, 'https_required', 426);
    save({ ...network, revision: network.revision + 1, candidate: null });
    candidate = null;
    migrationError = '';
    await closeData(previous, active.redirect);
  }
  async function openHttpAdmin(port) {
    const server = http.createServer(settings, safeHandler((request, response) => {
      requireValue(adminEntry.enabled && adminEntry.port === port, 'not_found', 404);
      const address = httpAdminRequestOrigin(adminEntry, request.headers.host);
      requireValue(adminPathMatches(request.url, adminEntry.path), 'not_found', 404);
      return handleAdmin(request, response, address, { prefix: adminEntry.path, externalHttp: true });
    }));
    try { await listen(server, port, '0.0.0.0'); }
    catch { throw new SyncError(409, 'port_unavailable'); }
    return server;
  }

  async function changeAdminEntry(input) {
    const next = validateAdminEntry(input);
    const previous = httpAdmin;
    if (next.enabled) {
      const reserved = [admin.address().port, active.config.port, active.config.redirectPort,
        network.candidate?.config.port, network.candidate?.config.redirectPort];
      requireValue(!reserved.includes(next.port), 'port_in_use', 409);
    }
    let listener = null;
    if (next.enabled) listener = previous?.address()?.port === next.port ? previous : await openHttpAdmin(next.port);
    try { store.set('adminEntry', next); }
    catch (error) {
      if (listener !== previous) await closeServer(listener);
      throw error;
    }
    const invalidateHttp = !next.enabled || next.port !== adminEntry.port || next.host !== adminEntry.host;
    adminEntry = next;
    httpAdmin = listener;
    httpAdminError = '';
    if (invalidateHttp) {
      for (const [key, session] of sessions) if (session.externalHttp) sessions.delete(key);
      await retireInitialSetup().catch(() => {});
    }
    if (previous !== listener) void closeServer(previous);
  }

  async function status(setup = false, httpAddress = '') {
    const serverUpdateStatus = await serverUpdate.status();
    const staged = network.candidate;
    const shared = publicMode(), tls = publicConfig();
    const reachableHost = adminEntry.host || (httpAddress ? new URL(httpAddress).hostname : tls?.domain || '');
    const updateEndpoint = (shared || tls) && !active.config.tls ? tls : active.config;
    const base = { mode: shared ? 'public' : 'private', publicUrl: tls ? endpointUrl(tls) : null,
      httpsRequired: shared || Boolean(tls), httpsReady: httpsReady(tls), initialSetup: setup, publicNetwork,
      adminEntry: { ...adminEntry, listening: Boolean(httpAdmin?.listening),
        httpUrl: httpAdmin?.listening && reachableHost ? httpAdminOrigin({ ...adminEntry, host: reachableHost }) + adminEntry.path + '/' : null,
        httpsUrl: shared && httpsAdmin && tls ? endpointUrl(tls) + adminEntry.path + '/' : null,
        localUrl: httpUrl(admin.address().port) + localAdminPath + '/', error: httpAdminError },
      activeEndpoint: statusOf(network.active),
      candidate: staged ? { ...statusOf(staged.config), listening: Boolean(candidate), confirmedAt: staged.confirmedAt,
        deadline: staged.confirmedAt === null ? null : staged.confirmedAt + grace, error: migrationError } : null };
    if (setup) return { ...base, used: Boolean(activeHistory().length || store.privateOwner() || store.archivedStores().length) };
    const info = store.list(), labels = new Map(shared ? [] : data.listAccounts().map(row => [row.key, row.label]));
    return { ...info, accounts: shared ? [] : info.accounts.map(row => ({ ...row, label: labels.get(row.storeKey) ?? row.userCode })),
      ...base, publicPreview: canPreview(), publicInvitations: shared && vaults.invitationsEnabled(),
      privateNetwork: !shared && privateNetwork,
      recoveryPending: !shared && store.archivedStores().length > 0,
      updates: { ...updates.status(), url: updateEndpoint ? endpointUrl(updateEndpoint) + '/updates' : null },
      stargazing: stargazingEnabled(),
      serverUpdate: serverUpdateStatus,
      publicAccounts: shared ? vaults.accountStatus() : null,
      vaults: shared ? vaults.list() : [],
      migration: !shared && tls ? migrationStatus() : [],
      existingAccounts: !shared && legacy ? activeHistory().filter(row => !store.isManagedStore(row.key)).map(({ key, label }) => ({ key, label })) : [],
    };
  }

  async function retireInitialSetup() {
    if (!initialSetup) return;
    const previous = initialSetup;
    initialSetup = null;
    for (const [key, session] of sessions) if (session.setup) sessions.delete(key);
    await previous.disable();
  }

  async function handleAdmin(request, response, adminAddress, { prefix = localAdminPath, externalHttp = false } = {}) {
    const secure = adminAddress.startsWith('https:');
    const route = prefix === localAdminPath ? request.url : localAdminPath + request.url.slice(prefix.length);
    const site = request.headers['sec-fetch-site'];
    const landing = request.method === 'GET' && ['/admin', '/admin/'].includes(route)
      && request.headers['sec-fetch-mode'] === 'navigate';
    requireValue(!site || site === 'none' || site === 'same-origin' || landing, 'origin_not_allowed', 403);
    if (request.method === 'POST') requireValue(request.headers.origin === adminAddress, 'origin_not_allowed', 403);
    response.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (request.method === 'GET' && route === '/admin') {
      return response.writeHead(308, { Location: prefix + '/' }).end();
    }
    const cookieName = secure ? '__Host-sgs_sync_admin' : externalHttp ? 'sgs_sync_http_admin' : 'sgs_sync_admin';
    const cookiePath = externalHttp ? prefix + '/' : '/';
    const cookie = (request.headers.cookie ?? '').split(';').map(value => value.trim())
      .find(value => value.startsWith(cookieName + '='));
    const sessionKey = cookie?.slice(cookieName.length + 1);
    const session = isToken(sessionKey) && sessions.get(hash(sessionKey));
    const loggedIn = session && session.origin === adminAddress && session.externalHttp === externalHttp && session.expires > now();
    const setupCode = externalHttp && initialSetup?.expiresAt > now() ? initialSetup : null;
    if (route === '/admin/login') {
      const body = await readPost(request, 1024);
      if (secure || externalHttp) attempt(request.socket.remoteAddress, 12, 60000, httpsAdminAttempts);
      else attempt('admin-login', 12, 60000);
      const setup = Boolean(setupCode?.verify(body.token));
      requireValue(setup || await adminPassword.verify(body.token), 'invalid_admin_token', 401);
      if (secure) await retireInitialSetup().catch(() => {});
      for (const [key, value] of sessions) if (value.expires <= now()) sessions.delete(key);
      if (sessions.size >= 64) sessions.delete(sessions.keys().next().value);
      const session = token();
      const expires = setup ? setupCode.expiresAt : now() + 8 * 3600000;
      sessions.set(hash(session), { origin: adminAddress, expires, setup, externalHttp });
      response.setHeader('Set-Cookie', `${cookieName}=${session}; Path=${cookiePath}; HttpOnly; SameSite=Strict; Max-Age=${Math.ceil((expires - now()) / 1000)}${secure ? '; Secure' : ''}`);
      return send(response, 200, { ok: true });
    }
    if (request.method === 'GET' && Object.hasOwn(assets, route)) {
      const [file, type] = assets[route];
      response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
      const contents = await readFile(new URL('./' + file, import.meta.url), 'utf8');
      return response.end(externalHttp && file === 'index.html'
        ? contents.replace('<body>', setupCode ? '<body data-http-admin data-initial-setup>' : '<body data-http-admin>')
        : contents);
    }
    requireValue(loggedIn, 'admin_required', 401);
    const setup = session.setup;
    requireValue(!setup || setupNetworkPaths.includes(route),
      'setup_restricted', 403);
    if (route === '/admin/password') {
      const body = await readPost(request, 4096);
      requireValue(validAdminPassword(body.password), 'invalid_admin_password');
      await serialize(async () => {
        requireValue(sessions.get(hash(sessionKey)) === session && session.expires > now(), 'admin_required', 401);
        if (secure || externalHttp) attempt(request.socket.remoteAddress, 12, 60000, httpsAdminAttempts);
        else attempt('admin-login', 12, 60000);
        requireValue(await adminPassword.verify(body.current), 'invalid_admin_token', 401);
        await adminPassword.change(body.password);
        sessions.clear();
      });
      response.setHeader('Set-Cookie', `${cookieName}=; Path=${cookiePath}; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`);
      return send(response, 200, { ok: true });
    }
    if (route.startsWith('/ledger/')) {
      requireValue(!publicMode(), 'public_mode_required', 404);
      return data.handle(request, response, { preview: true, allowPreviewAccount: key => !store.isArchivedStore(key) });
    }
    const httpAddress = externalHttp ? adminAddress : '';
    if (request.method === 'GET' && route === '/admin/status') return send(response, 200, await status(setup, httpAddress));
    const body = await readPost(request, setup ? 4096 : maxAdminBody);
    if (route === '/admin/entry') {
      await serialize(async () => {
        requireValue(sessions.get(hash(sessionKey)) === session && session.expires > now(), 'admin_required', 401);
        await changeAdminEntry(body);
      });
      return send(response, 200, await status(false, httpAddress));
    }
    if (setup) {
      requireValue(!publicMode() && !activeHistory().length && !store.privateOwner() && !store.archivedStores().length, 'setup_restricted', 403);
      if (route === '/admin/network') {
        requireValue(body.tls && !body.cert && !body.key, 'setup_restricted', 403);
        const domain = typeof body.domain === 'string' ? body.domain.trim().toLowerCase() : '';
        requireValue(!isLocalDomain(domain) && !isIPv4(domain), 'public_domain_required');
      }
    }
    if (externalHttp && route === '/admin/network' && body.tls) {
      requireValue(!body.cert && !body.key, 'setup_pem_required', 400);
      try {
        const [cert, key] = await Promise.all(['setup-fullchain.pem', 'setup-privkey.pem'].map(name => readFile(join(dataDir, name), 'utf8')));
        Object.assign(body, { cert, key });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        requireValue(!setup && publicConfig(), 'setup_pem_missing', 400);
      }
    }
    if (publicMode()) requireValue(['/admin/network', '/admin/cancel', '/admin/public/preview', '/admin/public/revoke',
      '/admin/public/limit', '/admin/public/invitations', '/admin/public/invite', '/admin/public/invite/list',
      '/admin/public/invite/show', '/admin/public/invite/delete', '/admin/updates', '/admin/stargazing', '/admin/server-update'].includes(route),
      'public_mode_required', 409);
    switch (route) {
      case '/admin/public/enable':
        requireValue(body.confirm === '转为公共', 'confirmation_required', 400);
        await serialize(async () => {
          await purgeRemoved();
          await data.serialize(async () => {
            requireValue(!publicMode(), 'public_mode_required', 409);
            const tls = publicConfig();
            requireValue(httpsReady(tls), 'https_required', 426);
            requireValue(!publicNetwork || !isLocalDomain(tls.domain) && !isIPv4(tls.domain), 'public_domain_required', 400);
            requireValue(!store.archivedStores().length, 'recovery_pending', 409);
            requireValue(migrationStatus().every(row => row.ready), 'history_not_staged', 409);
            store.transaction(() => {
              store.set('mode', 'public');
              store.set('plaintextCleanupPending', true);
            });
            await finishConversion();
          });
        });
        break;
      case '/admin/public/reset-stage':
        vaults.resetStage(body.key);
        break;
      case '/admin/public/preview':
        requireValue(publicMode() && typeof body.enabled === 'boolean');
        store.set('publicPreview', body.enabled);
        break;
      case '/admin/public/limit':
        requireValue(publicMode(), 'not_public', 409);
        vaults.setAccountLimit(body.limit);
        break;
      case '/admin/public/invitations':
        requireValue(publicMode(), 'not_public', 409);
        vaults.setInvitationsEnabled(body.enabled);
        break;
      case '/admin/public/invite': {
        requireValue(publicMode(), 'not_public', 409);
        const tls = publicConfig();
        requireValue(tls, 'https_required', 426);
        const { id, invitation } = vaults.issueInvitation();
        return send(response, 200, { id, code: publicInviteCode(endpointUrl(tls), invitation) });
      }
      case '/admin/public/invite/list': {
        requireValue(publicMode(), 'not_public', 409);
        let digest = null;
        if (body.code !== undefined && body.code !== '') {
          requireValue(typeof body.code === 'string' && body.code.length <= 1600, 'invalid_public_invite');
          let invitation;
          try { ({ invitation } = publicBindingTarget(body.code)); } catch {}
          requireValue(invitation, 'invalid_public_invite');
          digest = hash(invitation);
        }
        return send(response, 200, vaults.listInvitations({ before: body.before, filter: body.filter, digest }));
      }
      case '/admin/public/invite/show': {
        requireValue(publicMode(), 'not_public', 409);
        const tls = publicConfig();
        requireValue(tls, 'https_required', 426);
        return send(response, 200, { id: body.id, code: publicInviteCode(endpointUrl(tls), vaults.showInvitation(body.id)) });
      }
      case '/admin/public/invite/delete': {
        requireValue(publicMode(), 'not_public', 409);
        vaults.deleteInvitation(body.id);
        return send(response, 200, { ok: true });
      }
      case '/admin/updates':
        requireValue(typeof body.enabled === 'boolean');
        store.set('updateMirror', body.enabled);
        if (body.enabled) void updates.check();
        break;
      case '/admin/stargazing':
        requireValue(typeof body.enabled === 'boolean');
        store.set('stargazing', body.enabled);
        break;
      case '/admin/server-update':
        await serverUpdate.request(body.action, body.version);
        break;
      case '/admin/public/revoke':
        requireValue(publicMode() && isToken(body.id));
        vaults.revoke(body.id);
        break;
      case '/admin/network':
        await serialize(() => changeNetwork(body)).catch(error => {
          if (error.code === 'EADDRINUSE' || error.code === 'EACCES') throw new SyncError(409, 'port_unavailable');
          throw error;
        });
        break;
      case '/admin/cancel':
        await serialize(cancelNetwork);
        break;
      case '/admin/limit':
        requireValue(legacyInvitations, 'not_found', 404);
        store.setLimit(body.limit);
        break;
      case '/admin/revoke':
        await serialize(() => data.serialize(() => store.revoke(body.type, body.id)));
        break;
      case '/admin/release-installation':
        await serialize(() => data.serialize(() => store.releasePrivate()));
        break;
      case '/admin/private/invite':
        return send(response, 200, await serialize(() => issuePrivate(body.pin)));
      case '/admin/private/credential':
        return send(response, 200, await serialize(async () => {
          const { gameKey, grant, expires } = store.issuePrivateGrant();
          const origin = endpointUrl((candidate ?? active).config);
          return { expires, code: await sealPrivateCredential(webcrypto, gameKey, { origin, signer: store.identity.signer, grant }) };
        }));
      case '/admin/private/restore-child':
        await serialize(() => data.serialize(() => store.restoreChild(body.id)));
        break;
      case '/admin/private/promote-child':
        await serialize(() => store.promoteChild(body.id));
        break;
      case '/admin/device/name':
        store.nameDevice(body.id, body.name);
        break;
      case '/admin/invite': {
        requireValue(legacyInvitations, 'not_found', 404);
        requireValue(typeof body.request === 'string', 'invalid_pairing_request');
        const legacyKey = body.legacyKey ?? null;
        requireValue(legacyKey === null || legacy && typeof legacyKey === 'string' && data.hasAccount(legacyKey)
          && !store.isManagedStore(legacyKey), 'existing_account_unavailable', 409);
        const recipient = await readPairingRequest(webcrypto, body.request).catch(() => null);
        requireValue(recipient, 'invalid_pairing_request');
        const inviteToken = token();
        const entry = store.issue({ ...body, legacyKey, request: body.request.trim(), requestId: base64url(recipient.id), inviteToken });
        try {
          const code = await sealPairing(recipient, asInvite((candidate ?? active).config), Math.floor(entry.expires / 1000), store.identity.signer, inviteToken);
          return send(response, 200, { ...entry, code });
        } catch (error) { store.revoke('invitation', entry.id); throw error; }
      }
      case '/admin/update-code': {
        const request = store.deviceRequest(body.id);
        requireValue(request, 'not_found', 404);
        const recipient = await readPairingRequest(webcrypto, request);
        const code = await sealPairing(recipient, asInvite((candidate ?? active).config), Math.floor(now() / 1000) + 86400, store.identity.signer);
        return send(response, 200, { code });
      }
      default: throw new SyncError(404, 'not_found');
    }
    return send(response, 200, await status(setup, httpAddress));
  }
  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(counter);
    await pending;
    try {
      await Promise.all([closeData(active), closeData(candidate, active?.redirect), closeData(embeddedHttps),
        !embedded && closeServer(admin), closeServer(httpAdmin), updates.close()]);
      await data.close();
      store.close();
    } finally { if (embedded) await closeServer(admin); }
  }
  try {
    if (embedded) {
      admin = http.createServer(settings, safeHandler((request, response) => {
        checkHost(request, [new URL(httpUrl(admin.address().port)).host]);
        return handleEmbedded(request, response);
      }));
      await listen(admin, adminPort);
    }
    if (relocate) {
      requireValue(!publicMode() && store.privateOwner(), 'primary_required', 409);
      store.transaction(() => {
        store.db.exec('DELETE FROM private_grants');
        save({ active: { port, tls: false, domain: '', redirectPort: 0 }, candidate: null, revision: network.revision + 1 });
      });
      if (legacy) legacyPort = null;
    }
    if (publicMode() && store.get('plaintextCleanupPending')) {
      await finishConversion();
    }
    active = await openData(network.active, true, null, embedded && 'lan');
    if (network.active.port === 0) save({ ...network, active: active.config });
    if (legacy && legacyPort === null) {
      legacyPort = active.config.port;
      store.set('legacyPort', legacyPort);
    }
    await serialize(settle);
    if (embedded) {
      const config = store.get('embeddedHttps');
      if (config) {
        try { await setEmbeddedHttps({ ...config, enabled: true }); }
        catch (error) { embeddedHttpsError = error.code || error.message; }
      }
    } else {
      admin = http.createServer(settings, safeHandler((request, response) => {
        const address = httpUrl(admin.address().port);
        checkHost(request, [new URL(address).host]);
        return handleAdmin(request, response, address);
      }));
      await listen(admin, adminPort);
    }
    if (!embedded && adminEntry.enabled) {
      try { httpAdmin = await openHttpAdmin(adminEntry.port); }
      catch (error) {
        if (!(error instanceof SyncError)) throw error;
        httpAdminError = error.message;
      }
    }
    if (interval) counter = setInterval(() => { void serialize(settle).catch(() => { migrationError = 'storage_error'; }); }, 1000);
  } catch (error) { await close(); throw error; }
  return { adminUrl: httpUrl(admin.address().port), adminFile, get syncUrl() { return endpointUrl(active.config); },
    get httpAdminUrl() { return httpAdmin?.listening && adminEntry.host ? httpAdminOrigin(adminEntry) + adminEntry.path + '/' : null; },
    settle: () => serialize(settle), checkUpdates: updates.check, close };
}

export async function runManagedSync(args) {
  const { values } = parseArgs({ args, options: {
    'data-dir': { type: 'string', default: 'data/appearance-sync' },
    'reset-admin-password': { type: 'boolean', default: false },
    'http-admin': { type: 'boolean', default: false },
    'create-setup-code': { type: 'boolean', default: false },
    'setup-host': { type: 'string' },
    'setup-port': { type: 'string', default: '17431' },
    port: { type: 'string', default: '17429' },
    'admin-port': { type: 'string', default: '17430' },
    'existing-data': { type: 'boolean', default: false },
    'public-network': { type: 'boolean', default: false },
    'https-admin': { type: 'boolean', default: false },
    'server-update-dir': { type: 'string' },
    'private-network': { type: 'boolean', default: false },
    relocate: { type: 'boolean', default: false },
  } });
  if (values['reset-admin-password']) {
    console.log(await resetAdminPassword(resolve(values['data-dir'])));
    return;
  }
  if (values['create-setup-code']) {
    console.log(await createSetupCode(resolve(values['data-dir'])));
    return;
  }
  const port = Number(values.port), adminPort = Number(values['admin-port']), setupPort = Number(values['setup-port']);
  const httpAdminEnabled = values['http-admin'] || Boolean(values['setup-host']);
  const ports = httpAdminEnabled ? [port, adminPort, setupPort] : [port, adminPort];
  if (!ports.every(value => Number.isInteger(value) && value >= 1 && value <= 65535) || new Set(ports).size !== ports.length) throw new Error('端口无效');
  const legacy = values['existing-data'];
  if (legacy) await readFile(EXISTING_SYNC_FILE).catch(error => {
    if (error.code === 'ENOENT') throw new Error('现有同步数据文件不存在');
    throw error;
  });
  const service = await startManagedSync({ dataDir: resolve(values['data-dir']), port, adminPort,
    dataFile: legacy ? EXISTING_SYNC_FILE : undefined, legacy, publicNetwork: values['public-network'],
    privateNetwork: values['private-network'], httpsAdmin: values['https-admin'], relocate: values.relocate,
    setupHost: values['setup-host'], setupPort, httpAdminEnabled,
    updateToken: process.env.SGS_TOOLBOX_GITHUB_READ_TOKEN,
    serverUpdateDir: values['server-update-dir'] && resolve(values['server-update-dir']) });
  console.log('账本与战绩同步 ' + service.syncUrl);
  console.log('同步管理页 ' + service.adminUrl + '/admin/');
  if (service.httpAdminUrl) console.log('公网 HTTP 管理页 ' + service.httpAdminUrl);
  console.log('管理员登录凭据文件 ' + service.adminFile);
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => { void service.close(); });
}
