const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const path = require('path');

const db = require('./database');
const { createDeck, handPoints, hasValidMove } = require('./dominoEngine');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const JWT_SECRET = process.env.JWT_SECRET || 'chave_secreta_1x1_real_trocar_em_producao';

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/register', async (req, res) => {
  const { nickname, contact, password } = req.body;
  if (!nickname || !contact || !password) {
    return res.status(400).json({ error: 'Preencha todos os campos.' });
  }

  try {
    const hash = await bcrypt.hash(password, 10);
    db.run(
      `INSERT INTO users (nickname, contact, password_hash, chips) VALUES (?, ?, ?, 2500)`,
      [nickname.trim(), contact.trim().toLowerCase(), hash],
      function (err) {
        if (err) {
          return res.status(400).json({ error: 'E-mail ou telefone já cadastrado.' });
        }
        const token = jwt.sign({ id: this.lastID }, JWT_SECRET, { expiresIn: '7d' });
        res.json({
          token,
          user: { id: this.lastID, nickname: nickname.trim(), contact: contact.trim().toLowerCase(), chips: 2500, wins: 0, losses: 0 },
        });
      }
    );
  } catch (e) {
    res.status(500).json({ error: 'Erro interno ao criar conta.' });
  }
});

app.post('/api/login', (req, res) => {
  const { contact, password } = req.body;
  db.get(
    `SELECT * FROM users WHERE contact = ?`,
    [contact?.trim().toLowerCase()],
    async (err, user) => {
      if (err || !user) {
        return res.status(401).json({ error: 'Conta não encontrada.' });
      }
      const valid = await bcrypt.compare(password, user.password_hash);
      if (!valid) {
        return res.status(401).json({ error: 'Senha incorreta.' });
      }
      const token = jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: '7d' });
      res.json({
        token,
        user: {
          id: user.id,
          nickname: user.nickname,
          contact: user.contact,
          chips: user.chips,
          wins: user.wins,
          losses: user.losses,
        },
      });
    }
  );
});

app.get('/api/me', (req, res) => {
  const auth = req.headers.authorization;
  if (!auth) return res.status(401).json({ error: 'Não autenticado' });
  try {
    const token = auth.replace('Bearer ', '');
    const decoded = jwt.verify(token, JWT_SECRET);
    db.get(`SELECT id, nickname, contact, chips, wins, losses FROM users WHERE id = ?`, [decoded.id], (err, user) => {
      if (err || !user) return res.status(404).json({ error: 'Usuário não encontrado' });
      res.json({ user });
    });
  } catch {
    res.status(401).json({ error: 'Token inválido' });
  }
});

app.get('/api/matches/:userId', (req, res) => {
  const uid = Number(req.params.userId);
  db.all(
    `SELECT m.*, u1.nickname AS p1_name, u2.nickname AS p2_name
     FROM matches m
     JOIN users u1 ON u1.id = m.player1_id
     JOIN users u2 ON u2.id = m.player2_id
     WHERE m.player1_id = ? OR m.player2_id = ?
     ORDER BY m.played_at DESC LIMIT 20`,
    [uid, uid],
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'Erro ao buscar histórico.' });
      res.json(rows);
    }
  );
});

app.get('/api/ranking', (req, res) => {
  db.all(
    `SELECT id, nickname, chips, wins, losses FROM users ORDER BY chips DESC LIMIT 20`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'Erro ao buscar ranking.' });
      res.json(rows);
    }
  );
});

const queues = {};
const rooms = {};

io.on('connection', (socket) => {
  io.emit('online_count', io.engine.clientsCount);

  socket.on('auth', (token) => {
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      db.get(`SELECT id, nickname, contact, chips, wins, losses FROM users WHERE id = ?`, [decoded.id], (err, user) => {
        if (user) {
          socket.user = user;
          socket.emit('auth_ok', user);
        }
      });
    } catch {
      socket.emit('auth_error', 'Sessão inválida');
    }
  });

  socket.on('find_match', ({ entryFee }) => {
    if (!socket.user) return socket.emit('match_error', 'Faça login primeiro.');

    db.get(`SELECT * FROM users WHERE id = ?`, [socket.user.id], (err, freshUser) => {
      if (!freshUser || freshUser.chips < entryFee) {
        return socket.emit('match_error', 'Saldo de fichas insuficiente.');
      }

      if (!queues[entryFee]) queues[entryFee] = [];
      queues[entryFee] = queues[entryFee].filter((s) => s.user && s.user.id !== freshUser.id);

      if (queues[entryFee].length > 0) {
        const opponentSocket = queues[entryFee].shift();
        startMatch(opponentSocket, socket, entryFee);
      } else {
        queues[entryFee].push(socket);
        socket.emit('waiting_opponent', { entryFee });
      }
    });
  });

  socket.on('cancel_search', () => {
    Object.keys(queues).forEach((fee) => {
      queues[fee] = queues[fee].filter((s) => s.id !== socket.id);
    });
    socket.emit('search_canceled');
  });

  socket.on('play_tile', ({ roomId, tileIndex, side }) => {
    const room = rooms[roomId];
    if (!room || room.finished || !socket.user) return;

    const playerKey = room.p1.id === socket.user.id ? 'p1' : room.p2.id === socket.user.id ? 'p2' : null;
    if (!playerKey || room.turn !== playerKey) return;

    const player = room[playerKey];
    const tile = player.hand[tileIndex];
    if (!tile) return;

    if (room.board.length === 0) {
      room.board.push(tile);
      room.leftEnd = tile[0];
      room.rightEnd = tile[1];
    } else if (side === 'left') {
      if (tile[1] === room.leftEnd) {
        room.board.unshift(tile);
        room.leftEnd = tile[0];
      } else if (tile[0] === room.leftEnd) {
        room.board.unshift([tile[1], tile[0]]);
        room.leftEnd = tile[1];
      } else {
        return;
      }
    } else if (side === 'right') {
      if (tile[0] === room.rightEnd) {
        room.board.push(tile);
        room.rightEnd = tile[1];
      } else if (tile[1] === room.rightEnd) {
        room.board.push([tile[1], tile[0]]);
        room.rightEnd = tile[0];
      } else {
        return;
      }
    }

    player.hand.splice(tileIndex, 1);

    if (player.hand.length === 0) {
      return finishMatch(room, playerKey, 'Bateu todas as pedras!');
    }

    room.turn = playerKey === 'p1' ? 'p2' : 'p1';
    broadcastRoomState(room);
  });

  socket.on('draw_tile', ({ roomId }) => {
    const room = rooms[roomId];
    if (!room || room.finished || !socket.user) return;

    const playerKey = room.p1.id === socket.user.id ? 'p1' : 'p2';
    if (room.turn !== playerKey) return;

    const player = room[playerKey];
    if (hasValidMove(player.hand, room.leftEnd, room.rightEnd)) return;

    if (room.boneyard.length > 0) {
      player.hand.push(room.boneyard.pop());
      broadcastRoomState(room);
    } else {
      room.turn = playerKey === 'p1' ? 'p2' : 'p1';
      if (
        !hasValidMove(room.p1.hand, room.leftEnd, room.rightEnd) &&
        !hasValidMove(room.p2.hand, room.leftEnd, room.rightEnd)
      ) {
        const pts1 = handPoints(room.p1.hand);
        const pts2 = handPoints(room.p2.hand);
        const winnerKey = pts1 <= pts2 ? 'p1' : 'p2';
        return finishMatch(room, winnerKey, `Jogo trancado (${pts1} x ${pts2} pts)`);
      }
      broadcastRoomState(room);
    }
  });

  socket.on('disconnect', () => {
    Object.keys(queues).forEach((fee) => {
      queues[fee] = queues[fee].filter((s) => s.id !== socket.id);
    });
    Object.values(rooms).forEach((room) => {
      if (!room.finished && socket.user && (room.p1.id === socket.user.id || room.p2.id === socket.user.id)) {
        const winnerKey = room.p1.id === socket.user.id ? 'p2' : 'p1';
        finishMatch(room, winnerKey, 'Oponente desconectou (W.O.)');
      }
    });
    io.emit('online_count', io.engine.clientsCount);
  });
});

function startMatch(s1, s2, entryFee) {
  const deck = createDeck();
  const roomId = `room_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  db.run(`UPDATE users SET chips = chips - ? WHERE id IN (?, ?)`, [entryFee, s1.user.id, s2.user.id]);

  const room = {
    id: roomId,
    entryFee,
    prize: Math.floor(entryFee * 2 * 0.93),
    board: [],
    leftEnd: null,
    rightEnd: null,
    boneyard: deck.slice(14),
    turn: 'p1',
    finished: false,
    p1: { id: s1.user.id, nickname: s1.user.nickname, socket: s1, hand: deck.slice(0, 7) },
    p2: { id: s2.user.id, nickname: s2.user.nickname, socket: s2, hand: deck.slice(7, 14) },
  };

  rooms[roomId] = room;
  broadcastRoomState(room);
}

function broadcastRoomState(room) {
  ['p1', 'p2'].forEach((key) => {
    const me = room[key];
    const opp = room[key === 'p1' ? 'p2' : 'p1'];
    me.socket.emit('game_state', {
      roomId: room.id,
      entryFee: room.entryFee,
      prize: room.prize,
      board: room.board,
      leftEnd: room.leftEnd,
      rightEnd: room.rightEnd,
      boneyardCount: room.boneyard.length,
      isMyTurn: room.turn === key,
      myHand: me.hand,
      opponent: { nickname: opp.nickname, handCount: opp.hand.length },
    });
  });
}

function finishMatch(room, winnerKey, reason) {
  room.finished = true;
  const winner = room[winnerKey];
  const loser = room[winnerKey === 'p1' ? 'p2' : 'p1'];

  db.run(`UPDATE users SET chips = chips + ?, wins = wins + 1 WHERE id = ?`, [room.prize, winner.id]);
  db.run(`UPDATE users SET losses = losses + 1 WHERE id = ?`, [loser.id]);
  db.run(
    `INSERT INTO matches (player1_id, player2_id, winner_id, entry_fee, prize, reason) VALUES (?, ?, ?, ?, ?, ?)`,
    [room.p1.id, room.p2.id, winner.id, room.entryFee, room.prize, reason]
  );

  [room.p1, room.p2].forEach((p) => {
    p.socket.emit('game_over', {
      winnerNickname: winner.nickname,
      isWinner: p.id === winner.id,
      prize: room.prize,
      reason,
    });
  });

  delete rooms[room.id];
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Servidor 1x1 Real rodando em http://localhost:${PORT}`);
});
