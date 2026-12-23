import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { CryptoKey, JWTVerifyGetKey } from 'jose';
import { verifyIdToken } from '../src/auth.ts';

const PROJECT = 'cumin-test';

describe('verifyIdToken', () => {
  let keys: JWTVerifyGetKey;
  let privateKey: CryptoKey;
  let strangerKey: CryptoKey;

  before(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    strangerKey = (await generateKeyPair('RS256')).privateKey;
    keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), alg: 'RS256' }] });
  });

  function sign(options: { key?: CryptoKey; project?: string; claims?: object; expires?: string } = {}) {
    const project = options.project ?? PROJECT;
    return new SignJWT({ email: 'Mom@Example.com', email_verified: true, name: 'Mom', ...options.claims })
      .setProtectedHeader({ alg: 'RS256' })
      .setSubject('uid-1')
      .setIssuer(`https://securetoken.google.com/${project}`)
      .setAudience(project)
      .setIssuedAt()
      .setExpirationTime(options.expires ?? '1h')
      .sign(options.key ?? privateKey);
  }

  it('returns a lower-cased identity for a valid token', async () => {
    assert.deepEqual(await verifyIdToken(await sign(), PROJECT, keys), {
      email: 'mom@example.com',
      firebaseUid: 'uid-1',
      displayName: 'Mom',
    });
  });

  it('rejects forged, expired, foreign-project, unverified and malformed tokens', async () => {
    const rejected = [
      await sign({ key: strangerKey }),
      await sign({ expires: '-1h' }),
      await sign({ project: 'another-project' }),
      await sign({ claims: { email_verified: false } }),
      'not-a-token',
    ];
    for (const token of rejected) await assert.rejects(verifyIdToken(token, PROJECT, keys));
  });
});
