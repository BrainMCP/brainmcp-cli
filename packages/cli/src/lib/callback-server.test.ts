import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import http from 'node:http';
import net from 'node:net';
import { startCallbackServer } from './callback-server.js';

describe('Loopback Callback Server (AHI-033)', () => {
  it('handles valid callback with code and returns success HTML', async () => {
    const server = await startCallbackServer({
      expectedState: 'test-state-123',
      timeoutMs: 5000,
    });

    const callbackPromise = server.waitForCallback();

    const response = await fetch(`${server.redirectUri}?code=auth-code-xyz&state=test-state-123`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes('Authentication Successful'));

    const result = await callbackPromise;
    assert.equal(result.code, 'auth-code-xyz');
  });

  it('rejects state mismatch and does not accept the code', async () => {
    const server = await startCallbackServer({
      expectedState: 'expected-state',
      timeoutMs: 5000,
    });

    const response = await fetch(`${server.redirectUri}?code=code-123&state=wrong-state`);
    assert.equal(response.status, 400);
    const html = await response.text();
    assert.ok(html.includes('State parameter mismatch'));

    // Server should still accept the correct callback afterwards
    const callbackPromise = server.waitForCallback();
    const validResponse = await fetch(`${server.redirectUri}?code=valid-code&state=expected-state`);
    assert.equal(validResponse.status, 200);

    const result = await callbackPromise;
    assert.equal(result.code, 'valid-code');
  });

  it('rejects wrong pathname with 404', async () => {
    const server = await startCallbackServer({
      expectedState: 'expected-state',
      timeoutMs: 5000,
    });

    const url = new URL(server.redirectUri);
    url.pathname = '/wrong-path';
    const response = await fetch(`${url.toString()}?code=123&state=expected-state`);
    assert.equal(response.status, 404);

    await server.close().catch(() => {});
  });

  it('enforces one-shot consumption and rejects duplicate requests with 409', async () => {
    const server = await startCallbackServer({
      expectedState: 'state-one-shot',
      timeoutMs: 5000,
    });

    const callbackPromise = server.waitForCallback();
    const res1 = await fetch(`${server.redirectUri}?code=first-code&state=state-one-shot`);
    assert.equal(res1.status, 200);

    const result = await callbackPromise;
    assert.equal(result.code, 'first-code');

    // Duplicate callback
    const res2 = await fetch(`${server.redirectUri}?code=second-code&state=state-one-shot`);
    assert.equal(res2.status, 409);
  });

  it('handles provider error callback gracefully', async () => {
    const server = await startCallbackServer({
      expectedState: 'state-error',
      timeoutMs: 5000,
    });

    const callbackPromise = server.waitForCallback();
    const response = await fetch(`${server.redirectUri}?error=access_denied&error_description=User+cancelled&state=state-error`);
    assert.equal(response.status, 200);

    const result = await callbackPromise;
    assert.equal(result.error, 'access_denied');
    assert.equal(result.errorDescription, 'User cancelled');
  });

  it('escapes provider error_description in callback HTML', async () => {
    const server = await startCallbackServer({
      expectedState: 'state-xss',
      timeoutMs: 5000,
    });

    const callbackPromise = server.waitForCallback();
    const response = await fetch(
      `${server.redirectUri}?error=access_denied&error_description=${encodeURIComponent('<script>alert(1)</script>')}&state=state-xss`
    );
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    const result = await callbackPromise;
    assert.equal(result.error, 'access_denied');
  });

  it('times out when no callback is received within timeoutMs', async () => {
    const server = await startCallbackServer({
      expectedState: 'state-timeout',
      timeoutMs: 100,
    });

    await assert.rejects(async () => {
      await server.waitForCallback();
    }, /Authentication timed out/);
  });

  it('closes promptly even while a browser holds an unused preconnected socket', async () => {
    const server = await startCallbackServer({ expectedState: 'state-preconnect' });
    // Browsers open speculative connections that never send a request. A
    // plain server.close() waits for them, so `brainmcp login` never exited.
    const idle = net.connect(server.port, '127.0.0.1');
    await new Promise<void>((resolve) => idle.once('connect', () => resolve()));
    const idleClosed = new Promise<void>((resolve) => idle.once('close', () => resolve()));

    const callback = server.waitForCallback();
    await (await fetch(`${server.redirectUri}?code=c&state=state-preconnect`)).text();
    assert.equal((await callback).code, 'c');

    const closed = await Promise.race([
      server.close().then(() => 'closed'),
      new Promise((resolve) => setTimeout(() => resolve('hung'), 2_000)),
    ]);
    assert.equal(closed, 'closed');
    await idleClosed;
  });
});

describe('Loopback callback malformed requests', () => {
  function rawRequest(port: number, path: string, host: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port, path, headers: { host } }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.once('error', reject);
      request.end();
    });
  }

  it('answers 400 to an out-of-range Host port or an unparseable target and keeps waiting', async () => {
    const server = await startCallbackServer({ expectedState: 'state-malformed', timeoutMs: 5000 });
    const callback = server.waitForCallback();
    const path = '/callback?code=c&state=state-malformed';

    assert.equal(await rawRequest(server.port, path, 'localhost:99999'), 400);
    assert.equal(await rawRequest(server.port, 'http://localhost:99999/callback?code=c&state=state-malformed', `localhost:${server.port}`), 400);
    assert.equal(await rawRequest(server.port, path, 'evil.example'), 400);

    assert.equal(await rawRequest(server.port, path, `localhost:${server.port}`), 200);
    assert.equal((await callback).code, 'c');
    await server.close().catch(() => {});
  });
});

describe('Loopback callback issuer check (RFC 9207)', () => {
  it('rejects a callback whose iss names another issuer, and never returns its code', async () => {
    const server = await startCallbackServer({
      expectedIssuer: 'https://dash.brainmcp.ai/api/auth',
      expectedState: 'state-iss',
      timeoutMs: 5000,
    });
    const callbackPromise = server.waitForCallback();
    const response = await fetch(
      `${server.redirectUri}?code=attacker-code&state=state-iss&iss=${encodeURIComponent('https://evil.example')}`,
    );
    assert.equal(response.status, 400);
    assert.ok((await response.text()).includes('unexpected issuer'));
    const result = await callbackPromise;
    assert.equal(result.code, undefined);
    assert.equal(result.error, 'invalid_issuer');
    await server.close();
  });

  it('accepts a matching iss and a callback without iss', async () => {
    const issuer = 'https://dash.brainmcp.ai/api/auth';
    const matching = await startCallbackServer({ expectedIssuer: issuer, expectedState: 'state-a', timeoutMs: 5000 });
    const matchingResult = matching.waitForCallback();
    const ok = await fetch(`${matching.redirectUri}?code=good-code&state=state-a&iss=${encodeURIComponent(issuer)}`);
    assert.equal(ok.status, 200);
    assert.equal((await matchingResult).code, 'good-code');
    await matching.close();

    const absent = await startCallbackServer({ expectedIssuer: issuer, expectedState: 'state-b', timeoutMs: 5000 });
    const absentResult = absent.waitForCallback();
    const noIss = await fetch(`${absent.redirectUri}?code=plain-code&state=state-b`);
    assert.equal(noIss.status, 200);
    assert.equal((await absentResult).code, 'plain-code');
    await absent.close();
  });
});
