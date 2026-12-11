import express from 'express';
import { createServer } from 'http';
import { Server, Socket } from 'socket.io';
import path from 'path';
import crypto from 'crypto';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

/**
 * Relay signaling server.
 *
 * It only introduces devices to each other: room membership, WebRTC offer/answer/ICE
 * relay (scoped to members of the same room), and "nearby device" discovery.
 * File bytes never pass through here. Nothing is persisted; all state is in memory.
 */

// ── Readable room codes: adjective-noun-123  (244 × 247 × 900 ≈ 54M combinations)
// Room codes are made from Sanskrit words found across the Vedas, Upanishads and the Gita:
// a quality or idea, then something from nature, then a number (e.g. satya-ganga-108).
const ADJ = 'satya,dharma,shanti,ananda,karuna,maitri,prema,shraddha,viveka,vidya,jnana,bhakti,tapas,shakti,tejas,ojas,prana,chitta,manas,buddhi,smriti,dhriti,kshama,daya,dana,seva,yajna,mantra,sutra,shloka,raga,tala,nada,bindu,mudra,yoga,dhyana,samadhi,moksha,mukti,sattva,rita,rasa,bhava,kirti,lakshya,sankalpa,abhaya,ahimsa,akshara,amrita,ananta,arjava,asha,atma,bodha,darshana,dhairya,divya,gati,guna,jaya,jyoti,kala,kavya,kriya,kshetra,lila,mangala,marga,medha,mitra,niti,nidhi,nitya,prakasha,prakriti,pratibha,punya,purna,sadhana,sahaja,sakha,samvada,shaurya,shiksha,shubha,shuddhi,siddhi,sneha,spanda,sukha,swara,tattva,tushti,udaya,ujjwala,utsaha,vani,veda,vijaya,vinaya,virya,vrata,yashas,anubhava,chetana,dhyeya,karma,japa,kshanti,mati,nirmala,pavitra,saumya,tejasvi,vairagya'.split(',');
const NOUN = 'agni,vayu,jala,akasha,prithvi,surya,chandra,tara,nakshatra,megha,vidyut,varsha,ganga,yamuna,sindhu,narmada,kaveri,godavari,himalaya,meru,vindhya,kailasa,vana,aranya,kunja,padma,kamala,utpala,ashoka,chandana,tulasi,kadamba,vata,ashvattha,bilva,amra,kesara,mayura,hamsa,kokila,chakora,shuka,garuda,gaja,ashva,simha,harina,matsya,kurma,nadi,sagara,samudra,sarovara,tirtha,giri,shikhara,ushas,sandhya,ratri,ritu,vasanta,grishma,sharad,hemanta,shishira,kshitija,dhruva,rohini,swati,chitra,vishakha,ashvini,kirana,prabha,aruna,indu,soma,mani,ratna,mukta,suvarna,rajata,shankha,veena,venu,mridanga,deepa,dhvaja,ratha,sopana,setu,dvara,nauka,pushpa,phala,parna,mula,bija,ankura,pallava,taru,lata,pavana,sarita,dhara,jharna,parvata,kanana'.split(',');

function generateCode(exists: (c: string) => boolean) {
  for (let i = 0; i < 1000; i++) {
    const a = ADJ[crypto.randomInt(ADJ.length)];
    const n = NOUN[crypto.randomInt(NOUN.length)];
    const code = `${a}-${n}-${crypto.randomInt(100, 1000)}`;
    if (!exists(code)) return code;
  }
  throw new Error('code space exhausted');
}

const normalizeCode = (raw: unknown) =>
  typeof raw === 'string'
    ? raw.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/[^a-z0-9-]/g, '').slice(0, 48)
    : '';

const cleanName = (raw: unknown) =>
  typeof raw === 'string' && raw.trim() ? raw.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40) : 'Unknown device';

const cleanSession = (raw: unknown) => (typeof raw === 'string' && /^[A-Za-z0-9_-]{4,40}$/.test(raw) ? raw : undefined);
const cleanClientId = (raw: unknown) =>
  typeof raw === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(raw) ? raw : crypto.randomUUID();

// ── Small sliding-window limiter keyed by IP (state is in memory and pruned)
class Limiter {
  private hits = new Map<string, number[]>();
  constructor(private max: number, private windowMs: number) {
    setInterval(() => this.prune(), 60_000).unref();
  }
  hit(key: string) {
    const now = Date.now();
    const list = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs);
    list.push(now);
    this.hits.set(key, list);
    return list.length <= this.max;
  }
  blocked(key: string) {
    const now = Date.now();
    return (this.hits.get(key) || []).filter((t) => now - t < this.windowMs).length >= this.max;
  }
  private prune() {
    const now = Date.now();
    for (const [k, v] of this.hits) {
      const keep = v.filter((t) => now - t < this.windowMs);
      if (keep.length) this.hits.set(k, keep); else this.hits.delete(k);
    }
  }
}

// scrypt runs on the thread pool, so a burst of password checks never stalls everyone's signaling.
const scryptAsync = (pw: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) => crypto.scrypt(pw, salt, 32, (err, key) => (err ? reject(err) : resolve(key))));
async function hashPassword(pw: string) {
  const salt = crypto.randomBytes(16);
  return { salt, hash: await scryptAsync(pw, salt) };
}
async function checkPassword(pw: string, rec: { salt: Buffer; hash: Buffer }) {
  return crypto.timingSafeEqual(await scryptAsync(pw, rec.salt), rec.hash);
}

/** Expand a (possibly compressed) IPv6 address into its eight hextets. */
function expandV6(addr: string): string[] {
  const [h, t] = addr.split('%')[0].split('::');
  const head = h ? h.split(':') : [];
  const tail = t === undefined ? [] : t ? t.split(':') : [];
  const fill = t === undefined ? 0 : Math.max(0, 8 - head.length - tail.length);
  return [...head, ...Array(fill).fill('0'), ...tail].map((x) => (parseInt(x || '0', 16) || 0).toString(16));
}

interface Member { clientId: string; name: string; session?: string }
interface Room {
  hostId: string;
  members: Map<string, Member>; // socketId -> member
  createdAt: number;
  password?: { salt: Buffer; hash: Buffer };
  /** Devices that dropped off without leaving; they may come back to the same room. */
  away?: Set<string>;
  /** When the room last became empty because a device dropped off. */
  emptySince?: number;
}

/** An empty room is kept this long after its last device drops off, so it can reconnect. */
const EMPTY_ROOM_GRACE_MS = 5 * 60_000;

async function startServer() {
  const app = express();
  const isProd = process.env.NODE_ENV === 'production';

  // Behind a hosting proxy (Render, Fly, Nginx…) the real client IP is in X-Forwarded-For.
  // Without this every visitor shares the proxy's IP and the rate limits lock everyone out.
  const trustProxy = process.env.TRUST_PROXY ?? (isProd ? '1' : '0');
  app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy === 'true');

  const backendOrigins = process.env.ALLOWED_ORIGINS?.split(',').map((s) => s.trim()).filter(Boolean) ?? [];
  app.use(helmet({
    contentSecurityPolicy: isProd ? {
      useDefaults: true,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:', 'blob:'],
        'media-src': ["'self'", 'blob:'],
        'font-src': ["'self'", 'data:'],
        'connect-src': ["'self'", 'wss:', 'ws:', ...backendOrigins],
        'worker-src': ["'self'", 'blob:'],
        'manifest-src': ["'self'"],
        'object-src': ["'none'"],
        'frame-ancestors': ["'none'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"],
      },
    } : false,
  }));

  // Only the small JSON API is rate limited — static assets must never be blocked.
  app.use('/api', rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false }));

  app.get('/healthz', (_req, res) => res.type('text').send('ok'));

  // Short-lived TURN credentials (coturn "use-auth-secret"), so no static secret ships to browsers.
  app.get('/api/turn', (_req, res) => {
    // Readable cross-origin: Relay embedded in other apps (e.g. an MCP App frame, origin "null") needs it too.
    res.set('Access-Control-Allow-Origin', '*');
    const secret = process.env.TURN_SECRET;
    const urls = process.env.TURN_URLS?.split(',').map((s) => s.trim()).filter(Boolean);
    if (!secret || !urls?.length) return res.json({ iceServers: [] });
    const username = `${Math.floor(Date.now() / 1000) + 6 * 3600}:relay`;
    const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
    res.set('Cache-Control', 'no-store').json({ iceServers: [{ urls, username, credential }] });
  });

  const httpServer = createServer(app);
  const io = new Server(httpServer, {
    pingTimeout: 12_000,
    pingInterval: 10_000,
    maxHttpBufferSize: 256 * 1024,
    cors: { origin: backendOrigins.length ? backendOrigins : (isProd ? false : '*'), methods: ['GET', 'POST'] },
  });

  const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3000;
  const rooms = new Map<string, Room>();
  const socketRoom = new Map<string, string>();

  // nearby discovery: devices behind the same public network (same IPv4 / IPv6 /64)
  const nearby = new Map<string, Map<string, { name: string; kind: string; deviceId?: string }>>(); // group -> socketId -> info
  const socketGroup = new Map<string, string>();

  const connLimit = new Limiter(240, 60_000);         // new sockets per IP per minute (offices, schools and mobile carriers share one IP)
  const joinFailLimit = new Limiter(30, 10 * 60_000); // wrong codes/passwords per IP per 10 min (mobile networks share IPs)
  const inviteLimit = new Limiter(10, 60_000);

  const ipOf = (socket: Socket) => {
    const xff = socket.handshake.headers['x-forwarded-for'];
    if (app.get('trust proxy') && typeof xff === 'string' && xff) {
      const hops = xff.split(',').map((s) => s.trim());
      const n = Number(app.get('trust proxy')) || 1;
      return hops[Math.max(0, hops.length - n)] || socket.handshake.address;
    }
    return socket.handshake.address;
  };
  const groupOf = (ip: string) => {
    const v4 = ip.replace(/^::ffff:/i, '');
    // IPv6: the first four hextets (the /64) — expanded first, since "2001:db8::1" is shorthand
    const key = v4.includes(':') ? expandV6(v4).slice(0, 4).join(':') : v4;
    // hashed so the group key never stores a raw IP
    return crypto.createHash('sha256').update('relay-nearby:' + key).digest('base64url').slice(0, 16);
  };

  setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      if (!room.members.size && room.emptySince && now - room.emptySince > EMPTY_ROOM_GRACE_MS) { rooms.delete(code); continue; }
      if (now - room.createdAt > 24 * 3600_000) {
        io.to(code).emit('room_error', { code: 'EXPIRED', message: 'Room has expired.' });
        io.in(code).socketsLeave(code);
        for (const sid of room.members.keys()) socketRoom.delete(sid);
        rooms.delete(code);
      }
    }
  }, 60_000).unref();

  const broadcastNearby = (group: string) => {
    const members = nearby.get(group);
    if (!members) return;
    // One entry per device: a reconnect or a second tab of the same browser must not show up as another device,
    // and a device never sees itself. (deviceId is stable per browser; clientId is per tab.)
    const latest = new Map<string, string>();
    for (const [id, m] of members) if (m.deviceId) latest.set(m.deviceId, id);
    for (const [sid, me] of members) {
      const list = [...members]
        .filter(([id, m]) => id !== sid && !(me.deviceId && m.deviceId === me.deviceId) && (!m.deviceId || latest.get(m.deviceId) === id))
        .map(([id, m]) => ({ id, name: m.name, kind: m.kind }));
      io.to(sid).emit('nearby_list', list);
    }
  };
  const leaveNearby = (socket: Socket) => {
    const group = socketGroup.get(socket.id);
    if (!group) return;
    socketGroup.delete(socket.id);
    const members = nearby.get(group);
    members?.delete(socket.id);
    if (members && !members.size) nearby.delete(group);
    broadcastNearby(group);
  };

  io.on('connection', (socket) => {
    const ip = ipOf(socket);
    if (!connLimit.hit(ip)) {
      socket.emit('room_error', { code: 'RATE_LIMIT', message: 'Too many connections. Try again in a minute.' });
      socket.disconnect(true);
      return;
    }

    let clientId = cleanClientId(socket.handshake.auth?.clientId);

    // Room-changing events are cheap to send and some do real work (password hashing): cap them per socket.
    let ctlCount = 0, ctlReset = Date.now() + 60_000;
    const ctlAllowed = () => {
      const now = Date.now();
      if (now > ctlReset) { ctlCount = 0; ctlReset = now + 60_000; }
      if (++ctlCount <= 60) return true;
      socket.emit('room_error', { code: 'RATE_LIMIT', message: 'Too many requests. Slow down.' });
      return false;
    };

    const leaveRoom = (explicit: boolean) => {
      const code = socketRoom.get(socket.id);
      if (!code) return;
      socketRoom.delete(socket.id);
      socket.leave(code);
      const room = rooms.get(code);
      if (!room) return;
      room.members.delete(socket.id);
      socket.to(code).emit('peer_left', { peerId: socket.id, clientId, explicit });
      if (!explicit && clientId) (room.away ||= new Set()).add(clientId);
      if (!room.members.size) {
        // A dropped connection (sleep, network blip, a reloaded embed) keeps the room for a while.
        if (explicit) rooms.delete(code);
        else room.emptySince = Date.now();
      } else if (room.hostId === socket.id) room.hostId = room.members.keys().next().value!;
    };

    const enter = (code: string, room: Room, name: string, session?: string) => {
      // Same browser tab reconnecting with a new socket: drop its stale entry.
      for (const [sid, m] of room.members) {
        if (m.clientId === clientId && sid !== socket.id) {
          room.members.delete(sid);
          socketRoom.delete(sid);
          if (room.hostId === sid) room.hostId = socket.id;
        }
      }
      // A host that dropped and came back to an empty room is the host again.
      if (!room.members.has(room.hostId)) room.hostId = socket.id;
      room.members.set(socket.id, { clientId, name, session });
      room.emptySince = undefined;
      room.away?.delete(clientId);
      socketRoom.set(socket.id, code);
      socket.join(code);
    };

    socket.on('create_room', (data: unknown) => {
      if (!ctlAllowed()) return;
      const d = (typeof data === 'object' && data) ? data as any : { deviceName: data };
      const name = cleanName(d.deviceName);
      leaveRoom(true);
      const code = generateCode((c) => rooms.has(c));
      const room: Room = { hostId: socket.id, members: new Map(), createdAt: Date.now() };
      rooms.set(code, room);
      enter(code, room, name, cleanSession(d.session));
      socket.emit('room_created', { roomCode: code });
    });

    socket.on('set_room_password', async (data: unknown) => {
      if (!ctlAllowed()) return;
      const code = socketRoom.get(socket.id);
      const room = code ? rooms.get(code) : undefined;
      if (!room || room.hostId !== socket.id) return;
      const pw = typeof (data as any)?.password === 'string' ? (data as any).password : '';
      const next = pw ? await hashPassword(pw.slice(0, 128)) : undefined;
      if (rooms.get(code!) !== room || room.hostId !== socket.id) return; // changed while hashing
      room.password = next;
      socket.emit('room_password_set', { enabled: !!room.password });
    });

    socket.on('join_room', async (data: unknown) => {
      if (!ctlAllowed()) return;
      const d = (typeof data === 'object' && data) ? data as any : { code: data };
      const code = normalizeCode(d.code);
      const name = cleanName(d.deviceName);
      const session = cleanSession(d.session);

      if (socketRoom.get(socket.id) === code) return; // already in it
      if (joinFailLimit.blocked(ip)) {
        socket.emit('room_error', { code: 'RATE_LIMIT', message: 'Too many failed attempts. Wait a few minutes.' });
        return;
      }
      const room = rooms.get(code);
      if (!room) {
        joinFailLimit.hit(ip);
        socket.emit('room_error', { code: 'NOT_FOUND', message: 'Invalid room code.' });
        return;
      }
      const isRejoin = [...room.members.values()].some((m) => m.clientId === clientId) || !!room.away?.has(clientId);
      if (room.password && !isRejoin) {
        const pw = typeof d.password === 'string' ? d.password : '';
        if (!pw) {
          socket.emit('room_error', { code: 'PASSWORD_REQUIRED', message: 'This room is password protected.' });
          return;
        }
        const ok = await checkPassword(pw.slice(0, 128), room.password).catch(() => false);
        if (!ok) {
          joinFailLimit.hit(ip);
          socket.emit('room_error', { code: 'BAD_PASSWORD', message: 'Wrong password.' });
          return;
        }
        // The room may have closed, or this socket gone, while the password was being checked.
        if (!socket.connected) return;
        if (rooms.get(code) !== room) { socket.emit('room_error', { code: 'NOT_FOUND', message: 'Invalid room code.' }); return; }
      }
      if (room.members.size >= 10 && !isRejoin) {
        socket.emit('room_error', { code: 'FULL', message: 'Room is full (max 10 devices).' });
        return;
      }

      leaveRoom(true);
      enter(code, room, name, session);
      const peers = [...room.members].map(([id, m]) => ({ id, clientId: m.clientId, deviceName: m.name, session: m.session }));
      socket.emit('room_joined', { roomCode: code, peers, isHost: room.hostId === socket.id });
      socket.to(code).emit('peer_joined', { peerId: socket.id, clientId, peerDeviceName: name, session });
    });

    socket.on('leave_room', () => leaveRoom(true));

    // WebRTC signaling — only between members of the same room.
    socket.on('signal', (data: unknown) => {
      if (!data || typeof data !== 'object') return;
      const { to, signal } = data as any;
      if (typeof to !== 'string' || !signal || typeof signal !== 'object') return;
      const code = socketRoom.get(socket.id);
      if (!code || socketRoom.get(to) !== code) return;
      if (JSON.stringify(signal).length > 64 * 1024) return;
      io.to(to).emit('signal', { from: socket.id, fromClient: clientId, signal });
    });

    // ── Nearby devices
    socket.on('nearby_register', (data: unknown) => {
      const d = (data && typeof data === 'object') ? data as any : {};
      leaveNearby(socket);
      const group = groupOf(ip);
      socketGroup.set(socket.id, group);
      if (!nearby.has(group)) nearby.set(group, new Map());
      const members = nearby.get(group)!;
      if (members.size >= 50) { socketGroup.delete(socket.id); return; }
      members.set(socket.id, { name: cleanName(d.name), kind: ['phone', 'tablet', 'laptop', 'desktop'].includes(d.kind) ? d.kind : 'desktop', deviceId: cleanClientId(d.deviceId) || clientId });
      broadcastNearby(group);
    });
    socket.on('nearby_unregister', () => leaveNearby(socket));
    // Signaling for the "is this device really on my network?" test. Relayed only inside a nearby group.
    let probeCount = 0, probeReset = 0;
    socket.on('nearby_probe', (data: unknown) => {
      const d = (data && typeof data === 'object') ? data as any : {};
      const group = socketGroup.get(socket.id);
      if (!group || typeof d.to !== 'string' || socketGroup.get(d.to) !== group || d.data == null) return;
      const now = Date.now();
      if (now > probeReset) { probeCount = 0; probeReset = now + 60_000; }
      if (++probeCount > 600) return;
      if (JSON.stringify(d.data).length > 8192) return;
      io.to(d.to).emit('nearby_probe', { from: socket.id, data: d.data });
    });
    socket.on('nearby_invite', (data: unknown) => {
      const d = (data && typeof data === 'object') ? data as any : {};
      const group = socketGroup.get(socket.id);
      if (!group || typeof d.to !== 'string' || socketGroup.get(d.to) !== group) return;
      if (!inviteLimit.hit(ip)) return;
      const code = socketRoom.get(socket.id);
      if (!code || normalizeCode(d.roomCode) !== code) return; // can only invite into your own room
      const me = nearby.get(group)?.get(socket.id);
      io.to(d.to).emit('nearby_invited', { from: socket.id, name: me?.name || 'A nearby device', roomCode: code });
    });
    socket.on('nearby_decline', (data: unknown) => {
      const to = (data as any)?.to;
      if (typeof to === 'string' && socketGroup.get(to) === socketGroup.get(socket.id)) io.to(to).emit('nearby_declined', { from: socket.id });
    });

    socket.on('disconnect', () => {
      leaveRoom(false);
      leaveNearby(socket);
    });
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath, {
      setHeaders(res, file) {
        if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
        else if (/[\\/]assets[\\/]/.test(file)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }));
    // Anything else gets the client, which handles ?code= links.
    app.use((_req, res) => res.sendFile(path.join(distPath, 'index.html')));
  }

  const shutdown = () => {
    // io.close() also closes the HTTP server, and ends open sockets so a deploy isn't held up for 10 s.
    io.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  httpServer.listen(PORT, '0.0.0.0', () => console.log(`Relay server on :${PORT}`));
}

startServer();
