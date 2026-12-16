// Testes das salas "Ouvir juntos" — rodar fora do clone do chatrm:
//   node --test together-rooms.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTogetherRooms } from './together-rooms.js';

function fakeSocket() {
  return {
    readyState: 1,
    sent: [],
    send(data) {
      this.sent.push(JSON.parse(data));
    },
    ofType(type) {
      return this.sent.filter((message) => message.type === type);
    },
    last(type) {
      return this.ofType(type).at(-1);
    },
    clear() {
      this.sent.length = 0;
    },
  };
}

// Relógio e códigos controlados: cada teste avança o tempo na mão.
function harness(options = {}) {
  let currentTime = 1_000_000;
  let nextCode = 100000;
  const timers = [];
  const rooms = createTogetherRooms({
    now: () => currentTime,
    randomCode: () => String(nextCode++),
    setTimer: (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimer: (handle) => {
      handle.cleared = true;
    },
    ...options,
  });
  return {
    rooms,
    timers,
    advance(ms) {
      currentTime += ms;
    },
    now: () => currentTime,
  };
}

const track = (overrides = {}) => ({
  trackId: 'abc123XYZ09',
  title: 'Música Teste',
  artist: 'Artista Teste',
  thumbnailUrl: 'https://example.com/capa.jpg',
  durationMs: 200_000,
  positionMs: 10_000,
  isPlaying: true,
  ...overrides,
});

function createRoom(h, host, name = 'Host') {
  h.rooms.handleMessage(host, { type: 'together_create', name }, { userId: 'host-1', displayName: name });
  return host.last('together_created').code;
}

test('criar gera código de 6 dígitos e devolve a sala com o host', () => {
  const h = harness({ randomCode: () => 1234 }); // sem zeros à esquerda
  const host = fakeSocket();
  const code = createRoom(h, host, 'Redzin');

  assert.match(code, /^\d{6}$/);
  assert.equal(code, '001234');
  const created = host.last('together_created');
  assert.equal(created.room.code, code);
  assert.equal(created.room.hostId, 'host-1');
  assert.deepEqual(
    created.room.participants.map((p) => [p.name, p.isHost]),
    [['Redzin', true]],
  );
  assert.equal(h.rooms.roomCount(), 1);
});

test('código é único entre salas vivas (colisão tenta de novo)', () => {
  const sequence = ['111111', '111111', '222222'];
  const h = harness({ randomCode: () => sequence.shift() });
  const first = fakeSocket();
  const second = fakeSocket();

  assert.equal(createRoom(h, first), '111111');
  h.rooms.handleMessage(second, { type: 'together_create', name: 'Outra' }, { userId: 'host-2' });
  assert.equal(second.last('together_created').code, '222222');
});

test('entrar com código certo recebe sala, estado e presença vai para todos', () => {
  const h = harness();
  const host = fakeSocket();
  const guest = fakeSocket();
  const code = createRoom(h, host);
  host.clear();

  h.rooms.handleMessage(guest, { type: 'together_join', code, name: 'Convidada' }, { userId: 'guest-1' });

  const joined = guest.last('together_joined');
  assert.equal(joined.room.code, code);
  assert.equal(joined.state, null); // host ainda não mandou estado
  assert.deepEqual(
    joined.room.participants.map((p) => [p.name, p.isHost]),
    [['Host', true], ['Convidada', false]],
  );
  // Presença atualizada chega ao host e à convidada.
  assert.equal(host.last('together_presence').participants.length, 2);
  assert.equal(guest.last('together_presence').participants.length, 2);
});

test('código errado é recusado com room_not_found; formato inválido, invalid_code', () => {
  const h = harness();
  const host = fakeSocket();
  createRoom(h, host);
  const guest = fakeSocket();

  h.rooms.handleMessage(guest, { type: 'together_join', code: '999999', name: 'X' }, { userId: 'g' });
  assert.equal(guest.last('together_error').error, 'room_not_found');
  assert.equal(guest.ofType('together_joined').length, 0);

  h.rooms.handleMessage(guest, { type: 'together_join', code: 'abc', name: 'X' }, { userId: 'g' });
  assert.equal(guest.last('together_error').error, 'invalid_code');
});

test('host manda estado e convidado recebe; host não recebe eco', () => {
  const h = harness();
  const host = fakeSocket();
  const guest = fakeSocket();
  const code = createRoom(h, host);
  h.rooms.handleMessage(guest, { type: 'together_join', code, name: 'G' }, { userId: 'guest-1' });
  host.clear();
  guest.clear();

  h.rooms.handleMessage(host, { type: 'together_state', state: track() }, { userId: 'host-1' });

  const received = guest.last('together_state');
  assert.equal(received.state.trackId, 'abc123XYZ09');
  assert.equal(received.state.positionMs, 10_000);
  assert.equal(received.state.isPlaying, true);
  assert.equal(received.serverTime, h.now());
  assert.equal(host.ofType('together_state').length, 0);
});

test('convidado tentando mandar estado é recusado com not_host', () => {
  const h = harness();
  const host = fakeSocket();
  const guest = fakeSocket();
  const code = createRoom(h, host);
  h.rooms.handleMessage(guest, { type: 'together_join', code, name: 'G' }, { userId: 'guest-1' });
  host.clear();
  guest.clear();

  h.rooms.handleMessage(guest, { type: 'together_state', state: track({ trackId: 'outraFaixa1' }) }, { userId: 'guest-1' });

  assert.equal(guest.last('together_error').error, 'not_host');
  assert.equal(host.ofType('together_state').length, 0);
});

test('entrada tardia recebe estado com posição avançada pelo tempo tocando', () => {
  const h = harness();
  const host = fakeSocket();
  const late = fakeSocket();
  const code = createRoom(h, host);
  h.rooms.handleMessage(host, { type: 'together_state', state: track({ positionMs: 10_000 }) }, { userId: 'host-1' });

  h.advance(2_500);
  h.rooms.handleMessage(late, { type: 'together_join', code, name: 'Tardia' }, { userId: 'guest-9' });

  const joined = late.last('together_joined');
  assert.equal(joined.state.positionMs, 12_500);
  assert.equal(joined.state.isPlaying, true);
  assert.equal(joined.serverTime, h.now());
});

test('entrada tardia com música pausada recebe a posição parada', () => {
  const h = harness();
  const host = fakeSocket();
  const late = fakeSocket();
  const code = createRoom(h, host);
  h.rooms.handleMessage(
    host,
    { type: 'together_state', state: track({ positionMs: 42_000, isPlaying: false }) },
    { userId: 'host-1' },
  );

  h.advance(60_000);
  h.rooms.handleMessage(late, { type: 'together_join', code, name: 'Tardia' }, { userId: 'guest-9' });

  assert.equal(late.last('together_joined').state.positionMs, 42_000);
});

test('host sai fecha a sala, avisa convidados e o código deixa de existir', () => {
  const h = harness();
  const host = fakeSocket();
  const guest = fakeSocket();
  const code = createRoom(h, host);
  h.rooms.handleMessage(guest, { type: 'together_join', code, name: 'G' }, { userId: 'guest-1' });
  guest.clear();

  h.rooms.handleMessage(host, { type: 'together_leave' }, { userId: 'host-1' });

  assert.deepEqual(guest.last('together_closed'), {
    type: 'together_closed',
    reason: 'host_left',
    code,
  });
  assert.equal(h.rooms.roomCount(), 0);

  const late = fakeSocket();
  h.rooms.handleMessage(late, { type: 'together_join', code, name: 'Tardia' }, { userId: 'guest-2' });
  assert.equal(late.last('together_error').error, 'room_not_found');
});

test('socket do host fechando (handleClose) também fecha a sala', () => {
  const h = harness();
  const host = fakeSocket();
  const guest = fakeSocket();
  const code = createRoom(h, host);
  h.rooms.handleMessage(guest, { type: 'together_join', code, name: 'G' }, { userId: 'guest-1' });
  guest.clear();

  h.rooms.handleClose(host);

  assert.equal(guest.last('together_closed').reason, 'host_left');
  assert.equal(h.rooms.roomCount(), 0);
});

test('convidado sai só gera presença; sala continua viva', () => {
  const h = harness();
  const host = fakeSocket();
  const guest = fakeSocket();
  const code = createRoom(h, host);
  h.rooms.handleMessage(guest, { type: 'together_join', code, name: 'G' }, { userId: 'guest-1' });
  host.clear();

  h.rooms.handleMessage(guest, { type: 'together_leave' }, { userId: 'guest-1' });

  assert.equal(host.ofType('together_closed').length, 0);
  assert.deepEqual(
    host.last('together_presence').participants.map((p) => p.name),
    ['Host'],
  );
  assert.equal(h.rooms.roomCount(), 1);
});

test('sala cheia recusa com room_full sem derrubar quem já está dentro', () => {
  const h = harness({ maxRoomSize: 2 });
  const host = fakeSocket();
  const guest = fakeSocket();
  const extra = fakeSocket();
  const code = createRoom(h, host);
  h.rooms.handleMessage(guest, { type: 'together_join', code, name: 'G' }, { userId: 'guest-1' });

  h.rooms.handleMessage(extra, { type: 'together_join', code, name: 'Extra' }, { userId: 'guest-2' });

  assert.equal(extra.last('together_error').error, 'room_full');
  assert.equal(extra.ofType('together_joined').length, 0);
  assert.equal(h.rooms.getRoom(code).participants.length, 2);
});

test('uma sala por socket: criar outra fecha a anterior para os convidados', () => {
  const h = harness();
  const host = fakeSocket();
  const guest = fakeSocket();
  const firstCode = createRoom(h, host);
  h.rooms.handleMessage(guest, { type: 'together_join', code: firstCode, name: 'G' }, { userId: 'guest-1' });
  guest.clear();

  h.rooms.handleMessage(host, { type: 'together_create', name: 'Host' }, { userId: 'host-1' });

  const secondCode = host.last('together_created').code;
  assert.notEqual(secondCode, firstCode);
  assert.equal(guest.last('together_closed').code, firstCode);
  assert.equal(h.rooms.roomCount(), 1);
  assert.equal(h.rooms.getRoom(firstCode), null);
});

test('entrada recusada não tira o socket da sala atual', () => {
  const h = harness();
  const host = fakeSocket();
  const guest = fakeSocket();
  const code = createRoom(h, host);
  h.rooms.handleMessage(guest, { type: 'together_join', code, name: 'G' }, { userId: 'guest-1' });

  h.rooms.handleMessage(guest, { type: 'together_join', code: '999999', name: 'G' }, { userId: 'guest-1' });

  assert.equal(guest.last('together_error').error, 'room_not_found');
  assert.equal(h.rooms.getRoom(code).participants.length, 2);
});

test('ping responde pong com clientTime ecoado e serverTime', () => {
  const h = harness();
  const socket = fakeSocket();
  h.advance(123);

  h.rooms.handleMessage(socket, { type: 'together_ping', clientTime: 555 }, { userId: 'u1' });

  assert.deepEqual(socket.last('together_pong'), {
    type: 'together_pong',
    clientTime: 555,
    serverTime: h.now(),
  });
});

test('rate limit segura broadcast repetido, mas play/pause e troca de faixa furam', () => {
  const h = harness();
  const host = fakeSocket();
  const guest = fakeSocket();
  const code = createRoom(h, host);
  h.rooms.handleMessage(guest, { type: 'together_join', code, name: 'G' }, { userId: 'guest-1' });
  guest.clear();

  // Primeiro estado: broadcast imediato.
  h.rooms.handleMessage(host, { type: 'together_state', state: track() }, { userId: 'host-1' });
  assert.equal(guest.ofType('together_state').length, 1);

  // 50 ms depois, só posição andando: segurado (trailing agendado).
  h.advance(50);
  h.rooms.handleMessage(host, { type: 'together_state', state: track({ positionMs: 10_050 }) }, { userId: 'host-1' });
  assert.equal(guest.ofType('together_state').length, 1);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 150);

  // Pause dentro da janela fura o limite e cancela o trailing.
  h.advance(10);
  h.rooms.handleMessage(
    host,
    { type: 'together_state', state: track({ positionMs: 10_060, isPlaying: false }) },
    { userId: 'host-1' },
  );
  assert.equal(guest.ofType('together_state').length, 2);
  assert.equal(guest.last('together_state').state.isPlaying, false);
  assert.equal(h.timers[0].cleared, true);
});

test('trailing entrega o estado mais recente quando a janela abre', () => {
  const h = harness();
  const host = fakeSocket();
  const guest = fakeSocket();
  const code = createRoom(h, host);
  h.rooms.handleMessage(guest, { type: 'together_join', code, name: 'G' }, { userId: 'guest-1' });
  guest.clear();

  h.rooms.handleMessage(host, { type: 'together_state', state: track() }, { userId: 'host-1' });
  h.advance(50);
  h.rooms.handleMessage(host, { type: 'together_state', state: track({ positionMs: 10_050 }) }, { userId: 'host-1' });
  h.advance(50);
  h.rooms.handleMessage(host, { type: 'together_state', state: track({ positionMs: 10_100 }) }, { userId: 'host-1' });
  assert.equal(guest.ofType('together_state').length, 1);

  h.advance(100); // janela de 200 ms desde o broadcast abre
  h.timers[0].fn();

  assert.equal(guest.ofType('together_state').length, 2);
  // Posição guardada (10_100 aos +100 ms) avançada até o disparo (+200 ms).
  assert.equal(guest.last('together_state').state.positionMs, 10_200);
});

test('sanitização: campos cortados, URL inválida fora, fila limpa, posição limitada', () => {
  const h = harness();
  const host = fakeSocket();
  const guest = fakeSocket();
  const code = createRoom(h, host);
  h.rooms.handleMessage(guest, { type: 'together_join', code, name: 'G' }, { userId: 'guest-1' });
  guest.clear();

  h.rooms.handleMessage(host, {
    type: 'together_state',
    state: track({
      title: 'T'.repeat(500),
      thumbnailUrl: 'javascript:alert(1)',
      positionMs: 999_999_999,
      queue: [
        { trackId: 'proximaFaixa1', title: 'Próxima', artist: 'A', durationMs: 1000 },
        { title: 'sem id, cai fora' },
        'lixo',
      ],
      campoExtra: 'não deve vazar',
    }),
  }, { userId: 'host-1' });

  const state = guest.last('together_state').state;
  assert.equal(state.title.length, 200);
  assert.equal(state.thumbnailUrl, '');
  assert.equal(state.positionMs, 200_000); // limitado à duração
  assert.equal(state.queue.length, 1);
  assert.equal(state.queue[0].trackId, 'proximaFaixa1');
  assert.equal('campoExtra' in state, false);
});

test('estado sem trackId é recusado com invalid_state', () => {
  const h = harness();
  const host = fakeSocket();
  createRoom(h, host);
  host.clear();

  h.rooms.handleMessage(host, { type: 'together_state', state: { title: 'Sem id' } }, { userId: 'host-1' });

  assert.equal(host.last('together_error').error, 'invalid_state');
});

test('mensagem fora do protocolo together_* não é assunto do módulo', () => {
  const h = harness();
  const socket = fakeSocket();

  assert.equal(h.rooms.handleMessage(socket, { type: 'message', body: 'oi' }, { userId: 'u1' }), false);
  assert.equal(socket.sent.length, 0);

  assert.equal(h.rooms.handleMessage(socket, { type: 'together_inexistente' }, { userId: 'u1' }), true);
  assert.equal(socket.last('together_error').error, 'unknown_type');
});
