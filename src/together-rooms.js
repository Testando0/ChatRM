// together-rooms.js — Salas "Ouvir juntos" do RedMusic.
//
// Módulo puro, sem dependências (Node ESM). Não conhece Express, `ws`, banco
// nem autenticação: o servidor (chatrm) entrega o socket já autenticado e a
// identidade { userId, displayName }; aqui só vive a lógica das salas em
// memória. Copiar este arquivo para `src/together-rooms.js` do chatrm —
// ver INTEGRAÇÃO.md.
//
// Protocolo (JSON sobre o websocket existente /v1/ws?token=):
//
//   Cliente -> servidor
//     { type: 'together_create', name }
//     { type: 'together_join',   code, name }
//     { type: 'together_state',  state: { trackId, title, artist,
//            thumbnailUrl, durationMs, positionMs, isPlaying, queue? } }
//            (só o host; queue = lista de faixas no mesmo formato, sem
//             positionMs/isPlaying)
//     { type: 'together_leave' }
//     { type: 'together_ping',   clientTime }
//
//   Servidor -> cliente
//     { type: 'together_created',  code, room, serverTime }
//     { type: 'together_joined',   room, state, serverTime }
//            state = estado atual já com a posição ajustada pelo tempo
//            decorrido (se tocando), ou null se o host ainda não mandou nada
//     { type: 'together_presence', participants }
//     { type: 'together_state',    state, serverTime }   (só convidados)
//     { type: 'together_closed',   reason: 'host_left', code }
//     { type: 'together_error',    error: '<código interno>' }
//     { type: 'together_pong',     clientTime, serverTime }
//
//   room         = { code, hostId, createdAt, maxRoomSize, participants }
//   participants = [{ userId, name, isHost, joinedAt }] (host primeiro)
//   error        = 'room_not_found' | 'room_full' | 'not_host' |
//                  'not_in_room' | 'invalid_code' | 'invalid_state' |
//                  'invalid_message' | 'unknown_type' | 'code_unavailable'
//                  São códigos internos: o app traduz para mensagem genérica
//                  em pt-BR, nunca mostra o código ao usuário.
//
// Regras:
//   - Código de 6 dígitos, único entre as salas vivas.
//   - O host é a autoridade: só ele manda together_state. Convidado que
//     tenta recebe together_error/not_host e nada é repassado.
//   - Uma sala por socket: criar/entrar em outra sai da anterior (se era
//     host, a sala anterior fecha e os convidados recebem together_closed).
//     Entrada recusada (código errado / sala cheia) NÃO tira o socket da
//     sala atual.
//   - Host sai (together_leave ou socket fecha) => sala fecha, convidados
//     recebem together_closed/host_left. Convidado sai => só presença.
//   - Sala cheia: maxRoomSize participantes (padrão 20, host incluído).
//   - Rate limit de estado: no máximo 1 broadcast a cada
//     stateBroadcastMinIntervalMs (padrão 200 ms) por sala. Troca de faixa,
//     play/pause e salto de posição (seek > 2 s em relação ao esperado)
//     furam o limite e vão na hora. Broadcast segurado não se perde: o
//     estado mais recente fica guardado e é enviado quando a janela abre
//     (trailing). Recomendação ao app: mandar estado nos eventos
//     (play/pause/seek/troca de faixa) e um heartbeat a cada 2–5 s.
//   - Sincronia: o convidado estima o relógio do servidor com
//     together_ping/pong e extrapola positionMs a partir de serverTime
//     enquanto isPlaying. O servidor não corrige relógio de ninguém.
//
// Salas vivem só na memória do processo: reinício do serviço fecha todas e
// não há compartilhamento entre instâncias (ok para instância única).

export const TOGETHER_LIMITS = Object.freeze({
  nameMaxLength: 80,
  userIdMaxLength: 128,
  trackIdMaxLength: 128,
  titleMaxLength: 200,
  artistMaxLength: 200,
  thumbnailUrlMaxLength: 2048,
  queueMaxLength: 100,
  maxDurationMs: 24 * 60 * 60 * 1000,
  seekBypassMs: 2000,
});

const DEFAULT_MAX_ROOM_SIZE = 20;
const DEFAULT_STATE_BROADCAST_MIN_INTERVAL_MS = 200;
const MAX_CODE_ATTEMPTS = 100;

// ---------------------------------------------------------------------------
// Sanitização
// ---------------------------------------------------------------------------

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return '';
  // Remove caracteres de controle (inclui \n, \t) e apara as pontas.
  return value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, maxLength);
}

function cleanName(value, fallback) {
  return cleanText(value, TOGETHER_LIMITS.nameMaxLength)
    || cleanText(fallback, TOGETHER_LIMITS.nameMaxLength)
    || 'Participante';
}

function cleanUserId(value) {
  const userId = cleanText(
    typeof value === 'number' ? String(value) : value,
    TOGETHER_LIMITS.userIdMaxLength,
  );
  return userId || null;
}

function cleanCode(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return String(value).padStart(6, '0');
  }
  if (typeof value !== 'string') return null;
  // Aceita o código como a pessoa digita: "123 456", "123-456".
  const digits = value.replace(/[\s-]/g, '');
  return /^\d{6}$/.test(digits) ? digits : null;
}

function cleanThumbnailUrl(value) {
  const url = cleanText(value, TOGETHER_LIMITS.thumbnailUrlMaxLength);
  if (!url) return '';
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? url : '';
  } catch {
    return '';
  }
}

function cleanMs(value, max) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(Math.round(number), max);
}

function cleanTrack(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const trackId = cleanText(raw.trackId, TOGETHER_LIMITS.trackIdMaxLength);
  // trackId é o único campo obrigatório; sem ele a faixa não existe.
  if (!trackId || /\s/.test(trackId)) return null;
  return {
    trackId,
    title: cleanText(raw.title, TOGETHER_LIMITS.titleMaxLength),
    artist: cleanText(raw.artist, TOGETHER_LIMITS.artistMaxLength),
    thumbnailUrl: cleanThumbnailUrl(raw.thumbnailUrl),
    durationMs: cleanMs(raw.durationMs, TOGETHER_LIMITS.maxDurationMs),
  };
}

function cleanState(raw) {
  const track = cleanTrack(raw);
  if (!track) return null;
  const positionCap = track.durationMs > 0
    ? track.durationMs
    : TOGETHER_LIMITS.maxDurationMs;
  const state = {
    ...track,
    positionMs: cleanMs(raw.positionMs, positionCap),
    isPlaying: raw.isPlaying === true,
  };
  if (Array.isArray(raw.queue)) {
    state.queue = raw.queue
      .slice(0, TOGETHER_LIMITS.queueMaxLength)
      .map(cleanTrack)
      .filter(Boolean);
  }
  return state;
}

// Código padrão: 6 dígitos com fonte criptográfica quando disponível.
function defaultRandomCode() {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject?.getRandomValues) {
    const buffer = new Uint32Array(1);
    // Rejection sampling para não enviesar os primeiros códigos.
    do {
      cryptoObject.getRandomValues(buffer);
    } while (buffer[0] >= 4294000000);
    return String(buffer[0] % 1000000).padStart(6, '0');
  }
  return String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
}

function defaultSend(socket, payload) {
  if (!socket || typeof socket.send !== 'function') return;
  // ws: readyState 1 === OPEN. Socket falso/sem readyState: tenta enviar.
  if (socket.readyState !== undefined && socket.readyState !== 1) return;
  socket.send(JSON.stringify(payload));
}

// ---------------------------------------------------------------------------
// Fábrica
// ---------------------------------------------------------------------------

/**
 * @param {object} [options]
 * @param {() => number} [options.now] relógio em ms (testes injetam o falso)
 * @param {() => (string|number)} [options.randomCode] gerador de código
 * @param {number} [options.maxRoomSize] participantes por sala (padrão 20)
 * @param {(socket: any, payload: object) => void} [options.send]
 *        como entregar um payload a um socket (padrão: socket.send(JSON))
 * @param {number} [options.stateBroadcastMinIntervalMs] rate limit (200)
 * @param {(fn: Function, ms: number) => any} [options.setTimer]
 * @param {(handle: any) => void} [options.clearTimer]
 */
export function createTogetherRooms(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const randomCode = typeof options.randomCode === 'function'
    ? options.randomCode
    : defaultRandomCode;
  const send = typeof options.send === 'function' ? options.send : defaultSend;
  const maxRoomSize = Number.isInteger(options.maxRoomSize) && options.maxRoomSize >= 1
    ? options.maxRoomSize
    : DEFAULT_MAX_ROOM_SIZE;
  const minBroadcastIntervalMs = Number.isFinite(options.stateBroadcastMinIntervalMs)
    && options.stateBroadcastMinIntervalMs >= 0
    ? options.stateBroadcastMinIntervalMs
    : DEFAULT_STATE_BROADCAST_MIN_INTERVAL_MS;
  const setTimer = typeof options.setTimer === 'function'
    ? options.setTimer
    : (fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle?.unref?.();
        return handle;
      };
  const clearTimer = typeof options.clearTimer === 'function'
    ? options.clearTimer
    : (handle) => clearTimeout(handle);

  const rooms = new Map(); // code -> room
  const membershipBySocket = new Map(); // socket -> { room, participant }

  function safeSend(socket, payload) {
    try {
      send(socket, payload);
    } catch {
      // Socket morto no meio do broadcast não pode derrubar os outros.
    }
  }

  function sendError(socket, error) {
    safeSend(socket, { type: 'together_error', error });
  }

  function participantsJson(room) {
    return [...room.participants.values()].map((participant) => ({
      userId: participant.userId,
      name: participant.name,
      isHost: participant.socket === room.hostSocket,
      joinedAt: participant.joinedAt,
    }));
  }

  function roomJson(room) {
    const host = room.participants.get(room.hostSocket);
    return {
      code: room.code,
      hostId: host?.userId ?? null,
      createdAt: room.createdAt,
      maxRoomSize,
      participants: participantsJson(room),
    };
  }

  // Estado com a posição avançada até `at` (se tocando), sem mutar o guardado.
  function stateAt(room, at) {
    if (!room.state) return null;
    const state = { ...room.state };
    if (state.queue) state.queue = state.queue.map((track) => ({ ...track }));
    if (state.isPlaying && room.stateUpdatedAt !== null) {
      const elapsed = Math.max(0, at - room.stateUpdatedAt);
      state.positionMs += elapsed;
      if (state.durationMs > 0) {
        state.positionMs = Math.min(state.positionMs, state.durationMs);
      }
    }
    return state;
  }

  function broadcastPresence(room) {
    const payload = { type: 'together_presence', participants: participantsJson(room) };
    for (const socket of room.participants.keys()) safeSend(socket, payload);
  }

  function broadcastState(room, at) {
    room.lastBroadcastAt = at;
    room.lastBroadcastVersion = room.stateVersion;
    const payload = { type: 'together_state', state: stateAt(room, at), serverTime: at };
    for (const socket of room.participants.keys()) {
      if (socket !== room.hostSocket) safeSend(socket, payload);
    }
  }

  function cancelPendingBroadcast(room) {
    if (room.pendingBroadcastTimer !== null) {
      clearTimer(room.pendingBroadcastTimer);
      room.pendingBroadcastTimer = null;
    }
  }

  // Fecha a sala avisando quem ficou (e opcionalmente o próprio host, quando
  // ele saiu por together_leave e o socket continua vivo para confirmar).
  function closeRoom(room, { notifySocket = null } = {}) {
    cancelPendingBroadcast(room);
    rooms.delete(room.code);
    const payload = { type: 'together_closed', reason: 'host_left', code: room.code };
    for (const socket of room.participants.keys()) {
      membershipBySocket.delete(socket);
      if (socket !== room.hostSocket || socket === notifySocket) {
        safeSend(socket, payload);
      }
    }
    room.participants.clear();
  }

  // Sai da sala atual do socket, se houver. Host => fecha a sala.
  function leave(socket, { notifySelf = false } = {}) {
    const membership = membershipBySocket.get(socket);
    if (!membership) return false;
    const { room } = membership;
    if (socket === room.hostSocket) {
      closeRoom(room, { notifySocket: notifySelf ? socket : null });
      return true;
    }
    room.participants.delete(socket);
    membershipBySocket.delete(socket);
    broadcastPresence(room);
    return true;
  }

  function addParticipant(room, socket, identity, name) {
    const participant = {
      socket,
      userId: cleanUserId(identity?.userId),
      name: cleanName(name, identity?.displayName ?? identity?.name),
      joinedAt: now(),
    };
    room.participants.set(socket, participant);
    membershipBySocket.set(socket, { room, participant });
    return participant;
  }

  function generateUniqueCode() {
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt += 1) {
      let candidate = null;
      try {
        candidate = cleanCode(randomCode());
      } catch {
        candidate = null;
      }
      if (candidate && !rooms.has(candidate)) return candidate;
    }
    return null;
  }

  function create(socket, { name, ...identity } = {}) {
    // Gera o código antes de sair da sala anterior: se falhar, nada muda.
    const code = generateUniqueCode();
    if (!code) {
      sendError(socket, 'code_unavailable');
      return false;
    }
    leave(socket);
    const room = {
      code,
      hostSocket: socket,
      participants: new Map(),
      createdAt: now(),
      state: null,
      stateUpdatedAt: null,
      stateVersion: 0,
      lastBroadcastAt: null,
      lastBroadcastVersion: 0,
      pendingBroadcastTimer: null,
    };
    rooms.set(code, room);
    addParticipant(room, socket, identity, name);
    safeSend(socket, {
      type: 'together_created',
      code,
      room: roomJson(room),
      serverTime: now(),
    });
    return true;
  }

  function join(socket, { code: rawCode, name, ...identity } = {}) {
    const code = cleanCode(rawCode);
    if (!code) {
      sendError(socket, 'invalid_code');
      return false;
    }
    const room = rooms.get(code);
    if (!room) {
      sendError(socket, 'room_not_found');
      return false;
    }
    const current = membershipBySocket.get(socket);
    if (current?.room === room) {
      // Já está nesta sala: reenvia o retrato atual, sem duplicar presença.
      const participant = current.participant;
      participant.name = cleanName(name, participant.name);
      const at = now();
      safeSend(socket, {
        type: 'together_joined',
        room: roomJson(room),
        state: stateAt(room, at),
        serverTime: at,
      });
      return true;
    }
    if (room.participants.size >= maxRoomSize) {
      sendError(socket, 'room_full');
      return false;
    }
    // Só sai da sala anterior depois de saber que a entrada vai dar certo.
    leave(socket);
    addParticipant(room, socket, identity, name);
    const at = now();
    safeSend(socket, {
      type: 'together_joined',
      room: roomJson(room),
      state: stateAt(room, at),
      serverTime: at,
    });
    broadcastPresence(room);
    return true;
  }

  function updateState(socket, rawState) {
    const membership = membershipBySocket.get(socket);
    if (!membership) {
      sendError(socket, 'not_in_room');
      return false;
    }
    const { room } = membership;
    if (socket !== room.hostSocket) {
      sendError(socket, 'not_host');
      return false;
    }
    const state = cleanState(rawState);
    if (!state) {
      sendError(socket, 'invalid_state');
      return false;
    }

    const at = now();
    const previous = room.state;
    const expected = previous ? stateAt(room, at) : null;
    const urgent = !previous
      || previous.trackId !== state.trackId
      || previous.isPlaying !== state.isPlaying
      || Math.abs(state.positionMs - expected.positionMs) > TOGETHER_LIMITS.seekBypassMs;

    room.state = state;
    room.stateUpdatedAt = at;
    room.stateVersion += 1;

    const sinceLastBroadcast = room.lastBroadcastAt === null
      ? Infinity
      : at - room.lastBroadcastAt;
    if (urgent || sinceLastBroadcast >= minBroadcastIntervalMs) {
      cancelPendingBroadcast(room);
      broadcastState(room, at);
    } else if (room.pendingBroadcastTimer === null) {
      // Segura, mas garante o trailing com o estado mais recente.
      const waitMs = Math.max(0, minBroadcastIntervalMs - sinceLastBroadcast);
      room.pendingBroadcastTimer = setTimer(() => {
        room.pendingBroadcastTimer = null;
        if (rooms.get(room.code) === room
          && room.stateVersion > room.lastBroadcastVersion) {
          broadcastState(room, now());
        }
      }, waitMs);
    }
    return true;
  }

  function ping(socket, clientTime) {
    safeSend(socket, {
      type: 'together_pong',
      clientTime: Number.isFinite(clientTime) ? clientTime : null,
      serverTime: now(),
    });
    return true;
  }

  /**
   * Roteia uma mensagem já parseada (ou string/Buffer JSON).
   * Retorna true se era uma mensagem together_* (mesmo recusada),
   * false se não é assunto deste módulo — o chat segue como hoje.
   */
  function handleMessage(socket, message, identity = {}) {
    let parsed = message;
    if (typeof message === 'string' || Buffer.isBuffer(message)) {
      try {
        parsed = JSON.parse(message.toString());
      } catch {
        sendError(socket, 'invalid_message');
        return true;
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || typeof parsed.type !== 'string') {
      sendError(socket, 'invalid_message');
      return true;
    }
    if (!parsed.type.startsWith('together_')) return false;

    switch (parsed.type) {
      case 'together_create':
        create(socket, { name: parsed.name, ...identity });
        return true;
      case 'together_join':
        join(socket, { code: parsed.code, name: parsed.name, ...identity });
        return true;
      case 'together_state':
        updateState(socket, parsed.state);
        return true;
      case 'together_leave':
        leave(socket, { notifySelf: true });
        return true;
      case 'together_ping':
        ping(socket, parsed.clientTime);
        return true;
      default:
        sendError(socket, 'unknown_type');
        return true;
    }
  }

  return {
    handleMessage,
    create,
    join,
    updateState,
    ping,
    leave,
    // Socket fechou: mesmo caminho do together_leave, sem avisar o morto.
    handleClose: (socket) => leave(socket),
    roomCount: () => rooms.size,
    getRoom: (code) => {
      const room = rooms.get(cleanCode(code) ?? '');
      return room ? roomJson(room) : null;
    },
  };
}

export default createTogetherRooms;
