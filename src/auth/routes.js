import 'dotenv/config';
import { Router } from 'express';
import { randomBytes, createHash } from 'node:crypto';
import db from './db.js';

const router = Router();
const dureeSession = 30 * 60 * 1000; // 30 minutes

const cookieOptions = {
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
  path: '/',
};

// La base conserve une empreinte du token, pas le secret envoyé au navigateur.
function empreinte(token) {
  return createHash('sha256').update(token).digest('hex');
}

// Le bouton Connexion redirige l'utilisateur vers Discord.
router.get('/discord', (req, res) => {
  const state = randomBytes(32).toString('hex');

  // Ce cookie permet de vérifier que le retour correspond à notre demande.
  res.cookie('oauth_state', state, {
    ...cookieOptions,
    maxAge: 5 * 60 * 1000,
  });

  const params = new URLSearchParams({
    client_id: process.env.APP_ID,
    redirect_uri: process.env.DISCORD_REDIRECT_URI,
    response_type: 'code',
    scope: 'identify',
    state,
  });

  res.redirect(`https://discord.com/oauth2/authorize?${params}`);
});

// Discord renvoie ici un code après l'autorisation de l'utilisateur.
router.get('/discord/callback', async (req, res) => {
  const { code, state } = req.query;

  if (
    typeof code !== 'string' ||
    typeof state !== 'string' ||
    !req.cookies.oauth_state ||
    state !== req.cookies.oauth_state
  ) {
    return res.status(400).send('Retour de connexion invalide.');
  }

  res.clearCookie('oauth_state', cookieOptions);

  try {
    // Échanger le code contre un token d'accès à l'API Discord.
    const tokenResponse = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id: process.env.APP_ID,
        client_secret: process.env.DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
        redirect_uri: process.env.DISCORD_REDIRECT_URI,
      }),
    });

    if (!tokenResponse.ok) {
      throw new Error('Échange du code Discord impossible.');
    }

    const discordToken = await tokenResponse.json();

    // Identifier l'utilisateur connecté avec le scope identify.
    const userResponse = await fetch('https://discord.com/api/v10/users/@me', {
      headers: {
        Authorization: `Bearer ${discordToken.access_token}`,
      },
    });

    if (!userResponse.ok) {
      throw new Error('Identification Discord impossible.');
    }

    const utilisateur = await userResponse.json();
    if (typeof utilisateur.id !== 'string' || !utilisateur.id) {
      throw new Error('Identifiant Discord manquant.');
    }

    // Créer notre session d'application, distincte du token Discord.
    const token = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + dureeSession;

    // Remplacer l'ancienne session de ce navigateur sans laisser un état partiel.
    db.transaction(() => {
      if (req.cookies.session) {
        db.prepare('DELETE FROM sessions WHERE tokenHash = ?')
          .run(empreinte(req.cookies.session));
      }
      db.prepare(`
        INSERT INTO sessions (tokenHash, discordId, expiresAt)
        VALUES (?, ?, ?)
      `).run(empreinte(token), utilisateur.id, expiresAt);
    })();

    res.cookie('session', token, {
      ...cookieOptions,
      maxAge: dureeSession,
    });

    res.redirect('/');
  } catch (error) {
    console.error(error.message);
    res.status(500).send('Impossible de se connecter avec Discord.');
  }
});

// Déconnexion : invalider la session en base et retirer le cookie.
router.post('/logout', (req, res) => {
  if (req.cookies.session) {
    db.prepare('DELETE FROM sessions WHERE tokenHash = ?')
      .run(empreinte(req.cookies.session));
  }

  res.clearCookie('session', cookieOptions);
  res.redirect('/');
});

export default router;
