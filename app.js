import { Chess } from './vendor/chess.js';
import { Chessground } from './vendor/chessground/chessground.min.js';

/* ---------- Réglages ---------- */
const MIN_DEPTH = 14;   // la barre ne bouge qu'à partir de cette profondeur
const MAX_DEPTH = 17;   // profondeur maximale atteinte si on attend
const FLAG_GRACE = 2000; // ms de marge avant de déclarer l'adversaire au temps (latence réseau)
const BLUNDER_DROP = 20; // points de % de gain perdus en un coup à partir desquels c'est une gaffe (animation)
const BLUNDER_MS = 6500; // durée de l'animation de gaffe, pendules en pause
const ROOM_PREFIX = 'echecsbarre-';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const $ = (id) => document.getElementById(id);
const show = (id) => { for (const s of ['lobby', 'waiting', 'game']) $(s).hidden = s !== id; };

/* ---------- Moteur d'évaluation (Stockfish WASM) ---------- */
class Evaluator {
  constructor(onEval, onState) {
    this.onEval = onEval;
    this.onState = onState;
    this.ready = false;
    this.running = false;
    this.stale = 0;          // nombre de "bestmove" d'anciennes recherches à ignorer
    this.pending = null;     // position à évaluer dès que le moteur est prêt
    this.fen = null;
    this.lastInfo = null;
    this.worker = new Worker('vendor/stockfish-19-lite-single.js');
    this.worker.onmessage = (e) => this.onLine(String(e.data));
    this.worker.onerror = () => this.onState('Moteur indisponible');
    this.post('uci');
  }
  post(cmd) { this.worker.postMessage(cmd); }
  onLine(line) {
    if (line === 'uciok') { this.post('isready'); return; }
    if (line === 'readyok') {
      this.ready = true;
      this.onState('');
      if (this.pending) { const f = this.pending; this.pending = null; this.evaluate(f); }
      return;
    }
    if (line.startsWith('bestmove')) {
      if (this.stale > 0) { this.stale--; return; }
      this.running = false;
      // Recherche terminée avant MIN_DEPTH (mat forcé, coup unique…) : on applique le dernier résultat
      if (this.lastInfo && !this.lastInfo.emitted) this.emit(this.lastInfo);
      return;
    }
    if (!line.startsWith('info') || this.stale > 0) return;
    const m = line.match(/ depth (\d+) .*?score (cp|mate) (-?\d+)( lowerbound| upperbound)?/);
    if (!m || m[4]) return;
    const depth = +m[1];
    const val = +m[3];
    if (m[2] === 'mate' && val === 0) return;
    const sign = this.fen.split(' ')[1] === 'w' ? 1 : -1;
    const mate = m[2] === 'mate' ? sign * val : null;            // > 0 : les Blancs matent
    const cp = mate ? (mate > 0 ? 10000 : -10000) : sign * val;  // point de vue des Blancs
    const info = { cp, mate, depth, emitted: false };
    this.lastInfo = info;
    if (depth >= MIN_DEPTH) this.emit(info);
  }
  emit(info) { info.emitted = true; this.onEval({ cp: info.cp, mate: info.mate }); }
  evaluate(fen) {
    if (!this.ready) { this.pending = fen; return; }
    if (this.running) { this.stale++; this.post('stop'); }
    this.fen = fen;
    this.lastInfo = null;
    this.running = true;
    this.post('position fen ' + fen);
    this.post('go depth ' + MAX_DEPTH);
  }
  stop() {
    this.pending = null;
    if (this.running) { this.stale++; this.post('stop'); this.running = false; }
  }
}

// Une évaluation est { cp, mate, label? } du point de vue des Blancs ; label remplace le chiffre en fin de partie.
// Pourcentage de victoire des Blancs, même formule que Lichess
const whitePct = (e) => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * e.cp)) - 1);
const evalText = (e) => e.label ?? (e.mate ? 'M' + Math.abs(e.mate) : (Math.abs(e.cp) / 100).toFixed(1));
const signedText = (e) => e.label ?? (e.cp >= 0 ? '+' : '−') + evalText(e);

function setBar(e) {
  $('evalfill').style.height = Math.round(whitePct(e) * 10) / 10 + '%';
  $('evalnum').textContent = evalText(e);
  $('evalnum').classList.toggle('black', e.cp < 0); // chiffre affiché du côté du camp qui mène
}

/* ---------- État de la partie ---------- */
let game = null;
let cg = null;
let evaluator = null;
let myColor = 'w';
let peer = null;
let conn = null;
let isHost = false;
let over = false;
let iWantRematch = false;
let theyWantRematch = false;
let positions = [];      // { fen, last, san, check } par demi-coup, positions[0] = départ
let view = 0;            // indice de la position affichée
let evals = [];          // évaluation connue par position (sert à la barre dans l'historique)
let tc = null;           // cadence { ms, inc }, null = sans limite
let clocks = { w: 0, b: 0 };
let runStart = null;     // Date.now() du début du trait en cours, null = pendules à l'arrêt

const colorName = (c) => (c === 'w' ? 'white' : 'black');

function makePeer(id) {
  const opts = { debug: 0 };
  const ps = new URLSearchParams(location.search).get('peerServer'); // pour tests locaux
  if (ps) { const [host, port] = ps.split(':'); Object.assign(opts, { host, port: +port, path: '/', secure: false }); }
  return id ? new Peer(id, opts) : new Peer(opts);
}

function randomCode() {
  let s = '';
  for (let i = 0; i < 5; i++) s += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return s;
}

/* ---------- Lobby : créer / rejoindre ---------- */
function lobbyError(msg) { const e = $('lobby-error'); e.textContent = msg; e.hidden = !msg; }

function readTc() {
  const min = Math.min(180, Math.max(0, +$('tc-min').value || 0));
  const inc = Math.min(60, Math.max(0, +$('tc-inc').value || 0));
  return min > 0 ? { ms: min * 60000, inc: inc * 1000 } : null;
}

function createRoom() {
  lobbyError('');
  isHost = true;
  tc = readTc();
  const code = randomCode();
  const p = makePeer(ROOM_PREFIX + code);
  peer = p;
  p.on('open', () => {
    $('room-code').textContent = code;
    $('tc-label').textContent = tc ? `Cadence : ${tc.ms / 60000} min + ${tc.inc / 1000} s` : 'Sans limite de temps';
    show('waiting');
  });
  p.on('error', (err) => {
    if (game) return; // perte du serveur de mise en relation : la partie continue en WebRTC
    if (err.type === 'unavailable-id') { p.destroy(); createRoom(); return; }
    p.destroy(); peer = null;
    show('lobby');
    lobbyError('Connexion au serveur de mise en relation impossible. Réessaie dans un instant.');
  });
  p.on('connection', (c) => {
    if (conn) { c.on('open', () => c.close()); return; }
    conn = c;
    bindConn(c);
    c.on('open', () => {
      myColor = Math.random() < 0.5 ? 'w' : 'b';
      c.send({ t: 'start', color: myColor === 'w' ? 'b' : 'w', tc });
      startGame();
    });
  });
}

function joinRoom(rawCode) {
  const code = rawCode.trim().toUpperCase();
  if (code.length !== 5) { lobbyError('Le code contient 5 caractères.'); return; }
  lobbyError('');
  isHost = false;
  const p = makePeer();
  peer = p;
  let done = false;
  const fail = (msg) => {
    if (done) return; done = true;
    p.destroy(); peer = null; conn = null;
    show('lobby'); lobbyError(msg);
  };
  const timer = setTimeout(() => fail('Impossible de joindre cette room (délai dépassé).'), 12000);
  p.on('error', (err) => {
    clearTimeout(timer);
    fail(err.type === 'peer-unavailable' ? 'Room introuvable. Vérifie le code.' : 'Erreur de connexion : ' + err.type);
  });
  p.on('open', () => {
    const c = p.connect(ROOM_PREFIX + code, { reliable: true });
    conn = c;
    bindConn(c);
    c.on('open', () => { clearTimeout(timer); done = true; /* on attend le message "start" */ });
  });
}

function bindConn(c) {
  c.on('data', onMessage);
  c.on('close', () => {
    $('chat-input').disabled = true;
    if (!over && game) { over = true; setStatus("L'adversaire s'est déconnecté."); refreshBoard(); updateButtons(); }
  });
  c.on('error', () => {});
}

const send = (msg) => { if (conn && conn.open) conn.send(msg); };

function onMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.t) {
    case 'start':
      myColor = msg.color === 'b' ? 'b' : 'w';
      tc = msg.tc && msg.tc.ms > 0 && msg.tc.inc >= 0 ? { ms: +msg.tc.ms, inc: +msg.tc.inc } : null;
      startGame();
      break;
    case 'move':
      if (!game || over || game.turn() === myColor) return;
      applyMove({ from: msg.from, to: msg.to, promotion: msg.promotion }, false, msg.left);
      cg.playPremove();
      break;
    case 'blunder': {
      // L'adversaire a vu la gaffe avant notre moteur : on joue la même animation, avec ses chiffres
      const i = positions.length - 1;
      if (!game || over || msg.ply !== i || i < 1 || positions[i].blunder) return;
      const ev = (e) => ({ cp: Math.max(-10000, Math.min(10000, +e?.cp || 0)), mate: Number.isInteger(e?.mate) ? e.mate : null });
      positions[i].blunder = true;
      evals[i] ??= ev(msg.after);
      playBlunder(i, ev(msg.before), ev(msg.after), Number.isInteger(msg.seed) ? Math.abs(msg.seed) : 0);
      break;
    }
    case 'chat':
      addChat('Adversaire', String(msg.text).slice(0, 200));
      break;
    case 'flag':
      if (game && !over && (msg.c === 'w' || msg.c === 'b')) endOnTime(msg.c);
      break;
    case 'resign':
      if (!over) { over = true; setStatus("L'adversaire abandonne. Tu gagnes !"); finishUI(); }
      break;
    case 'rematch':
      theyWantRematch = true;
      if (iWantRematch) { rematch(); } else { setStatus("L'adversaire propose une revanche."); updateButtons(); }
      break;
  }
}

/* ---------- Partie ---------- */
function startGame() {
  show('game');
  game = new Chess();
  over = false;
  iWantRematch = false;
  theyWantRematch = false;
  stopBlunder();
  positions = [{ fen: game.fen() }];
  view = 0;
  evals = [{ cp: 0 }];
  runStart = null;
  if (tc) clocks = { w: tc.ms, b: tc.ms };
  $('clock-top').hidden = $('clock-bottom').hidden = !tc;
  $('evalbar').classList.toggle('flipped', myColor === 'b');

  if (!cg) {
    cg = Chessground($('board'), {
      fen: game.fen(),
      orientation: colorName(myColor),
      coordinates: true,
      animation: { duration: 200 },
      highlight: { lastMove: true, check: true },
      draggable: { showGhost: true },
      movable: { free: false, color: undefined, dests: new Map(), showDests: true,
        events: { after: (from, to, meta) => onUserMove(from, to, meta) } },
    });
  } else {
    cg.cancelPremove();
    cg.set({ orientation: colorName(myColor) });
  }
  if (!evaluator) {
    evaluator = new Evaluator(
      (e) => {
        if (over) return;
        const i = positions.length - 1;
        evals[i] = e;
        if (i > 0 && !positions[i].blunder && isBlunder(i, knownEval(i - 1), e)) {
          positions[i].blunder = true;
          const seed = Math.floor(Math.random() * 1e6); // même mise en scène des deux côtés
          send({ t: 'blunder', ply: i, before: knownEval(i - 1), after: e, seed });
          playBlunder(i, knownEval(i - 1), e, seed);
        } else if (view === i && $('blunder').hidden) setBar(e);
      },
      (txt) => { $('engine-note').textContent = txt; });
    $('engine-note').textContent = 'Chargement du moteur…';
  } else {
    evaluator.stop();
  }
  refreshBoard();
  updateButtons();
  evaluator.evaluate(game.fen());
}

function legalDests() {
  const dests = new Map();
  for (const m of game.moves({ verbose: true })) {
    if (!dests.has(m.from)) dests.set(m.from, []);
    dests.get(m.from).push(m.to);
  }
  return dests;
}

// Affiche positions[view] ; on ne peut jouer (ou prémover, hors de son tour) que sur la position actuelle
function refreshBoard() {
  const p = positions[view];
  const live = view === positions.length - 1;
  const myTurn = !over && game.turn() === myColor;
  const canMove = live && myTurn;
  const turn = p.fen.split(' ')[1];
  cg.set({
    fen: p.fen,
    lastMove: p.last,
    turnColor: colorName(turn),
    check: p.check ? colorName(turn) : false,
    movable: { color: live && !over ? colorName(myColor) : undefined, dests: canMove ? legalDests() : new Map() },
  });
  setBar(knownEval(view));
  renderMoves();
  tick();
  if (!over) setStatus(game.turn() === 'w' ? 'Trait aux Blancs' : 'Trait aux Noirs');
}

function renderMoves() {
  const box = $('moves');
  box.innerHTML = '';
  positions.slice(1).forEach((p, i) => {
    if (i % 2 === 0) {
      const n = document.createElement('span');
      n.className = 'num';
      n.textContent = i / 2 + 1 + '.';
      box.appendChild(n);
    }
    const b = document.createElement('button');
    b.className = 'mv' + (i + 1 === view ? ' cur' : '') + (p.blunder ? ' bad' : '');
    b.textContent = p.san + (p.blunder ? '??' : '');
    b.onclick = () => goTo(i + 1);
    box.appendChild(b);
  });
  const cur = box.querySelector('.cur');
  if (cur) box.scrollTop = cur.offsetTop - box.clientHeight / 2;
}

function goTo(i) {
  view = Math.max(0, Math.min(positions.length - 1, i));
  cg.selectSquare(null);
  refreshBoard();
}

function setStatus(t) { $('status').textContent = t; }

function addChat(who, text) {
  const log = $('chat-log');
  const line = document.createElement('div');
  line.className = who === 'Toi' ? 'me' : '';
  const name = document.createElement('b');
  name.textContent = who + ' : ';
  line.append(name, text);
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
}

/* ---------- Pendules ---------- */
// ponytail: pas d'arbitre, chaque navigateur annonce son propre temps ; un client modifié peut mentir, mais sans dépasser son temps précédent + ajout
const remaining = (c) => clocks[c] - (runStart && game.turn() === c ? Date.now() - runStart : 0);

function formatClock(ms) {
  ms = Math.max(0, ms);
  if (ms < 10000) return (ms / 1000).toFixed(1);
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function tick() {
  if (!tc || !game) return;
  if (over && runStart) { clocks[game.turn()] = remaining(game.turn()); runStart = null; }
  const mine = myColor, theirs = myColor === 'w' ? 'b' : 'w';
  for (const [id, c] of [['clock-bottom', mine], ['clock-top', theirs]]) {
    const el = $(id);
    el.textContent = formatClock(remaining(c));
    el.classList.toggle('active', !!runStart && game.turn() === c);
    el.classList.toggle('low', remaining(c) < 10000);
  }
  if (!runStart) return;
  const c = game.turn();
  if (remaining(c) <= (c === myColor ? 0 : -FLAG_GRACE)) { send({ t: 'flag', c }); endOnTime(c); }
}

function endOnTime(c) {
  over = true;
  clocks[c] = 0;
  runStart = null;
  $('promo').hidden = true;
  evaluator.stop();
  const winner = c === 'w' ? 'b' : 'w';
  // ponytail: nulle seulement si le gagnant n'a que son roi, la règle FIDE complète teste tout mat possible
  const canMate = game.board().flat().some((p) => p && p.color === winner && p.type !== 'k');
  setStatus('Temps écoulé · ' + (!canMate ? 'partie nulle.' : winner === myColor ? 'tu gagnes !' : "l'adversaire gagne."));
  finishUI();
  tick();
}

function onUserMove(from, to, meta) {
  const piece = game.get(from);
  const lastRank = to[1] === '8' || to[1] === '1';
  if (piece && piece.type === 'p' && lastRank) {
    if (meta && meta.premove) applyMove({ from, to, promotion: 'q' }, true); // prémove : dame d'office
    else askPromotion(from, to);
    return;
  }
  applyMove({ from, to }, true);
}

function askPromotion(from, to) {
  const box = $('promo');
  box.innerHTML = '';
  for (const r of ['q', 'r', 'b', 'n']) {
    const b = document.createElement('button');
    b.className = 'opt';
    const w = document.createElement('div');
    w.className = 'cg-wrap';
    const p = document.createElement('piece');
    p.className = `${{ q: 'queen', r: 'rook', b: 'bishop', n: 'knight' }[r]} ${colorName(myColor)}`;
    w.appendChild(p); b.appendChild(w);
    b.onclick = () => { box.hidden = true; applyMove({ from, to, promotion: r }, true); };
    box.appendChild(b);
  }
  box.onclick = (e) => { if (e.target === box) { box.hidden = true; refreshBoard(); } };
  box.hidden = false;
}

function applyMove(m, mine, left) {
  if (mine) { tick(); if (over) { refreshBoard(); return; } } // temps écoulé juste avant ce coup
  const c = game.turn();
  const before = tc ? remaining(c) : 0;
  let res;
  try { res = game.move(m); } catch { res = null; }
  if (!res) { refreshBoard(); return; }
  stopBlunder(); // un coup joué pendant l'animation la coupe, la pendule repart normalement
  if (tc) {
    // Les pendules démarrent après le premier coup de chaque camp (demi-coup 2)
    const plies = positions.length;
    if (plies >= 3) clocks[c] = mine ? before + tc.inc : Math.min(+left || 0, clocks[c] + tc.inc);
    runStart = plies >= 2 ? Date.now() : null;
  }
  if (mine) send({ t: 'move', from: m.from, to: m.to, promotion: m.promotion, left: clocks[c] });
  afterMove(res);
}

function afterMove(res) {
  positions.push({ fen: game.fen(), last: [res.from, res.to], san: res.san, check: game.isCheck() });
  view = positions.length - 1; // un nouveau coup ramène toujours à la position actuelle
  // Fin de partie ?
  if (game.isGameOver()) {
    over = true;
    let txt;
    if (game.isCheckmate()) {
      const whiteWins = game.turn() === 'b';
      evals[view] = whiteWins ? { cp: 10000, label: '1-0' } : { cp: -10000, label: '0-1' };
      txt = 'Échec et mat · ' + ((whiteWins ? 'w' : 'b') === myColor ? 'tu gagnes !' : "l'adversaire gagne.");
    } else {
      evals[view] = { cp: 0, label: '½-½' };
      txt = game.isStalemate() ? 'Pat · partie nulle.' : 'Partie nulle.';
    }
    evaluator.stop();
    refreshBoard();
    setStatus(txt);
    finishUI();
    return;
  }
  refreshBoard();
  evaluator.evaluate(game.fen());
}

function finishUI() {
  if (cg) { cg.cancelPremove(); cg.set({ movable: { color: undefined, dests: new Map() } }); }
  updateButtons();
}

function updateButtons() {
  $('btn-resign').hidden = over;
  $('btn-rematch').hidden = !over || !conn || !conn.open;
  $('btn-rematch').textContent = theyWantRematch ? 'Accepter la revanche' : (iWantRematch ? 'Revanche demandée…' : 'Revanche');
  $('btn-rematch').disabled = iWantRematch && !theyWantRematch;
}

function rematch() {
  myColor = myColor === 'w' ? 'b' : 'w';
  startGame();
}

/* ---------- Gaffe : animation ---------- */
const ROLE = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
// Mises en scène : classe CSS, titres possibles, bruitage
const SHOWS = [
  { cls: 'v-trombone', sound: 'trombone', titles: ['Wah wah wahhh…', 'Oh non…', 'Tristesse.'] },
  { cls: 'v-boom', sound: 'boom', titles: ['BOUM.', 'KABOUM !', 'Ça a explosé.'] },
  { cls: 'v-replay', sound: 'nooo', titles: ['NOOOOOON', 'Au ralenti…', 'Revoyons ça.'] },
  { cls: 'v-news', sound: 'news', titles: ['FLASH INFO', 'ÉDITION SPÉCIALE', 'ALERTE INFO'] },
  { cls: 'v-slip', sound: 'slide', titles: ['Oups.', 'Peau de banane 🍌', 'Ça a glissé…'] },
];
const CAPTIONS = [
  'Stockfish a failli tomber de sa chaise.',
  "On va dire que c'était un sacrifice.",
  'Ce coup sera enseigné. Comme exemple à ne pas suivre.',
  'Même un pigeon aurait vu venir ça.',
  "Coup de génie… pour l'adversaire.",
  'Quelqu\'un a coupé le Wi-Fi du cerveau ?',
  'Respire. Bois un verre d\'eau. Continue.',
  'Les pièces sont sous le choc.',
  "C'était un piège. Pour soi-même.",
  "Ce coup n'est dans aucun livre d'ouverture. Il y a une raison.",
  'Le roi a demandé un remboursement.',
  'La barre a vu des choses.',
];
let blTimers = [];      // étapes de l'animation en cours
let blPaused = false;   // pendule arrêtée par l'animation

/* Bruitages synthétisés (Web Audio, aucun fichier) */
let audio = null;
let muted = false;
try { muted = localStorage.getItem('chessbar-muted') === '1'; } catch {}

function sfx(kind) {
  if (muted) return;
  try {
    audio ??= new AudioContext();
    const t = audio.currentTime + 0.05;
    const out = audio.createBiquadFilter();
    out.frequency.value = 2200;
    out.connect(audio.destination);
    const tone = (f0, f1, at, dur, type = 'sawtooth', vol = 0.1, vib = 0) => {
      const o = audio.createOscillator(), g = audio.createGain();
      o.type = type;
      o.frequency.setValueAtTime(f0, t + at);
      o.frequency.exponentialRampToValueAtTime(f1, t + at + dur);
      if (vib) {
        const lfo = audio.createOscillator(), depth = audio.createGain();
        lfo.frequency.value = 6;
        depth.gain.value = vib;
        lfo.connect(depth).connect(o.frequency);
        lfo.start(t + at); lfo.stop(t + at + dur);
      }
      g.gain.setValueAtTime(0.0001, t + at);
      g.gain.exponentialRampToValueAtTime(vol, t + at + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, t + at + dur);
      o.connect(g).connect(out);
      o.start(t + at); o.stop(t + at + dur + 0.02);
    };
    const noise = (dur, vol) => {
      const buf = audio.createBuffer(1, audio.sampleRate * dur, audio.sampleRate), d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length) ** 3;
      const s = audio.createBufferSource(), g = audio.createGain();
      s.buffer = buf; g.gain.value = vol;
      s.connect(g).connect(out); s.start(t);
    };
    ({
      trombone: () => { [196, 185, 175].forEach((f, k) => tone(f, f * 0.98, k * 0.45, 0.42)); tone(165, 147, 1.35, 1.5, 'sawtooth', 0.1, 6); },
      boom: () => { noise(1.4, 0.6); tone(110, 30, 0, 1.1, 'sine', 0.6); },
      nooo: () => tone(330, 98, 0, 2.4, 'sawtooth', 0.08, 8),
      news: () => { [880, 660, 990].forEach((f, k) => tone(f, f, k * 0.16, 0.13, 'square', 0.04)); tone(147, 147, 0.7, 0.28); tone(147, 147, 1.05, 0.28); tone(131, 123, 1.45, 1.4, 'sawtooth', 0.1, 3); },
      slide: () => { tone(1500, 260, 0, 0.6, 'sine', 0.12); tone(95, 60, 0.62, 0.25, 'square', 0.1); },
    })[kind]();
  } catch {}
}

const knownEval = (i) => evals.slice(0, i + 1).findLast((e) => e != null);

// Le coup menant à positions[i] fait-il perdre au moins BLUNDER_DROP points de % de gain à son auteur ?
// ponytail: "avant" = dernière éval connue, approximative si le coup précédent a été joué avant MIN_DEPTH
function isBlunder(i, before, after) {
  const sign = positions[i - 1].fen.split(' ')[1] === 'w' ? 1 : -1;
  return sign * (whitePct(before) - whitePct(after)) >= BLUNDER_DROP;
}

// Case → [colonne, ligne] à l'écran (0..7) selon l'orientation du joueur
const sqXY = (sq) => {
  const f = sq.charCodeAt(0) - 97, r = +sq[1] - 1;
  return myColor === 'w' ? [f, 7 - r] : [7 - f, r];
};

function drawBoard(el, fen) {
  el.innerHTML = '';
  for (const p of new Chess(fen).board().flat()) {
    if (!p) continue;
    const pc = document.createElement('piece');
    pc.className = `${ROLE[p.type]} ${colorName(p.color)}`;
    pc.dataset.sq = p.square;
    const [x, y] = sqXY(p.square);
    pc.style.transform = `translate(${x * 100}%, ${y * 100}%)`;
    el.appendChild(pc);
  }
}

// Zoom ×k centré sur le point (cx, cy) en cases, sans montrer l'extérieur du plateau
function zoomTo(el, k, cx, cy) {
  const half = 4 / k;
  const x = Math.max(half, Math.min(8 - half, cx)), y = Math.max(half, Math.min(8 - half, cy));
  el.style.transform = `scale(${k}) translate(${(4 - x) * 12.5}%, ${(4 - y) * 12.5}%)`;
}

function countTo(el, from, to, ms) {
  const clamp = (v) => Math.max(-1500, Math.min(1500, v));
  const t0 = performance.now();
  const step = (t) => {
    if (!blTimers.length) return;
    const k = Math.min(1, (t - t0) / ms);
    const v = clamp(from) + (clamp(to) - clamp(from)) * (1 - (1 - k) ** 3);
    el.textContent = (v >= 0 ? '+' : '−') + (Math.abs(v) / 100).toFixed(1);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function playBlunder(i, before, after, seed) {
  stopBlunder();
  if (runStart) { const c = game.turn(); clocks[c] = remaining(c); runStart = null; blPaused = true; tick(); }
  const p = positions[i];
  const [from, to] = p.last;
  const mover = positions[i - 1].fen.split(' ')[1];
  const show = SHOWS[seed % SHOWS.length];
  const caption = CAPTIONS[Math.floor(seed / 10) % CAPTIONS.length];
  const box = $('blunder'), board = box.querySelector('.bl-board'), fill = box.querySelector('.bl-fill');
  const toEl = box.querySelector('.bl-to');
  const at = (ms, f) => blTimers.push(setTimeout(f, ms));
  const MOVE = 1250, IMPACT = 1850;

  // État de départ : position avant le coup, barre à l'éval d'avant
  box.className = show.cls;
  box.querySelector('.bl-bar').classList.toggle('flipped', myColor === 'b');
  fill.style.transition = board.style.transition = 'none';
  fill.style.height = whitePct(before) + '%';
  board.style.transform = '';
  drawBoard(board, positions[i - 1].fen);
  const who = (mover === myColor ? 'Tu as joué ' : "L'adversaire a joué ") + p.san + '??';
  box.querySelector('.bl-title').textContent = show.titles[Math.floor(seed / 1000) % show.titles.length];
  box.querySelector('.bl-from').textContent = toEl.textContent = signedText(before);
  box.querySelector('.bl-who').textContent = who;
  box.querySelector('.bl-cap').textContent = caption;
  const drop = Math.round(Math.abs(whitePct(before) - whitePct(after)));
  box.querySelector('.bl-ticker span').textContent =
    `${who} · La barre s'effondre de ${drop} points · ${caption} · Stockfish refuse de commenter · `.repeat(2);
  box.hidden = false;
  void box.offsetWidth; // applique l'état de départ avant de réactiver les transitions

  const [x0, y0] = sqXY(from), [x1, y1] = sqXY(to);
  const dist = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
  at(300, () => { // zoom sur la pièce et sa destination
    board.style.transition = '';
    zoomTo(board, Math.max(1.3, Math.min(2.6, 7 / (dist + 2))), (x0 + x1) / 2 + 0.5, (y0 + y1) / 2 + 0.5);
  });
  at(MOVE, () => { // la pièce part (et glisse en tournant dans la variante peau de banane)
    const pc = board.querySelector(`piece[data-sq="${from}"]`);
    if (pc) {
      pc.classList.add('bl-moving');
      pc.style.transform = `translate(${x1 * 100}%, ${y1 * 100}%)` + (show.cls === 'v-slip' ? ' rotate(720deg)' : '');
    }
  });
  at(show.sound === 'slide' ? MOVE : IMPACT, () => sfx(show.sound));
  at(IMPACT, () => { // impact : position après le coup, zoom serré, la barre plonge
    drawBoard(board, p.fen);
    board.querySelector(`piece[data-sq="${to}"]`)?.classList.add('bl-hit');
    const burst = document.createElement('div');
    burst.className = 'bl-burst';
    burst.style.left = x1 * 12.5 + '%';
    burst.style.top = y1 * 12.5 + '%';
    board.appendChild(burst);
    zoomTo(board, 3.2, x1 + 0.5, y1 + 0.5);
    box.classList.add('impact');
    fill.style.transition = '';
    fill.style.height = whitePct(after) + '%';
    countTo(toEl, before.cp, after.cp, 1400);
  });
  if (show.cls === 'v-boom') at(IMPACT + 60, () => { // les pièces voisines sont soufflées
    for (const pc of board.querySelectorAll('piece')) {
      const [x, y] = sqXY(pc.dataset.sq);
      if (pc.dataset.sq === to || Math.max(Math.abs(x - x1), Math.abs(y - y1)) > 2) continue;
      const a = Math.atan2(y - y1, x - x1), d = 4 + Math.random() * 3;
      pc.classList.add('bl-fly');
      pc.style.transform = `translate(${(x + Math.cos(a) * d) * 100}%, ${(y + Math.sin(a) * d) * 100}%) rotate(${(Math.random() - 0.5) * 900}deg)`;
    }
  });
  at(IMPACT + 1500, () => { toEl.textContent = signedText(after); });
  at(BLUNDER_MS - 400, () => box.classList.add('out'));
  at(BLUNDER_MS, endBlunder);
}

function stopBlunder() {
  blTimers.forEach(clearTimeout);
  blTimers = [];
  blPaused = false;
  $('blunder').hidden = true;
}

function endBlunder() {
  const resume = blPaused && !over;
  stopBlunder();
  if (resume) runStart = Date.now();
  refreshBoard();
}

// Passer l'animation ne cache que l'image : la pendule reste en pause jusqu'à la fin prévue,
// pour que les deux joueurs gardent le même temps
function skipBlunder() { $('blunder').hidden = true; refreshBoard(); }

/* ---------- Événements UI ---------- */
const presets = document.querySelectorAll('.presets button');
function syncPresets() {
  for (const b of presets) b.setAttribute('aria-pressed', +b.dataset.min === +$('tc-min').value && +b.dataset.inc === +$('tc-inc').value);
}
for (const b of presets) b.onclick = () => { $('tc-min').value = b.dataset.min; $('tc-inc').value = b.dataset.inc; syncPresets(); };
$('tc-min').oninput = $('tc-inc').oninput = syncPresets;
syncPresets();
$('btn-create').onclick = createRoom;
$('join-form').onsubmit = (e) => { e.preventDefault(); joinRoom($('code-input').value); };
$('btn-cancel').onclick = () => location.assign(location.pathname);
$('btn-leave').onclick = () => location.assign(location.pathname);
$('btn-copy').onclick = async () => {
  const url = `${location.origin}${location.pathname}?room=${$('room-code').textContent}`;
  try { await navigator.clipboard.writeText(url); $('btn-copy').textContent = 'Lien copié ✓'; }
  catch { prompt('Copie ce lien :', url); }
};
$('btn-resign').onclick = () => {
  if (over || !confirm('Abandonner la partie ?')) return;
  send({ t: 'resign' });
  over = true;
  evaluator.stop();
  setStatus('Tu as abandonné.');
  finishUI();
};
$('btn-rematch').onclick = () => {
  iWantRematch = true;
  send({ t: 'rematch' });
  if (theyWantRematch) rematch(); else { setStatus('Revanche demandée…'); updateButtons(); }
};

$('chat-form').onsubmit = (e) => {
  e.preventDefault();
  const text = $('chat-input').value.trim();
  if (!text || !conn || !conn.open) return;
  send({ t: 'chat', text });
  addChat('Toi', text);
  $('chat-input').value = '';
};
$('nav-first').onclick = () => goTo(0);
$('nav-prev').onclick = () => goTo(view - 1);
$('nav-next').onclick = () => goTo(view + 1);
$('nav-last').onclick = () => goTo(positions.length - 1);
$('blunder').onclick = skipBlunder;
const muteBtn = document.querySelector('.bl-mute');
function showMute() {
  muteBtn.textContent = muted ? '🔇' : '🔊';
  muteBtn.setAttribute('aria-label', muted ? 'Activer le son' : 'Couper le son');
}
muteBtn.onclick = (e) => {
  e.stopPropagation(); // ne passe pas l'animation
  muted = !muted;
  try { localStorage.setItem('chessbar-muted', muted ? '1' : ''); } catch {}
  if (audio) muted ? audio.suspend() : audio.resume();
  showMute();
};
showMute();
document.addEventListener('keydown', (e) => {
  if (!$('blunder').hidden) { if (e.key === 'Escape' || e.key === ' ') { e.preventDefault(); skipBlunder(); } return; }
  if ($('game').hidden || !$('promo').hidden || e.target.tagName === 'INPUT') return;
  const to = { ArrowLeft: view - 1, ArrowRight: view + 1, ArrowUp: 0, ArrowDown: positions.length - 1 }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  goTo(to);
});
setInterval(tick, 100);

// Lien d'invitation ?room=CODE
const invited = new URLSearchParams(location.search).get('room');
if (invited) { $('code-input').value = invited.toUpperCase(); joinRoom(invited); }
