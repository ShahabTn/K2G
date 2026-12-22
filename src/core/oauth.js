'use strict';
// Google sign-in for desktop apps: system browser + loopback redirect + PKCE.

const http = require('node:http');
const crypto = require('node:crypto');
const { withTimeout, CancelledError } = require('./http');

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
// Full Drive access is needed to browse existing folders and to see which files are already there.
const SCOPE = 'https://www.googleapis.com/auth/drive';

const base64url = (buffer) => buffer.toString('base64url');

const page = (message) =>
  `<!doctype html><meta charset="utf-8"><title>K2G</title><body style="font-family:system-ui;padding:3em"><h2>${message}</h2><p>You can close this tab and go back to K2G.</p>`;

async function signIn({ clientId, clientSecret, openBrowser, signal, tokenUrl = TOKEN_URL, authUrl = AUTH_URL, timeoutMs = 300000 }) {
  if (!clientId || !clientSecret) throw new Error('Enter the Google client ID and client secret first');
  const verifier = base64url(crypto.randomBytes(48));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  const state = base64url(crypto.randomBytes(24));

  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const redirectUri = `http://127.0.0.1:${server.address().port}`;

  let timer;
  let onAbort;
  try {
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Sign-in timed out')), timeoutMs);
      onAbort = () => reject(new CancelledError());
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      server.on('request', (request, response) => {
        const url = new URL(request.url, redirectUri);
        // Ignore anything that is not the answer to this sign-in (favicon, stray requests).
        if (url.searchParams.get('state') !== state) {
          response.writeHead(404).end();
          return;
        }
        const granted = url.searchParams.get('code');
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
        response.end(page(granted ? 'Signed in to Google Drive' : 'Sign-in was not completed'));
        if (granted) resolve(granted);
        else reject(new Error(`Google sign-in failed: ${url.searchParams.get('error') || 'no code'}`));
      });
      const query = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: SCOPE,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        access_type: 'offline',
        prompt: 'consent',
      });
      Promise.resolve(openBrowser(`${authUrl}?${query}`)).catch(reject);
    });

    const response = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
      }),
      signal: withTimeout(signal, 60000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.refresh_token) {
      throw new Error(`Google sign-in failed: ${body.error_description || body.error || 'no refresh token returned'}`);
    }
    if (body.scope && !body.scope.split(' ').includes(SCOPE)) {
      throw new Error('Google Drive access was not ticked on the consent screen. Sign in again and allow it.');
    }
    return body.refresh_token;
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    server.close();
    server.closeAllConnections();
  }
}

module.exports = { signIn, SCOPE, TOKEN_URL };
