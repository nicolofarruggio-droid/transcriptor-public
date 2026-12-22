// Sign in with Google and Sign in with Apple. The app gets an ID token (a JWT
// signed by Google or Apple) from the system sign-in sheet and sends it here;
// the server checks its signature against the provider's published keys, that
// it was issued for Interwyse (audience), by the right issuer, not expired,
// and (when the app sends one) for this sign-in attempt (nonce).
import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { AuthError } from './auth.js';

export const PROVIDERS = {
  google: {
    name: 'Google',
    jwks: 'https://www.googleapis.com/oauth2/v3/certs',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
  },
  apple: {
    name: 'Apple',
    jwks: 'https://appleid.apple.com/auth/keys',
    issuers: ['https://appleid.apple.com'],
  },
};

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export class SocialSignIn {
  /**
   * @param {object} opts
   * @param {{google?:string[], apple?:string[]}} opts.audiences the app's client IDs:
   *   Google OAuth client IDs (web, iOS, Android); Apple bundle ID and Services ID
   * @param {{google?:string, apple?:string}} [opts.jwksUrls] replaces the providers' key URLs (tests)
   * @param {()=>Date} [opts.clock]
   */
  constructor({ audiences = {}, jwksUrls = {}, clock = () => new Date() }) {
    this.audiences = audiences;
    this.clock = clock;
    this.keys = {};
    for (const [id, p] of Object.entries(PROVIDERS)) {
      this.keys[id] = createRemoteJWKSet(new URL(jwksUrls[id] || p.jwks), { cacheMaxAge: 6 * 3600_000 });
    }
  }

  /**
   * Checks an ID token and returns who it is.
   * @returns {Promise<{subject:string, email:string|null, emailVerified:boolean}>}
   */
  async verify(provider, idToken, nonce) {
    const p = PROVIDERS[provider];
    if (!p) throw new AuthError(400, 'Unknown sign-in method.');
    const audience = (this.audiences[provider] || []).filter(Boolean);
    if (!audience.length) throw new AuthError(503, `Sign in with ${p.name} is not available yet.`);
    if (typeof idToken !== 'string' || idToken.split('.').length !== 3) throw new AuthError(400, `Sign in with ${p.name} failed: try again.`);
    let payload;
    try {
      ({ payload } = await jwtVerify(idToken, this.keys[provider], {
        issuer: p.issuers,
        audience,
        algorithms: ['RS256'],
        currentDate: this.clock(),
        clockTolerance: 60,
      }));
    } catch {
      throw new AuthError(401, `Sign in with ${p.name} failed or expired: try again.`);
    }
    // The app may bind the token to this attempt: Apple stores the SHA-256 of the nonce, Google the nonce itself.
    if (nonce !== undefined && nonce !== null && payload.nonce !== nonce && payload.nonce !== sha256(String(nonce))) {
      throw new AuthError(401, `Sign in with ${p.name} failed: try again.`);
    }
    if (!payload.sub) throw new AuthError(401, `Sign in with ${p.name} failed: try again.`);
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
    // Apple sends it as a string ("true"), Google as a boolean.
    const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
    return { subject: String(payload.sub), email, emailVerified };
  }
}
