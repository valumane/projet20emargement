import { Router } from 'express';
import { randomBytes, createHash } from 'node:crypto';
import db from './db.js';

const dureeSession = 30 * 60 * 1000;
const empreinte = token => createHash('sha256').update(token).digest('hex');
const ajouterSession = db.prepare(`
  INSERT INTO sessions (tokenHash, discordId, username, expiresAt) VALUES (?, ?, ?, ?)
`);
const supprimerSession = db.prepare('DELETE FROM sessions WHERE tokenHash = ?');
const lireSession = db.prepare(`
  SELECT discordId AS id, COALESCE(username, discordId) AS username
  FROM sessions WHERE tokenHash = ? AND expiresAt > ?
`);

export default function createAuthRoutes(auth = {}) {
  const router = Router();
  const states = new Map();
  const clientId = auth.clientId ?? process.env.APP_ID;
  const clientSecret = auth.clientSecret ?? process.env.DISCORD_CLIENT_SECRET;
  const redirectUri = auth.redirectUri
    ?? process.env.DISCORD_REDIRECT_URI
    ?? `http://${process.env.HOST || '127.0.0.1'}:${process.env.PORT || 3000}/auth/discord/callback`;
  const fetchDiscord = auth.fetch ?? fetch;
  const cookie = {
    httpOnly: true, sameSite: 'lax', path: '/',
    secure: redirectUri.startsWith('https://') || process.env.NODE_ENV === 'production',
  };

  router.get('/discord', (req, res) => {
    if (!clientId || !clientSecret) {
      return res.status(503).send('Ajoutez APP_ID et DISCORD_CLIENT_SECRET dans .env.');
    }

    // Supprimer les anciennes demandes avant d’en démarrer une nouvelle.
    for (const [savedState, expiresAt] of states) {
      if (expiresAt <= Date.now()) states.delete(savedState);
    }
    const state = randomBytes(16).toString('hex');
    states.set(state, Date.now() + 10 * 60 * 1000);
    res.cookie('oauth_state', state, { ...cookie, maxAge: 10 * 60 * 1000 });
    const url = new URL('https://discord.com/oauth2/authorize');
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'identify',
      state,
    }).toString();
    res.redirect(url.toString());
  });

  router.get('/discord/callback', async (req, res) => {
    const state = req.query.state;
    const code = req.query.code;
    const stateCookie = req.cookies.oauth_state;
    const expiresAt = typeof state === 'string' ? states.get(state) : undefined;
    if (typeof state !== 'string' || typeof code !== 'string'
      || !stateCookie || state !== stateCookie || !expiresAt || expiresAt <= Date.now()) {
      return res.redirect('/?login=error');
    }
    // Le state ne peut servir qu’une seule fois.
    states.delete(state);

    res.clearCookie('oauth_state', cookie);
    try {
      // Échanger le code reçu contre un jeton temporaire pour lire le profil Discord.
      const tokenResponse = await fetchDiscord('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
        }),
      });
      if (!tokenResponse.ok) return res.redirect('/?login=error');
      const { access_token: accessToken } = await tokenResponse.json();
      if (typeof accessToken !== 'string') return res.redirect('/?login=error');

      const userResponse = await fetchDiscord('https://discord.com/api/v10/users/@me', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!userResponse.ok) return res.redirect('/?login=error');
      const user = await userResponse.json();
      if (typeof user.id !== 'string' || !/^\d{1,20}$/.test(user.id) || typeof user.username !== 'string') {
        return res.redirect('/?login=error');
      }

      const session = randomBytes(32).toString('hex');
      const username = user.global_name || user.username;
      db.transaction(() => {
        if (req.cookies.session) supprimerSession.run(empreinte(req.cookies.session));
        ajouterSession.run(empreinte(session), user.id, username, Date.now() + dureeSession);
      })();
      res.cookie('session', session, { ...cookie, maxAge: dureeSession });
      res.redirect('/?login=success');
    } catch (error) {
      console.error('Échec de la connexion Discord :', error.message);
      res.redirect('/?login=error');
    }
  });

  router.get('/me', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const token = req.cookies.session;
    const user = token && lireSession.get(empreinte(token), Date.now());
    if (!user) {
      if (token) res.clearCookie('session', cookie);
      return res.json({ authenticated: false });
    }
    res.json({ authenticated: true, user });
  });

  router.post('/logout', (req, res) => {
    if (req.cookies.session) supprimerSession.run(empreinte(req.cookies.session));
    res.clearCookie('session', cookie);
    res.status(204).end();
  });

  return router;
}
