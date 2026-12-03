import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

process.env.SESSIONS_DB_PATH = ':memory:';
const { createServer } = await import('../src/server.js');
const { default: db } = await import('../src/auth/db.js');

test('Discord permet de se connecter et de se déconnecter', async () => {
  const fetchDiscord = async url => {
    if (url.endsWith('/oauth2/token')) {
      return Response.json({ access_token: 'fake-access-token' });
    }
    return Response.json({ id: '123456789', username: 'etudiant' });
  };
  const server = createServer({
    auth: {
      clientId: 'fake-client-id',
      clientSecret: 'fake-client-secret',
      redirectUri: 'http://127.0.0.1:3000/auth/discord/callback',
      fetch: fetchDiscord,
    },
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const login = await fetch(`${base}/auth/discord`, { redirect: 'manual' });
    assert.equal(login.status, 302);
    const state = new URL(login.headers.get('location')).searchParams.get('state');
    const stateCookie = login.headers.getSetCookie()
      .find(value => value.startsWith('oauth_state='))
      .split(';', 1)[0];

    const callback = await fetch(
      `${base}/auth/discord/callback?code=fake-code&state=${state}`,
      { headers: { Cookie: stateCookie }, redirect: 'manual' },
    );
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), '/?login=success');
    const sessionCookie = callback.headers.getSetCookie()
      .find(value => value.startsWith('session='))
      .split(';', 1)[0];

    const session = await fetch(`${base}/auth/me`, { headers: { Cookie: sessionCookie } });
    assert.deepEqual(await session.json(), {
      authenticated: true,
      user: { id: '123456789', username: 'etudiant' },
    });

    const logout = await fetch(`${base}/auth/logout`, {
      method: 'POST',
      headers: { Cookie: sessionCookie },
    });
    assert.equal(logout.status, 204);
    const loggedOut = await fetch(`${base}/auth/me`, { headers: { Cookie: sessionCookie } });
    assert.deepEqual(await loggedOut.json(), { authenticated: false });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('une ancienne session sans nom reste reconnue uniquement avant son expiration', async () => {
  const token = 'session-du-test';
  const tokenHash = createHash('sha256').update(token).digest('hex');
  db.prepare('INSERT INTO sessions (tokenHash, discordId, expiresAt) VALUES (?, ?, ?)')
    .run(tokenHash, '123', Date.now() + 60000);
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const me = () => fetch(`http://127.0.0.1:${server.address().port}/auth/me`, {
    headers: { Cookie: `session=${token}` },
  }).then(response => response.json());
  try {
    assert.deepEqual(await me(), { authenticated: true, user: { id: '123', username: '123' } });
    db.prepare('UPDATE sessions SET expiresAt = ? WHERE tokenHash = ?').run(Date.now(), tokenHash);
    assert.deepEqual(await me(), { authenticated: false });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
