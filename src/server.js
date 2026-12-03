import 'dotenv/config';
import express from 'express';
import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { stringify } from 'csv-stringify/sync';
import { parse } from 'csv-parse/sync';
import cookieParser from 'cookie-parser';
import authRoutes from './auth/routes.js';

const projectDirectory = join(dirname(fileURLToPath(import.meta.url)), '..');
const publicDirectory = join(projectDirectory, 'public');
const defaultCsvFile = join(projectDirectory, 'data', 'presences.csv');

// Un seul serveur pour le site et l'API du bot.
export function createServer({ csvFile = defaultCsvFile, auth = {} } = {}) {
  const app = express();
  
  app.use(cookieParser());
  app.use('/auth', authRoutes);
  // L’état OAuth évite les connexions forgées ; les sessions restent en mémoire.
  const states = new Map();
  const sessions = new Map();
  const clientId = auth.clientId ?? process.env.APP_ID;
  const clientSecret = auth.clientSecret ?? process.env.DISCORD_CLIENT_SECRET;
  const redirectUri = auth.redirectUri
    ?? process.env.DISCORD_REDIRECT_URI
    ?? `http://${process.env.HOST || '127.0.0.1'}:${process.env.PORT || 3000}/auth/discord/callback`;
  const fetchDiscord = auth.fetch ?? fetch;
  const secureCookie = redirectUri.startsWith('https://') ? '; Secure' : '';

  app.use(express.json());
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });

  app.get('/auth/discord', (req, res) => {
    if (!clientId || !clientSecret) {
      return res.status(503).send('Ajoutez APP_ID et DISCORD_CLIENT_SECRET dans .env.');
    }

    // Supprimer les anciennes demandes avant d’en démarrer une nouvelle.
    for (const [savedState, expiresAt] of states) {
      if (expiresAt <= Date.now()) states.delete(savedState);
    }
    const state = randomBytes(16).toString('hex');
    states.set(state, Date.now() + 10 * 60 * 1000);
    res.set('Set-Cookie', `oauth_state=${state}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600${secureCookie}`);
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

  app.get('/auth/discord/callback', async (req, res) => {
    const state = req.query.state;
    const code = req.query.code;
    const stateCookie = req.headers.cookie?.match(/(?:^|;\s*)oauth_state=([a-f0-9]+)/)?.[1];
    const expiresAt = typeof state === 'string' ? states.get(state) : undefined;
    if (typeof state !== 'string' || typeof code !== 'string'
      || !stateCookie || state !== stateCookie || !expiresAt || expiresAt <= Date.now()) {
      return res.redirect('/?login=error');
    }
    // Le state ne peut servir qu’une seule fois.
    states.delete(state);

    res.set('Set-Cookie', `oauth_state=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookie}`);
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

      const userResponse = await fetchDiscord('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!userResponse.ok) return res.redirect('/?login=error');
      const user = await userResponse.json();
      if (typeof user.id !== 'string' || !/^\d{1,20}$/.test(user.id) || typeof user.username !== 'string') {
        return res.redirect('/?login=error');
      }

      const session = randomBytes(32).toString('hex');
      // Ne garder que l’identité Discord dans la session, jamais le jeton OAuth.
      // Elle expire automatiquement après huit heures.
      sessions.set(session, {
        id: user.id,
        username: typeof user.global_name === 'string' ? user.global_name : user.username,
        expiresAt: Date.now() + 8 * 60 * 60 * 1000,
      });
      res.append('Set-Cookie', `session=${session}; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800${secureCookie}`);
      res.redirect('/?login=success');
    } catch (error) {
      console.error('Échec de la connexion Discord :', error.message);
      res.redirect('/?login=error');
    }
  });

  app.get('/auth/me', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const token = req.headers.cookie?.match(/(?:^|;\s*)session=([a-f0-9]+)/)?.[1];
    const session = token && sessions.get(token);
    // Une session absente ou expirée est traitée comme une déconnexion.
    if (!session || session.expiresAt <= Date.now()) {
      if (token) sessions.delete(token);
      return res.json({ authenticated: false });
    }
    res.json({ authenticated: true, user: { id: session.id, username: session.username } });
  });

  app.post('/auth/logout', (req, res) => {
    const token = req.headers.cookie?.match(/(?:^|;\s*)session=([a-f0-9]+)/)?.[1];
    // Supprimer la session côté serveur puis vider son cookie côté navigateur.
    if (token) sessions.delete(token);
    res.set('Set-Cookie', `session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookie}`);
    res.status(204).end();
  });

  // Le bot récupère les lignes du CSV sous forme de JSON.
  app.get('/api/presences', async (req, res) => {
    try {
      const contenu = await readFile(csvFile, 'utf8');
      const presences = parse(contenu, {
        columns: true,
        skip_empty_lines: true,
      });
      res.set('Cache-Control', 'no-store');
      res.json(presences);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Impossible de lire le fichier.' });
    }
  });

  // Le bot enregistre l'émargement dans le même CSV que celui utilisé par le site.
  app.post('/api/presences', (req, res) => {
    try {
      const { discordId, date, demiJournee, statut, motif = '' } = req.body;
      if (statut === 'absent' && !motif.trim()) {
        return res.status(400).json({ error: 'Un motif est nécessaire pour une absence.' });
      }

      const presences = parse(readFileSync(csvFile, 'utf8'), {
        columns: true,
        skip_empty_lines: true,
      });
      const presence = { discordId, date, demiJournee, statut, motif };

      // Remplacer la ligne si cet étudiant a déjà émargé pour cette demi-journée.
      const index = presences.findIndex(ligne =>
        ligne.discordId === discordId && ligne.date === date && ligne.demiJournee === demiJournee
      );
      if (index === -1) presences.push(presence);
      else presences[index] = presence;

      const contenu = stringify(presences, {
        header: true,
        columns: ['discordId', 'date', 'demiJournee', 'statut', 'motif'],
      });
      const temporaire = `${csvFile}.tmp`;
      writeFileSync(temporaire, contenu);
      renameSync(temporaire, csvFile);
      res.status(index === -1 ? 201 : 200).json(presence);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Impossible d’enregistrer l’émargement.' });
    }
  });

  // Le site charge le fichier CSV directement à cette adresse.
  app.get('/data/presences.csv', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(resolve(csvFile));
  });

  // Servir index.html, site.js, csv.js et les autres fichiers du site.
  app.use(express.static(publicDirectory));

  return createHttpServer(app);
}

// Ne pas démarrer automatiquement lorsque le module est importé dans un test.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  createServer().listen(port, host, () => {
    console.log(`Site et API prêts sur http://${host}:${port}`);
  });
}
