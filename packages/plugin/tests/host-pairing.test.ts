import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { generateKeyPair } from '@dsh-remote/crypto';
import { HostPairing, pairingProof } from '../src/host-pairing.js';
import { IdentityStore, assertOwnedRemoteStorage } from '../src/identity-store.js';
import { HostServerApi } from '../src/server-api.js';
import { ServerCredentialStore } from '../src/server-credentials.js';
import type { PairingDevice } from '../src/pairing-contract.js';
import vectors from '../../../fixtures/pairing/v1/proof.json' with { type: 'json' };
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function setup(compactQr = false, responseServerUrl?: string) {
    const directory = await mkdtemp(join(tmpdir(), 'remote-pairing-'));
    directories.push(directory);
    const identity = await new IdentityStore({ directory }).loadOrCreate('Host');
    const host = { deviceId: identity.deviceId, name: identity.name, role: 'host' as const, platform: 'desktop', identityKey: identity.publicKey };
    const session: { v: 1; sessionId: string; expiresAt: number; serverPublicKey: string; scanSecret: string; serverUrl?: string; host: typeof host } =
        { v: 1, sessionId: '019a0000-0000-7000-8000-000000000001', expiresAt: Date.now() + 180000, serverPublicKey: generateKeyPair().publicKey, scanSecret: generateKeyPair().publicKey, host };
    if (responseServerUrl !== undefined) session.serverUrl = responseServerUrl;
    let state = 'claimed';
    let lose = false;
    const submissions: string[] = [];
    const credentials = { account: 'device:test', accountKind: 'device_only' as const, device: host, inboundOnly: true, pairingRestricted: true, tokens: { accessToken: 'access-token-0123456789', accessTokenExpiresAt: Date.now() + 600000, refreshToken: 'refresh-token-0123456789', refreshTokenExpiresAt: Date.now() + 86400000 } };
    const adopt = vi.fn(async () => { });
    const mobile = {
        ...host,
        deviceId: 'phone',
        role: 'client' as const,
        identityKey: vectors.devicePublicKey,
        clientVersion: '0.1.15',
        productId: 'windchat-buddy-mobile',
        appId: 'com.huace.windchatbuddy.mobile',
        appVariant: 'stable' as const,
        channel: 'stable',
        installationId: 'install-12345678',
        deviceModel: 'iPhone16,1',
        osVersion: '27.2.1',
        buildNumber: '2030502551',
    };
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/oauth/providers')) return Response.json({ capabilities: compactQr ? { devicePairingQr: 'fragment-ticket-v1' } : {} });
        if (path.endsWith('/sessions'))
            return Response.json(session);
        if (path.endsWith('/confirm')) {
            submissions.push(String(init!.body));
            if (lose) {
                lose = false;
                state = 'approved';
                throw new Error('response lost');
            }
            state = 'completed';
        }
        return Response.json({ v: 1, sessionId: session.sessionId, state, expiresAt: session.expiresAt, recoverUntil: session.expiresAt + 300000, failureReason: state === 'failed' ? 'verification_failed' : null, attemptConsumed: submissions.length > 0, submissionId: submissions.length ? JSON.parse(submissions[0]!).submissionId : null, host, mobile, credentials: state === 'completed' ? credentials : null });
    });
    return { directory, identity, host, session, mobile, adopt, fetcher, credentials, submissions, create: (onCompleted?: (mobile: PairingDevice) => Promise<void> | void) => new HostPairing('http://127.0.0.1:8081', directory, identity, host, adopt, fetcher, [], undefined, onCompleted), lose: () => { lose = true; }, fail: () => { state = 'failed'; } };
}
it('matches independent C#/Python X25519/HKDF/HMAC fixtures', () => { for (const v of vectors.vectors)
    expect(pairingProof(vectors.devicePrivateKey, vectors.serverPublicKey, vectors.sessionId, v.path, v.body, v.side as 'host' | 'mobile')).toBe(v.proof); });
it('freezes one encrypted submission across response loss/restart and adopts credentials only once', async () => {
    const f = await setup();
    const first = f.create();
    await first.start();
    await first.status();
    f.lose();
    await expect(first.confirm(f.session.sessionId, '00123456')).rejects.toMatchObject({ code: 'PAIRING_CONNECTION_FAILED' });
    const file = join(f.directory, 'host-pairing.json');
    expect(await readFile(file, 'utf8')).not.toContain('00123456');
    if (process.platform !== 'win32')
        expect((await stat(file)).mode & 0o777).toBe(0o600);
    await assertOwnedRemoteStorage(f.directory);
    first.close();
    const resumed = f.create();
    expect(await resumed.status()).toMatchObject({ state: 'approved', canRetry: true });
    await expect(resumed.confirm(f.session.sessionId, '11111111')).rejects.toMatchObject({ code: 'PAIRING_ATTEMPT_USED' });
    const result = await resumed.confirm(f.session.sessionId);
    expect(result).toMatchObject({ state: 'completed', localSaved: true, canRetry: false });
    expect(f.submissions).toHaveLength(2);
    expect(f.submissions[0]).toBe(f.submissions[1]);
    expect(JSON.stringify(result)).not.toContain('access-token');
    await resumed.status();
    resumed.close();
    const next = f.create();
    expect(await next.status()).toBeUndefined();
    expect(f.adopt).toHaveBeenCalledTimes(1);
    await next.discard();
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('runs the owner-binding completion callback from status recovery after a lost confirm response', async () => {
    const f = await setup();
    let state = 'claimed';
    let dropConfirmResponse = true;
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/oauth/providers')) return Response.json({ capabilities: {} });
        if (path.endsWith('/sessions')) return Response.json(f.session);
        if (path.endsWith('/confirm')) {
            state = 'completed';
            if (dropConfirmResponse) {
                dropConfirmResponse = false;
                throw new Error('response lost after commit');
            }
        }
        return Response.json({
            v: 1,
            sessionId: f.session.sessionId,
            state,
            expiresAt: f.session.expiresAt,
            recoverUntil: f.session.expiresAt + 300000,
            failureReason: null,
            attemptConsumed: state !== 'claimed',
            submissionId: state === 'completed' ? 'submission-recovered-0001' : null,
            host: f.host,
            mobile: f.mobile,
            credentials: state === 'completed' ? f.credentials : null,
        });
    });
    const completed = vi.fn(async (_mobile: PairingDevice) => {});
    const pairing = new HostPairing('http://127.0.0.1:8081', f.directory, f.identity, f.host, f.adopt, fetcher, [], undefined, completed);
    await pairing.start();
    await pairing.status();
    await expect(pairing.confirm(f.session.sessionId, '00123456')).rejects.toMatchObject({ code: 'PAIRING_CONNECTION_FAILED' });
    expect(completed).not.toHaveBeenCalled();
    expect(await pairing.status()).toMatchObject({ state: 'completed', localSaved: true });
    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'phone', identityKey: f.mobile.identityKey }));
    await expect(pairing.status()).resolves.toBeUndefined();
    expect(completed).toHaveBeenCalledTimes(1);
    pairing.close();
});
it('removes host-pairing.json once completed credentials are adopted and stops terminal status polling/writes', async () => {
    const f = await setup();
    const pairing = f.create();
    await pairing.start();
    await pairing.status();
    const callsBeforeConfirm = f.fetcher.mock.calls.length;
    const completed = await pairing.confirm(f.session.sessionId, '00123456');
    expect(completed).toMatchObject({ state: 'completed', localSaved: true, canRetry: false });
    expect(f.adopt).toHaveBeenCalledTimes(1);
    const file = join(f.directory, 'host-pairing.json');
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    const callsAfterConfirm = f.fetcher.mock.calls.length;
    expect(callsAfterConfirm).toBe(callsBeforeConfirm + 1);
    expect(await pairing.status()).toBeUndefined();
    expect(f.fetcher.mock.calls.length).toBe(callsAfterConfirm);

    // A failed terminal session stays readable once without rewriting disk or polling the server on repeated status checks.
    const failed = f.create();
    await failed.start();
    f.fail();
    expect(await failed.status()).toMatchObject({ state: 'failed', canRetry: false });
    const rawFailedBefore = await readFile(file, 'utf8');
    const callsAtFailed = f.fetcher.mock.calls.length;
    expect(await failed.status()).toMatchObject({ state: 'failed', canRetry: false });
    expect(f.fetcher.mock.calls.length).toBe(callsAtFailed);
    expect(await readFile(file, 'utf8')).toBe(rawFailedBefore);

    // Legacy 0.6.6 completed+localSaved files are cleaned up on load instead of lingering for 5 minutes.
    await writeFile(file, JSON.stringify({
        serverUrl: 'http://127.0.0.1:8081',
        deviceId: f.identity.deviceId,
        session: f.session,
        state: 'completed',
        localSaved: true,
    }));
    const callsBeforeLegacy = f.fetcher.mock.calls.length;
    expect(await f.create().status()).toBeUndefined();
    expect(f.fetcher.mock.calls.length).toBe(callsBeforeLegacy);
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('rejects terminal/stale sessions and changed Host keys before any adoption', async () => {
    const f = await setup();
    const p = f.create();
    await p.start();
    await p.status();
    f.fail();
    expect(await p.status()).toMatchObject({ state: 'failed' });
    await expect(p.confirm(f.session.sessionId, '00123456')).rejects.toMatchObject({ code: 'INVALID_MESSAGE' });
    await expect(p.confirm('019a0000-0000-7000-8000-000000000002', '00123456')).rejects.toMatchObject({ code: 'PAIRING_CLOSED' });
    expect(f.submissions).toHaveLength(0);
    expect(f.adopt).not.toHaveBeenCalled();
    f.fetcher.mockResolvedValueOnce(Response.json({ capabilities: {} }));
    f.fetcher.mockResolvedValueOnce(Response.json({ ...f.session, host: { ...f.host, identityKey: vectors.devicePublicKey } }));
    await expect(p.start()).rejects.toMatchObject({ code: 'PAIRING_IDENTITY_INVALID' });
});
it('persists Host-only policy and authorization metadata through refresh and legacy ownership validation', async () => {
    const f = await setup();
    const store = new ServerCredentialStore(f.directory);
    const api = new HostServerApi('http://127.0.0.1:8081', store, async () => Response.json({ ...f.credentials.tokens, accessToken: 'new-access-token-0123456789' }));
    api.bindIdentity(f.identity);
    await api.adoptPairing(f.credentials);
    await api.refreshCredentials();
    expect(await store.load(api.baseUrl, f.identity.deviceId)).toMatchObject({ authorizationMethod: 'device_pairing', pairingRestricted: true, accountKind: 'device_only' });
    const restored = new HostServerApi(api.baseUrl, store);
    restored.bindIdentity(f.identity);
    await restored.loadStoredPolicy();
    expect(restored.pairingHostOnly()).toBe(true);
    await assertOwnedRemoteStorage(f.directory);
    await expect(restored.adoptPairing({ ...f.credentials, account: 'other' })).rejects.toMatchObject({ code: 'PAIRING_ACCOUNT_CONFLICT' });
    await restored.clearAuthorization();
    await restored.loadStoredPolicy();
    expect(restored.pairingHostOnly()).toBe(true);
    const identities = new IdentityStore({ directory: f.directory, role: 'host' });
    const recoveredIdentity = await identities.reset('Host');
    restored.bindIdentity(recoveredIdentity);
    await restored.loadStoredPolicy();
    expect(restored.pairingHostOnly()).toBe(true);
    await writeFile(join(f.directory, 'pairing-host-only.json'), '{"hostOnly":false}');
    await expect(assertOwnedRemoteStorage(f.directory)).rejects.toThrow();
    const loggedOutIdentity = await identities.reset('Host', { clearPairingPolicy: true });
    expect(loggedOutIdentity.deviceId).not.toBe(recoveredIdentity.deviceId);
    restored.bindIdentity(loggedOutIdentity);
    await restored.loadStoredPolicy();
    expect(restored.pairingHostOnly()).toBe(false);
    api.close();
    restored.close();
});

it('adopts replacement pairing tokens while the previous credentials are still unexpired', async () => {
    const f = await setup();
    const store = new ServerCredentialStore(f.directory);
    const api = new HostServerApi('http://127.0.0.1:8081', store);
    api.bindIdentity(f.identity);
    await api.adoptPairing(f.credentials);
    const replacement = {
        ...f.credentials,
        tokens: {
            ...f.credentials.tokens,
            accessToken: 'replacement-access-token-0123456789',
            refreshToken: 'replacement-refresh-token-0123456789',
        },
    };
    await api.adoptPairing(replacement);
    expect(await store.load(api.baseUrl, f.identity.deviceId)).toMatchObject({
        refreshToken: replacement.tokens.refreshToken,
    });
    api.close();
});
it('fails closed on old servers and expires vanished sessions without allowing a new code attempt', async () => {
    const f = await setup();
    const bad = vi.fn<typeof fetch>(async () => new Response('old Server', { status: 404 }));
    const p = new HostPairing('http://127.0.0.1:8081', f.directory, f.identity, f.host, f.adopt, bad);
    await expect(p.start()).rejects.toMatchObject({ code: 'PAIRING_UNSUPPORTED' });
    expect(bad.mock.calls[0]![1]).toMatchObject({ redirect: 'error' });
    const existing = f.create();
    await existing.start();
    f.fetcher.mockResolvedValueOnce(Response.json({ error: { code: 'PAIRING_NOT_FOUND' } }, { status: 404 }));
    expect(await existing.status()).toMatchObject({ state: 'expired', canRetry: false });
});

it('uses a short fragment ticket only when advertised and retains it across restart', async () => {
    const f = await setup(true);
    const pairing = f.create();
    const view = await pairing.start();
    expect(view.qrPayload).toBe(`http://127.0.0.1:8081/pair#v1.${f.session.scanSecret}`);
    expect(view.qrPayload).not.toContain(f.session.serverPublicKey);
    expect(view.qrPayload).not.toContain(f.session.sessionId);
    await assertOwnedRemoteStorage(f.directory);
    expect(JSON.parse(await readFile(join(f.directory, 'host-pairing.json'), 'utf8')).qrFormat).toBe('fragment-ticket-v1');
    pairing.close();
});

it('accepts the current Server URL echoed by pairing session creation', async () => {
    const f = await setup(false, 'http://127.0.0.1:8081');
    const pairing = f.create();
    const view = await pairing.start();
    expect(view.state).toBe('created');
    expect(JSON.parse(view.qrPayload!)).toMatchObject({ serverUrl: 'http://127.0.0.1:8081' });
    pairing.close();
});

it('rejects a pairing session created for another Server URL', async () => {
    const f = await setup(false, 'http://127.0.0.1:9999');
    const pairing = f.create();
    await expect(pairing.start()).rejects.toMatchObject({ code: 'PAIRING_SERVER_MISMATCH' });
    pairing.close();
});
it('preserves full JSON QR compatibility when compact discovery is absent', async () => {
    const f = await setup();
    const pairing = f.create();
    expect(JSON.parse((await pairing.start()).qrPayload!)).toMatchObject({ type: 'dsh.remote.pairing', ...f.session });
    pairing.close();
});

it('discards a completed pairing after another instance clears authorization', async () => {
    const f = await setup();
    const url = 'http://127.0.0.1:8081';
    const store = new ServerCredentialStore(f.directory);
    const api = new HostServerApi(url, store);
    api.bindIdentity(f.identity);
    let notifyPending!: () => void;
    let releaseResponse!: () => void;
    const pending = new Promise<void>(resolve => { notifyPending = resolve; });
    const resume = new Promise<void>(resolve => { releaseResponse = resolve; });
    const pairing = new HostPairing(url, f.directory, f.identity, f.host,
        (result, authorization) => api.adoptPairing(result, authorization), async (input, init) => {
            const response = await f.fetcher(input, init);
            if (String(input).endsWith('/confirm')) { notifyPending(); await resume; }
            return response;
        });
    await pairing.start();
    await pairing.status();
    const confirming = pairing.confirm(f.session.sessionId, '00123456');
    await pending;
    try { await new ServerCredentialStore(f.directory).clear(); }
    finally { releaseResponse(); }
    await expect(confirming).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(await store.load(url, f.identity.deviceId)).toBeUndefined();
    expect(await store.pairingHostOnly()).toBe(false);
});

it('keeps pending pairing files readable by the strict v1 reader', async () => {
    const f = await setup();
    const p = f.create();
    await p.start();
    await p.status();
    const saved = JSON.parse(await readFile(join(f.directory, 'host-pairing.json'), 'utf8'));
    expect(Object.keys(saved).sort()).toEqual(['deviceId', 'localSaved', 'mobile', 'serverUrl', 'session', 'state']);
    p.close();
});

it('polls a claimed session in the background when the settings UI stops polling', async () => {
    const f = await setup();
    const p = f.create();
    await p.start();
    const file = join(f.directory, 'host-pairing.json');

    await vi.waitFor(async () => {
        const saved = JSON.parse(await readFile(file, 'utf8'));
        expect(saved).toMatchObject({ state: 'claimed' });
        expect(saved.mobile).toMatchObject({ deviceId: 'phone', role: 'client' });
    }, { timeout: 4000, interval: 100 });
    p.close();
});

it('never adopts an unversioned pending v1 pairing after a logout and restart', async () => {
    const f = await setup();
    const url = 'http://127.0.0.1:8081';
    const store = new ServerCredentialStore(f.directory);
    const api = new HostServerApi(url, store);
    api.bindIdentity(f.identity);
    const file = join(f.directory, 'host-pairing.json');
    await writeFile(file, JSON.stringify({ serverUrl: url, deviceId: f.identity.deviceId, session: f.session,
        state: 'claimed', localSaved: false }), { mode: 0o600 });
    await store.clear();
    const resumed = new HostPairing(url, f.directory, f.identity, f.host,
        (result, authorization) => api.adoptPairing(result, authorization), f.fetcher);
    await expect(resumed.confirm(f.session.sessionId, '00123456')).rejects.toMatchObject({ code: 'PAIRING_CLOSED' });
    expect(await store.load(url, f.identity.deviceId)).toBeUndefined();
    expect(f.fetcher).not.toHaveBeenCalled();
});

it('creates a host-share invitation with the authenticated Host token and never replaces owner credentials', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'remote-pairing-share-'));
    directories.push(directory);
    const identity = await new IdentityStore({ directory }).loadOrCreate('Host');
    const host = { deviceId: identity.deviceId, name: identity.name, role: 'host' as const, platform: 'desktop', identityKey: identity.publicKey };
    const mobile = { ...host, deviceId: 'phone-guest', role: 'client' as const, identityKey: vectors.devicePublicKey };
    const session = {
        v: 1 as const,
        sessionId: '019a0000-0000-7000-8000-000000000009',
        expiresAt: Date.now() + 180000,
        serverPublicKey: generateKeyPair().publicKey,
        scanSecret: generateKeyPair().publicKey,
        host,
        mode: 'host_share' as const,
        shareId: 'share-0001',
        accessVersion: 3,
    };
    const authorized = vi.fn(async (_path: string, _body: string) => session);
    const adopt = vi.fn(async () => { });
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/oauth/providers')) return Response.json({ capabilities: { devicePairingQr: 'fragment-ticket-v1' } });
        if (path.endsWith('/host/status')) return Response.json({
            v: 1, sessionId: session.sessionId, state: 'claimed', expiresAt: session.expiresAt,
            recoverUntil: session.expiresAt + 300000, failureReason: null, attemptConsumed: false,
            submissionId: null, host, mobile, credentials: null, mode: 'host_share',
            shareId: session.shareId, accessVersion: session.accessVersion,
        });
        expect(path).toContain('/host/confirm');
        expect(String(init!.body)).toContain('12345678');
        return Response.json({
            v: 1,
            sessionId: session.sessionId,
            state: 'completed',
            expiresAt: session.expiresAt,
            recoverUntil: session.expiresAt + 300000,
            failureReason: null,
            attemptConsumed: true,
            submissionId: 'submission-host-share-0001',
            host,
            mobile,
            credentials: null,
            mode: 'host_share',
            shareId: session.shareId,
            accessVersion: session.accessVersion,
        });
    });
    const pairing = new HostPairing('http://127.0.0.1:8081', directory, identity, host, adopt, fetcher, [], authorized);
    const view = await pairing.start({ shareId: session.shareId });
    expect(view).toMatchObject({ state: 'created', mode: 'host_share', shareId: session.shareId, accessVersion: 3 });
    expect(JSON.parse(String(authorized.mock.calls[0]![1]))).toMatchObject({ mode: 'host_share', shareId: session.shareId });
    expect(view.qrPayload).toBe(`http://127.0.0.1:8081/pair#v1.${session.scanSecret}`);

    await pairing.status();
    const completed = await pairing.confirm(session.sessionId, '12345678');
    expect(completed).toMatchObject({ state: 'completed', localSaved: true, shareId: session.shareId });
    expect(adopt).not.toHaveBeenCalled();
    pairing.close();
});
