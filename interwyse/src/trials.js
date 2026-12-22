// One free trial per device. A new account gets the trial only if the device
// it is created on has never had one. The app sends a stable identifier of
// the device; the server keeps only a keyed hash of it (never the identifier):
//   iPhone, iPad, Mac   an identifier kept in the Keychain (it survives the
//                       app being deleted), plus Apple DeviceCheck, which
//                       stores a «trial used» bit for the device at Apple
//   Android             Settings.Secure.ANDROID_ID (same after reinstalling;
//                       new only after a factory reset)
//   Windows             the machine GUID
//   web                 an identifier kept in the browser (the weakest: it is
//                       lost by clearing the browser data)
import { createHmac, randomUUID } from 'node:crypto';
import { SignJWT, importPKCS8 } from 'jose';

export const PLATFORMS = ['ios', 'macos', 'android', 'windows', 'web'];
const APPLE = new Set(['ios', 'macos']);

/**
 * Apple DeviceCheck: two bits per device for this developer account, kept by
 * Apple across reinstalls. Bit 0 = the free trial was used on this device.
 * https://developer.apple.com/documentation/devicecheck/accessing-and-modifying-per-device-data
 */
export class DeviceCheck {
  /**
   * @param {object} opts
   * @param {string} opts.teamId      Apple developer team ID
   * @param {string} opts.keyId       ID of the DeviceCheck key
   * @param {string} opts.privateKey  the key (.p8 file contents)
   * @param {boolean} [opts.production]
   * @param {string} [opts.baseUrl]   replaces Apple's address (tests)
   */
  constructor({ teamId, keyId, privateKey, production = true, baseUrl, fetch = globalThis.fetch }) {
    this.teamId = teamId;
    this.keyId = keyId;
    this.privateKey = privateKey;
    this.baseUrl = baseUrl || (production ? 'https://api.devicecheck.apple.com' : 'https://api.development.devicecheck.apple.com');
    this.fetch = fetch;
    this.cached = null;
  }

  async authorization() {
    const now = Date.now();
    if (!this.cached || now - this.cached.at > 40 * 60_000) {
      const key = await importPKCS8(this.privateKey, 'ES256');
      const jwt = await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: this.keyId }).setIssuer(this.teamId).setIssuedAt().sign(key);
      this.cached = { jwt, at: now };
    }
    return `Bearer ${this.cached.jwt}`;
  }

  async call(path, body) {
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: await this.authorization(), 'content-type': 'application/json' },
      body: JSON.stringify({ transaction_id: randomUUID(), timestamp: Date.now(), ...body }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`DeviceCheck ${res.status}: ${text.slice(0, 200)}`);
    return text;
  }

  /** @returns {Promise<{bit0:boolean, bit1:boolean}>} */
  async query(deviceToken) {
    const text = await this.call('/v1/query_two_bits', { device_token: deviceToken });
    if (!text.trim().startsWith('{')) return { bit0: false, bit1: false }; // «Failed to find bit state»: never set
    const data = JSON.parse(text);
    return { bit0: Boolean(data.bit0), bit1: Boolean(data.bit1) };
  }

  async markTrialUsed(deviceToken) {
    await this.call('/v1/update_two_bits', { device_token: deviceToken, bit0: true, bit1: false });
  }
}

export class TrialGuard {
  /**
   * @param {object} opts
   * @param {string} opts.secret  key for the device hashes
   * @param {DeviceCheck|null} [opts.deviceCheck]
   */
  constructor({ secret, deviceCheck = null }) {
    this.secret = secret;
    this.deviceCheck = deviceCheck;
  }

  /** The keyed hash of a device, or null when the app sent nothing usable. */
  fingerprint({ platform, deviceId } = {}) {
    const p = String(platform || '').toLowerCase();
    const id = String(deviceId || '').trim();
    if (!PLATFORMS.includes(p) || id.length < 8 || id.length > 200) return null;
    return createHmac('sha256', this.secret).update(`${p}:${id}`).digest('hex');
  }

  /**
   * Before creating an account: what is known about the device.
   * @returns {Promise<{hash:string|null, platform:string|null, usedAtApple:boolean, token:string|null}>}
   */
  async check(device = {}) {
    const hash = this.fingerprint(device);
    const platform = hash ? String(device.platform).toLowerCase() : null;
    const token = APPLE.has(platform) && typeof device.deviceCheckToken === 'string' ? device.deviceCheckToken : null;
    let usedAtApple = false;
    if (token && this.deviceCheck) {
      try {
        usedAtApple = (await this.deviceCheck.query(token)).bit0;
      } catch (err) {
        console.warn(`[trial] DeviceCheck not available: ${err.message}`); // the hash still applies
      }
    }
    return { hash, platform, usedAtApple, token };
  }

  /**
   * Inside the transaction that creates the account: claims the device's trial.
   * @returns {Promise<{granted:boolean, reason:string|null}>}
   */
  async claim(q, info, userId, now) {
    if (!info.hash) return { granted: false, reason: 'device_unknown' };
    if (info.usedAtApple) return { granted: false, reason: 'device_used' };
    const rows = await q.query(
      'INSERT INTO trial_devices (device_hash, platform, user_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (device_hash) DO NOTHING RETURNING device_hash',
      [info.hash, info.platform, userId, now],
    );
    return rows.length ? { granted: true, reason: null } : { granted: false, reason: 'device_used' };
  }

  /** After the account is created with a trial: Apple remembers it for the device. */
  async remember(info) {
    if (!info.token || !this.deviceCheck) return;
    try {
      await this.deviceCheck.markTrialUsed(info.token);
    } catch (err) {
      console.warn(`[trial] DeviceCheck not updated: ${err.message}`);
    }
  }
}
