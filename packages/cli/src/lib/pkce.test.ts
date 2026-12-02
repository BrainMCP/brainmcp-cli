import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeS256Challenge, generatePkce } from './pkce.js';

describe('PKCE Generation and S256 Challenge (AHI-032)', () => {
  it('matches RFC 7636 Appendix B test vector', () => {
    const rfcVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const expectedChallenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
    const actualChallenge = computeS256Challenge(rfcVerifier);
    assert.equal(actualChallenge, expectedChallenge);
  });

  it('generates compliant random verifier, challenge and state', () => {
    const pair = generatePkce();
    assert.ok(pair.verifier.length >= 43 && pair.verifier.length <= 128);
    assert.equal(pair.method, 'S256');
    assert.ok(pair.challenge.length > 0);
    assert.ok(pair.state.length > 0);
    assert.notEqual(pair.verifier, pair.state);
    // Verifier only contains unreserved URL characters
    assert.match(pair.verifier, /^[A-Za-z0-9\-_~]+$/);
    // Challenge only contains base64url characters without padding
    assert.match(pair.challenge, /^[A-Za-z0-9\-_]+$/);
    assert.ok(!pair.challenge.includes('='));
  });

  it('supports deterministic randomSource injection for testability', () => {
    const mockRandom = (n: number) => Buffer.alloc(n, 0x42);
    const pair1 = generatePkce(mockRandom);
    const pair2 = generatePkce(mockRandom);

    assert.equal(pair1.verifier, pair2.verifier);
    assert.equal(pair1.challenge, pair2.challenge);
    assert.equal(pair1.state, pair2.state);
  });
});
