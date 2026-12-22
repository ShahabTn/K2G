'use strict';
// Settings file in the app's private folder. Secrets are encrypted with the
// operating system's keystore (macOS Keychain, Windows DPAPI).

const fs = require('node:fs');
const path = require('node:path');

class Store {
  constructor(directory, safeStorage, { allowPlain = false } = {}) {
    this.file = path.join(directory, 'settings.json');
    this.safeStorage = safeStorage;
    this.allowPlain = allowPlain;
    try {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      this.data = {};
    }
  }

  get(name) {
    return this.data[name];
  }

  set(name, value) {
    if (value === undefined) delete this.data[name];
    else this.data[name] = value;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  seal(text) {
    if (this.safeStorage.isEncryptionAvailable()) return `v1:${this.safeStorage.encryptString(text).toString('base64')}`;
    if (this.allowPlain) return `plain:${Buffer.from(text).toString('base64')}`;
    throw new Error('This computer cannot encrypt the token, so it was not saved');
  }

  open(sealed) {
    if (!sealed) return '';
    const [kind, value] = sealed.split(':');
    try {
      if (kind === 'v1') return this.safeStorage.decryptString(Buffer.from(value, 'base64'));
      if (kind === 'plain' && this.allowPlain) return Buffer.from(value, 'base64').toString();
    } catch {
      // Unreadable (for example settings copied from another computer): ask to connect again.
    }
    return '';
  }
}

module.exports = { Store };
