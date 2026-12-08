import crypto from 'node:crypto';
import { getCache, metric } from '@vercel/functions';

const CODE_TTL_SEC = 900;
const SESSION_TTL_SEC = 1800;
const QUICK_MATCH_TTL_SEC = 30;
const QUICK_MATCH_STALE_MS = 7500;
// A player whose client has not polled for this long is treated as gone
// (app killed, phone asleep, network lost) so the rival is not stuck waiting.
const PRESENCE_STALE_MS = 45000;
// Presence and room-TTL refreshes are written at most this often per player.
const PRESENCE_WRITE_EVERY_MS = 4000;
const VALID_CHARACTERS = new Set(['ragnar', 'leonidas', 'aurelius', 'sezar']);
const VALID_MOVES = new Set(['attack', 'focus', 'shield', 'timeout']);

// Local fallback store when tested in plain Node outside Vercel's Runtime Cache
const localStore = new Map();

function getStore() {
  let vercelCache = null;
  try {
    if (process.env.VERCEL) {
      vercelCache = getCache({ namespace: 'blof_duel_v1' });
    }
  } catch (err) {
    console.error('[room] Runtime Cache init fallback:', err);
  }

  return {
    async get(key) {
      if (vercelCache) {
        const val = await vercelCache.get(key);
        return val === undefined ? null : val;
      }
      const entry = localStore.get(key);
      if (!entry) return null;
      if (entry.expiresAt < Date.now()) {
        localStore.delete(key);
        return null;
      }
      return entry.value;
    },
    async set(key, value, ttlSec = SESSION_TTL_SEC, tags = []) {
      if (vercelCache) {
        await vercelCache.set(key, value, {
          ttl: ttlSec,
          tags,
          name: 'duel-room-state',
        });
        return;
      }
      localStore.set(key, {
        value,
        expiresAt: Date.now() + ttlSec * 1000,
      });
    },
    async del(key) {
      if (vercelCache) {
        await vercelCache.delete(key);
        return;
      }
      localStore.delete(key);
    },
  };
}

function corsHeaders() {
  return {
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function jsonResp(payload, status = 200) {
  return Response.json(payload, { status, headers: corsHeaders() });
}

function sanitizeName(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return 'Düellocu';
  return trimmed.slice(0, 18);
}

function sanitizeCharacter(raw, fallback = 'leonidas') {
  return typeof raw === 'string' && VALID_CHARACTERS.has(raw) ? raw : fallback;
}

function sanitizeMove(raw) {
  return typeof raw === 'string' && VALID_MOVES.has(raw) ? raw : 'timeout';
}

function rollMatchSeeds(count = 24) {
  const seeds = [];
  for (let i = 0; i < count; i++) {
    const round = 2 + crypto.randomInt(6); // 2..7 inclusive
    seeds.push([round]);
  }
  return seeds;
}

function buildMatchStart({
  meta,
  guest,
  isHost,
  matchIdx,
  hostCharOverride,
  guestCharOverride,
}) {
  const seeds = Array.isArray(meta.matchSeeds) && meta.matchSeeds.length > 0
    ? meta.matchSeeds
    : [[4]];
  const surpriseRounds = seeds[matchIdx % seeds.length];
  const hostCharId = hostCharOverride || meta.hostCharId;
  const guestCharId = guestCharOverride || guest.guestCharId;
  return {
    code: meta.code,
    isHost,
    perksEnabled: Boolean(meta.perksEnabled),
    surpriseRounds,
    myName: isHost ? meta.hostName : guest.guestName,
    myCharacterId: isHost ? hostCharId : guestCharId,
    rivalName: isHost ? guest.guestName : meta.hostName,
    rivalCharacterId: isHost ? guestCharId : hostCharId,
  };
}

async function allocateRoomCode(store) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const candidate = String(1000 + crypto.randomInt(9000));
    const existing = await store.get(`code:${candidate}`);
    if (!existing) {
      return candidate;
    }
  }
  return String(1000 + crypto.randomInt(9000));
}

function safeMetric(name, value, tags) {
  try {
    metric(name, value, tags);
  } catch (_) {
    // No-op outside Vercel runtime
  }
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders() });
}

export async function GET() {
  return jsonResp({ ok: true, service: 'blof-cloud-duel-room', status: 'ready' });
}

export async function POST(request) {
  const startedAt = performance.now();
  let action = 'unknown';

  try {
    const body = await request.json();
    action = typeof body?.action === 'string' ? body.action : 'unknown';
    const store = getStore();

    if (action === 'create') {
      const hostName = sanitizeName(body.name);
      const hostCharId = sanitizeCharacter(body.characterId, 'leonidas');
      const perksEnabled = body.perksEnabled !== false;
      const code = await allocateRoomCode(store);

      const sid = crypto.randomBytes(8).toString('hex');
      const hostToken = crypto.randomBytes(12).toString('hex');
      const meta = {
        code,
        sid,
        hostToken,
        hostName,
        hostCharId,
        perksEnabled,
        isQuickMatch: false,
        matchSeeds: rollMatchSeeds(24),
        createdAt: Date.now(),
      };

      const tags = [`sid:${sid}`];
      await Promise.all([
        store.set(`code:${code}`, { sid }, CODE_TTL_SEC, tags),
        store.set(`sid:${sid}:meta`, meta, SESSION_TTL_SEC, tags),
      ]);

      safeMetric('duel_room.action', 1, { action: 'create', outcome: 'success' });
      return jsonResp({
        ok: true,
        code,
        sid,
        token: hostToken,
        role: 'host',
        matchIdx: 0,
      });
    }

    if (action === 'quick_match') {
      const playerName = sanitizeName(body.name);
      const charId = sanitizeCharacter(body.characterId, 'leonidas');
      const perksEnabled = body.perksEnabled !== false;
      const clientId = typeof body.clientId === 'string' ? body.clientId.slice(0, 32) : '';

      const waiting = await store.get('mm:waiting');
      if (
        waiting?.sid &&
        (!clientId || waiting.clientId !== clientId) &&
        Date.now() - (waiting.lastSeenAt || 0) < QUICK_MATCH_STALE_MS
      ) {
        const wSid = waiting.sid;
        const [meta, existingGuest, hostLeft] = await Promise.all([
          store.get(`sid:${wSid}:meta`),
          store.get(`sid:${wSid}:guest`),
          store.get(`sid:${wSid}:left:host`),
        ]);

        if (meta && !existingGuest && !hostLeft) {
          const guestToken = crypto.randomBytes(12).toString('hex');
          const guest = {
            guestToken,
            guestName: playerName,
            guestCharId: charId,
            joinedAt: Date.now(),
          };

          await Promise.all([
            store.del('mm:waiting'),
            store.set(`sid:${wSid}:guest`, guest, SESSION_TTL_SEC, [`sid:${wSid}`]),
          ]);

          safeMetric('duel_room.action', 1, { action: 'quick_match', outcome: 'matched' });
          return jsonResp({
            ok: true,
            status: 'matched',
            code: meta.code,
            sid: wSid,
            token: guestToken,
            role: 'guest',
            matchIdx: 0,
            matchStart: buildMatchStart({ meta, guest, isHost: false, matchIdx: 0 }),
          });
        }
      }

      // No active player waiting — create a new room & place in queue
      const code = await allocateRoomCode(store);
      const sid = crypto.randomBytes(8).toString('hex');
      const hostToken = crypto.randomBytes(12).toString('hex');
      const meta = {
        code,
        sid,
        hostToken,
        hostName: playerName,
        hostCharId: charId,
        perksEnabled,
        isQuickMatch: true,
        matchSeeds: rollMatchSeeds(24),
        createdAt: Date.now(),
      };
      const tags = [`sid:${sid}`];
      await Promise.all([
        store.set(`code:${code}`, { sid }, CODE_TTL_SEC, tags),
        store.set(`sid:${sid}:meta`, meta, SESSION_TTL_SEC, tags),
        store.set(
          'mm:waiting',
          { sid, code, clientId, lastSeenAt: Date.now() },
          QUICK_MATCH_TTL_SEC,
          tags,
        ),
      ]);

      safeMetric('duel_room.action', 1, { action: 'quick_match', outcome: 'queued' });
      return jsonResp({
        ok: true,
        status: 'waiting',
        code,
        sid,
        token: hostToken,
        role: 'host',
        matchIdx: 0,
      });
    }

    if (action === 'join') {
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!/^\d{4}$/.test(code)) {
        return jsonResp({ ok: false, error: 'room_not_found' });
      }

      const codeRef = await store.get(`code:${code}`);
      if (!codeRef?.sid) {
        safeMetric('duel_room.action', 1, { action: 'join', outcome: 'not_found' });
        return jsonResp({ ok: false, error: 'room_not_found' });
      }

      const sid = codeRef.sid;
      const [meta, existingGuest, hostLeft] = await Promise.all([
        store.get(`sid:${sid}:meta`),
        store.get(`sid:${sid}:guest`),
        store.get(`sid:${sid}:left:host`),
      ]);

      if (!meta || hostLeft) {
        return jsonResp({ ok: false, error: 'room_not_found' });
      }
      if (existingGuest) {
        safeMetric('duel_room.action', 1, { action: 'join', outcome: 'room_full' });
        return jsonResp({ ok: false, error: 'room_full' });
      }

      const guestToken = crypto.randomBytes(12).toString('hex');
      const guest = {
        guestToken,
        guestName: sanitizeName(body.name),
        guestCharId: sanitizeCharacter(body.characterId, 'ragnar'),
        joinedAt: Date.now(),
      };

      await store.set(`sid:${sid}:guest`, guest, SESSION_TTL_SEC, [`sid:${sid}`]);
      safeMetric('duel_room.action', 1, { action: 'join', outcome: 'success' });

      return jsonResp({
        ok: true,
        code,
        sid,
        token: guestToken,
        role: 'guest',
        matchIdx: 0,
        matchStart: buildMatchStart({ meta, guest, isHost: false, matchIdx: 0 }),
      });
    }

    // Authenticated session actions: poll, lock_move, bluff, rematch, leave
    const sid = typeof body.sid === 'string' ? body.sid.trim() : '';
    const role = body.role === 'host' ? 'host' : body.role === 'guest' ? 'guest' : '';
    const token = typeof body.token === 'string' ? body.token : '';
    if (!sid || !role || !token) {
      return jsonResp({ ok: false, error: 'unauthorized' }, 401);
    }

    const [meta, guest] = await Promise.all([
      store.get(`sid:${sid}:meta`),
      store.get(`sid:${sid}:guest`),
    ]);
    if (!meta) {
      return jsonResp({ ok: false, error: 'room_not_found' }, 404);
    }

    const expectedToken = role === 'host' ? meta.hostToken : guest?.guestToken;
    if (!expectedToken || expectedToken !== token) {
      return jsonResp({ ok: false, error: 'unauthorized' }, 403);
    }

    const rivalRole = role === 'host' ? 'guest' : 'host';
    const tags = [`sid:${sid}`];

    if (action === 'leave') {
      const cleanupOps = [
        store.set(`sid:${sid}:left:${role}`, { left: true, at: Date.now() }, SESSION_TTL_SEC, tags),
        store.del(`code:${meta.code}`),
      ];
      if (meta.isQuickMatch) {
        const waiting = await store.get('mm:waiting');
        if (waiting?.sid === sid) {
          cleanupOps.push(store.del('mm:waiting'));
        }
      }
      await Promise.all(cleanupOps);
      safeMetric('duel_room.action', 1, { action: 'leave', outcome: 'success' });
      return jsonResp({ ok: true });
    }

    const matchIdx = Number.isInteger(body.matchIdx) && body.matchIdx >= 0 ? body.matchIdx : 0;

    if (action === 'lock_move') {
      const round = Number.isInteger(body.round) && body.round >= 1 ? body.round : 1;
      const move = sanitizeMove(body.move);
      const myKey = `sid:${sid}:m:${matchIdx}:r:${round}:${role}`;
      const rivalKey = `sid:${sid}:m:${matchIdx}:r:${round}:${rivalRole}`;

      const [existingMine, rivalEntry] = await Promise.all([
        store.get(myKey),
        store.get(rivalKey),
      ]);

      const finalMyMove = existingMine?.move ?? move;
      const writes = [];
      if (!existingMine) {
        writes.push(store.set(myKey, { move: finalMyMove, at: Date.now() }, SESSION_TTL_SEC, tags));
      }
      if (round === 1 && role === 'host' && !existingMine) {
        // A new match in the series starts: push the room's expiry forward.
        writes.push(store.set(`sid:${sid}:meta`, meta, SESSION_TTL_SEC, tags));
        if (guest) writes.push(store.set(`sid:${sid}:guest`, guest, SESSION_TTL_SEC, tags));
      }
      await Promise.all(writes);

      if (rivalEntry?.move) {
        return jsonResp({
          ok: true,
          roundReveal: {
            round,
            myMove: finalMyMove,
            rivalMove: rivalEntry.move,
          },
        });
      }
      return jsonResp({ ok: true, waitingPeer: true });
    }

    if (action === 'bluff') {
      const seq = Number.isInteger(body.seq) && body.seq >= 1 && body.seq <= 64 ? body.seq : 1;
      const text = typeof body.text === 'string' ? body.text.trim().slice(0, 80) : '';
      if (text) {
        await store.set(
          `sid:${sid}:m:${matchIdx}:bluff:${role}:${seq}`,
          { seq, text, at: Date.now() },
          SESSION_TTL_SEC,
          tags,
        );
      }
      return jsonResp({ ok: true });
    }

    if (action === 'rematch') {
      const fallbackChar = role === 'host' ? meta.hostCharId : (guest?.guestCharId || 'ragnar');
      const chosenCharId = sanitizeCharacter(body.characterId, fallbackChar);
      const myRematchKey = `sid:${sid}:rematch:${matchIdx}:${role}`;
      const rivalRematchKey = `sid:${sid}:rematch:${matchIdx}:${rivalRole}`;
      const myEntry = { ready: true, charId: chosenCharId, at: Date.now() };
      await store.set(myRematchKey, myEntry, SESSION_TTL_SEC, tags);
      const rivalRematch = await store.get(rivalRematchKey);

      if (rivalRematch?.ready && guest) {
        const nextMatchIdx = matchIdx + 1;
        const hostCharOverride = role === 'host' ? myEntry.charId : rivalRematch.charId;
        const guestCharOverride = role === 'guest' ? myEntry.charId : rivalRematch.charId;
        return jsonResp({
          ok: true,
          nextMatch: {
            matchIdx: nextMatchIdx,
            matchStart: buildMatchStart({
              meta,
              guest,
              isHost: role === 'host',
              matchIdx: nextMatchIdx,
              hostCharOverride,
              guestCharOverride,
            }),
          },
        });
      }
      return jsonResp({ ok: true, waitingPeer: true });
    }

    if (action === 'poll') {
      // Keep quick-match host alive in queue while actively polling
      if (role === 'host' && meta.isQuickMatch && !guest) {
        const waiting = await store.get('mm:waiting');
        if (!waiting || waiting.sid === sid) {
          await store.set(
            'mm:waiting',
            { sid, code: meta.code, clientId: waiting?.clientId || '', lastSeenAt: Date.now() },
            QUICK_MATCH_TTL_SEC,
            tags,
          );
        }
      }

      const round = Number.isInteger(body.round) && body.round >= 1 ? body.round : 1;
      const nextPeerBluffSeq =
        Number.isInteger(body.nextPeerBluffSeq) && body.nextPeerBluffSeq >= 1
          ? body.nextPeerBluffSeq
          : 1;

      const pendingRound =
        Number.isInteger(body.pendingRound) && body.pendingRound >= 1 ? body.pendingRound : 0;
      const pendingMove = pendingRound ? sanitizeMove(body.pendingMove) : null;

      const [
        rivalLeft,
        myMoveEntry,
        rivalMoveEntry,
        rivalBluffEntry,
        myRematchEntry,
        rivalRematchEntry,
        mySeen,
        rivalSeen,
        pendingEntry,
      ] = await Promise.all([
        store.get(`sid:${sid}:left:${rivalRole}`),
        store.get(`sid:${sid}:m:${matchIdx}:r:${round}:${role}`),
        store.get(`sid:${sid}:m:${matchIdx}:r:${round}:${rivalRole}`),
        store.get(`sid:${sid}:m:${matchIdx}:bluff:${rivalRole}:${nextPeerBluffSeq}`),
        store.get(`sid:${sid}:rematch:${matchIdx}:${role}`),
        store.get(`sid:${sid}:rematch:${matchIdx}:${rivalRole}`),
        store.get(`sid:${sid}:seen:${role}`),
        store.get(`sid:${sid}:seen:${rivalRole}`),
        pendingRound && pendingRound !== round
          ? store.get(`sid:${sid}:m:${matchIdx}:r:${pendingRound}:${role}`)
          : Promise.resolve(null),
      ]);

      if (rivalLeft?.left) {
        return jsonResp({ ok: true, peerLeft: true });
      }

      const now = Date.now();
      const writes = [];

      // The client re-sends its locked move until the reveal arrives, so a
      // lost lock_move request can't stall the round (first write wins).
      let myMove = myMoveEntry?.move;
      if (pendingMove) {
        const already = pendingRound === round ? myMoveEntry : pendingEntry;
        if (!already?.move) {
          writes.push(
            store.set(
              `sid:${sid}:m:${matchIdx}:r:${pendingRound}:${role}`,
              { move: pendingMove, at: now },
              SESSION_TTL_SEC,
              tags,
            ),
          );
          if (pendingRound === round) myMove = pendingMove;
        }
      }

      // Presence heartbeat (throttled) + keep the invite code alive while the
      // host is still waiting for someone to join.
      if (!mySeen?.at || now - mySeen.at >= PRESENCE_WRITE_EVERY_MS) {
        writes.push(store.set(`sid:${sid}:seen:${role}`, { at: now }, SESSION_TTL_SEC, tags));
        if (role === 'host' && !guest) {
          writes.push(store.set(`code:${meta.code}`, { sid }, CODE_TTL_SEC, tags));
        }
      }

      // Rival silent for too long: end the room for both sides (the left
      // marker lets the rival see it too if it ever comes back).
      if (guest && rivalSeen?.at && now - rivalSeen.at > PRESENCE_STALE_MS) {
        writes.push(
          store.set(`sid:${sid}:left:${role}`, { left: true, at: now, stale: true }, SESSION_TTL_SEC, tags),
        );
        await Promise.all(writes);
        safeMetric('duel_room.action', 1, { action: 'poll', outcome: 'peer_stale' });
        return jsonResp({ ok: true, peerLeft: true });
      }
      await Promise.all(writes);

      const resp = {
        ok: true,
        peerJoined: Boolean(guest),
        peerLeft: false,
        peerLocked: Boolean(rivalMoveEntry?.move),
        peerRematch: Boolean(rivalRematchEntry?.ready),
      };

      if (guest && body.needMatchStart === true) {
        resp.matchStart = buildMatchStart({
          meta,
          guest,
          isHost: role === 'host',
          matchIdx,
        });
      }

      if (myMove && rivalMoveEntry?.move) {
        resp.roundReveal = {
          round,
          myMove,
          rivalMove: rivalMoveEntry.move,
        };
      }

      if (rivalBluffEntry?.text) {
        resp.peerBluff = {
          seq: rivalBluffEntry.seq,
          text: rivalBluffEntry.text,
        };
      }

      if (myRematchEntry?.ready && rivalRematchEntry?.ready && guest) {
        const nextMatchIdx = matchIdx + 1;
        const hostCharOverride = role === 'host' ? myRematchEntry.charId : rivalRematchEntry.charId;
        const guestCharOverride = role === 'guest' ? myRematchEntry.charId : rivalRematchEntry.charId;
        resp.nextMatch = {
          matchIdx: nextMatchIdx,
          matchStart: buildMatchStart({
            meta,
            guest,
            isHost: role === 'host',
            matchIdx: nextMatchIdx,
            hostCharOverride,
            guestCharOverride,
          }),
        };
      }

      return jsonResp(resp);
    }

    return jsonResp({ ok: false, error: 'unknown_action' }, 400);
  } catch (err) {
    console.error('[room] unhandled error:', err);
    safeMetric('duel_room.action', 1, { action, outcome: 'error' });
    return jsonResp({ ok: false, error: 'server_error' }, 500);
  } finally {
    safeMetric('duel_room.duration_ms', performance.now() - startedAt, { action });
  }
}
