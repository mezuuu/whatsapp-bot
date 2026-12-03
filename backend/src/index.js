import 'dotenv/config';
import http from 'http';
import path from 'path';
import cors from 'cors';
import express from 'express';
import { Server } from 'socket.io';
import { WhatsAppBotManager } from './bot.js';
import { parseAdminPasswordHash, verifyAdminPassword } from './passwordHash.js';

const PORT = Number(process.env.PORT || 7860);
const encodedAdminPasswordHash = process.env.ADMIN_PASSWORD_HASH;
if (!encodedAdminPasswordHash) {
  throw new Error('ADMIN_PASSWORD_HASH environment variable is required.');
}
const adminPasswordHash = parseAdminPasswordHash(encodedAdminPasswordHash);
const DEFAULT_PACK_NAME = process.env.DEFAULT_PACK_NAME || 'Mezuu Sticker';
const AUTH_DIR = path.resolve(process.cwd(), process.env.AUTH_DIR || './auth_info');
const TMP_DIR = path.resolve(process.cwd(), process.env.TMP_DIR || './tmp');
const CORS_ORIGIN = process.env.CORS_ORIGIN;
if (!CORS_ORIGIN?.trim()) {
  throw new Error('CORS_ORIGIN environment variable is required.');
}

const allowedOrigins =
  CORS_ORIGIN === '*'
    ? '*'
    : CORS_ORIGIN.split(',').map((item) => item.trim()).filter(Boolean);

const app = express();
app.use(cors({ origin: allowedOrigins }));
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ['GET', 'POST']
  }
});

const bot = new WhatsAppBotManager({
  config: {
    authDir: AUTH_DIR,
    tmpDir: TMP_DIR,
    defaultPackName: DEFAULT_PACK_NAME
  },
  io
});

// Socket.IO admin password guard
io.use(async (socket, next) => {
  try {
    const password = socket.handshake.auth?.password;
    if (!(await verifyAdminPassword(password, adminPasswordHash))) {
      return next(new Error('Password admin salah'));
    }
    return next();
  } catch (err) {
    return next(err);
  }
});

io.on('connection', (socket) => {
  socket.emit('wa:state', bot.getState());
  socket.emit('bot:log', {
    message: 'Dashboard terhubung ke server backend.',
    level: 'info',
    timestamp: new Date().toISOString()
  });
});

// REST admin password middleware
async function requireAdminPassword(req, res, next) {
  const provided = req.headers['x-admin-password'];
  try {
    if (!(await verifyAdminPassword(provided, adminPasswordHash))) {
      return res.status(401).json({ error: 'Password admin salah.' });
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

// Public health check for Hugging Face Spaces & uptime monitors
app.get('/', (_req, res) => {
  res.json({
    service: 'whatsapp-sticker-bot-backend',
    status: 'ok',
    whatsapp: bot.getState().status
  });
});

app.get('/health', (_req, res) => {
  res.status(200).send('ok');
});

app.get('/api/whatsapp/status', requireAdminPassword, (_req, res) => {
  res.json(bot.getState());
});

app.post('/api/whatsapp/pairing-code', requireAdminPassword, async (req, res) => {
  try {
    const pairingCode = await bot.requestPairingCode(req.body?.phoneNumber);
    res.json({ pairingCode });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/whatsapp/reconnect', requireAdminPassword, async (_req, res) => {
  try {
    await bot.reconnect();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/whatsapp/logout', requireAdminPassword, async (_req, res) => {
  try {
    await bot.logout();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Backend server listening on http://0.0.0.0:${PORT}`);
  bot.start();
});
