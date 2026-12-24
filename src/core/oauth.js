'use strict';
// Sign-in for desktop apps: system browser + loopback redirect + PKCE.
// Used for Google (client ID + secret) and Microsoft (client ID only, a "public client").

const http = require('node:http');
const crypto = require('node:crypto');
const { withTimeout, CancelledError } = require('./http');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
// Full Drive access is needed to browse existing folders and to see which files are already there.
const SCOPE = 'https://www.googleapis.com/auth/drive';

// Personal Microsoft accounts ("consumers"). Files.Read.All is read only: with it, K2G cannot
// change, add or delete anything in OneDrive, whatever the code does. ".All" lets it also read
// folders that others shared and you added to your OneDrive.
const MS_LOGIN = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const MS_SCOPE = 'offline_access User.Read Files.Read.All';

const PROVIDERS = {
  google: {
    label: 'Google',
    authUrl: AUTH_URL,
    tokenUrl: TOKEN_URL,
    scope: SCOPE,
    host: '127.0.0.1',
    extra: { access_type: 'offline', prompt: 'consent' },
    // Google lets people untick Drive access on the consent screen.
    checkScope: (granted) => granted.split(' ').includes(SCOPE),
  },
  microsoft: {
    label: 'Microsoft',
    authUrl: `${MS_LOGIN}/authorize`,
    tokenUrl: `${MS_LOGIN}/token`,
    scope: MS_SCOPE,
    // Microsoft only ignores the port for "localhost" redirect addresses.
    host: 'localhost',
    extra: { prompt: 'select_account' },
    checkScope: (granted) => /files\.read/i.test(granted) && !/files\.readwrite/i.test(granted),
  },
};

const base64url = (buffer) => buffer.toString('base64url');

const page = (message) =>
  `<!doctype html><meta charset="utf-8"><title>K2G</title><body style="font-family:system-ui;padding:3em"><h2>${message}</h2><p>You can close this tab and go back to K2G.</p>`;

// Listens on 127.0.0.1 and, where possible, on ::1 with the same port, since a browser may
// look up "localhost" either way.
async function listen(host) {
  const servers = [http.createServer()];
  await new Promise((resolve, reject) => {
    servers[0].once('error', reject);
    servers[0].listen(0, '127.0.0.1', resolve);
  });
  const port = servers[0].address().port;
  if (host === 'localhost') {
    const v6 = http.createServer();
    await new Promise((resolve) => {
      v6.once('error', resolve); // no IPv6 here: 127.0.0.1 is enough
      v6.listen(port, '::1', () => {
        servers.push(v6);
        resolve();
      });
    });
  }
  return { servers, redirectUri: `http://${host}:${port}` };
}

/** Returns the refresh token. `provider` is "google" (default) or "microsoft". */
async function signIn({ provider = 'google', clientId, clientSecret, openBrowser, signal, tokenUrl, authUrl, timeoutMs = 300000 }) {
  const settings = PROVIDERS[provider];
  if (!clientId) throw new Error(`Enter the ${provider === 'google' ? 'Google client ID' : 'application (client) ID'} first`);
  if (provider === 'google' && !clientSecret) throw new Error('Enter the Google client ID and client secret first');
  const verifier = base64url(crypto.randomBytes(48));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  const state = base64url(crypto.randomBytes(24));
  const { servers, redirectUri } = await listen(settings.host);

  let timer;
  let onAbort;
  try {
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Sign-in timed out')), timeoutMs);
      onAbort = () => reject(new CancelledError());
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const answer = (request, response) => {
        const url = new URL(request.url, redirectUri);
        // Ignore anything that is not the answer to this sign-in (favicon, stray requests).
        if (url.searchParams.get('state') !== state) {
          response.writeHead(404).end();
          return;
        }
        const granted = url.searchParams.get('code');
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
        response.end(page(granted ? `Signed in to ${settings.label}` : 'Sign-in was not completed'));
        if (granted) resolve(granted);
        else reject(new Error(`${settings.label} sign-in failed: ${url.searchParams.get('error_description') || url.searchParams.get('error') || 'no code'}`));
      };
      for (const server of servers) server.on('request', answer);
      const query = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: settings.scope,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        ...settings.extra,
      });
      Promise.resolve(openBrowser(`${authUrl || settings.authUrl}?${query}`)).catch(reject);
    });

    const response = await fetch(tokenUrl || settings.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
        ...(provider === 'microsoft' ? { scope: settings.scope } : {}),
      }),
      signal: withTimeout(signal, 60000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.refresh_token) {
      throw new Error(`${settings.label} sign-in failed: ${body.error_description || body.error || 'no refresh token returned'}`);
    }
    if (body.scope && !settings.checkScope(body.scope)) {
      throw new Error(provider === 'google'
        ? 'Google Drive access was not ticked on the consent screen. Sign in again and allow it.'
        : 'Microsoft did not grant read-only file access. Check the app registration permissions (Files.Read.All only).');
    }
    return body.refresh_token;
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
  }
}

module.exports = { signIn, SCOPE, TOKEN_URL, MS_SCOPE, MS_TOKEN_URL: `${MS_LOGIN}/token` };
