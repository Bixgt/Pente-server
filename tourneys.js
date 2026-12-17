/* PENTE · torneos online (servidor).
 * Los torneos duran días: cada cambio se guarda en un almacén (Supabase en producción, memoria en las pruebas) y se vuelve a cargar cuando alguien
 * se conecta, así que sobreviven a que Render duerma o se reinicie. Lo que NO se guarda: las partidas en juego (se vuelven a jugar) y quién está conectado.
 * El motor (cruces, tabla, quién sigue) es el mismo del cliente: pente-tournament.js. Acá solo se coordina la gente y las salas.
 *
 * Mensajes del cliente (todos llevan code y, salvo tcreate/tjoin, el token de quien los manda):
 *   tcreate {name, cfg:{format,bestOf,minDuels,cut}, game:{variant,blitz,bullet,tournamentRule,exactFive,size,timer}, pname, jwt, dev}
 *   tjoin {code, name, jwt}      trejoin {code, token}      tleave      tclose (organizador)
 *   tinvite {to: uid de un amigo, jwt, avatar, country}  (organizador, o cualquier participante si inv.all; mientras está abierto)
 *   tinvcfg {all, only, acct}  (organizador, mientras está abierto): acct = solo con cuenta; all = los participantes también pueden invitar; only = solo se entra con invitación (el código no sirve)
 *   tgame {game} (organizador, antes o durante: cambia las reglas de las partidas que falten; avisa con {t:'tgame', game})
 *   (tplay avisa al rival con {t:'tcall', duel, from}) tstart (organizador)   tcfg {cfg} (organizador: antes de empezar, o ya empezado pero sin ninguna partida jugada → se rearma el cuadro; avisa con {t:'tcfg', cfg})   tplay {duel}   tunplay {duel}
 *   tforfeit {duel, winner} (organizador)                   twithdraw {pid} (uno mismo o el organizador)
 * Del servidor: tsnap (foto completa, a cada participante con lo suyo), terror {code}, tinvite, tinviteRes, tclosed.
 * Cuando los dos de un duelo tocan "Jugar", el servidor arma una sala con los dos sentados y le pone a cada uno en tsnap.go
 * { code, token, you } para que entre con un rejoin normal. Al terminar la partida, el resultado se carga solo.
 *
 * Almacén (ctx.store): get(code) → {…}|null · put(code, {owner, status, data}) · del(code) · openByOwner(dev) → [codes] · prune(cutoffMs). Todo devuelve promesas. */
'use strict';
const PT = require('./pente-tournament.js');
const crypto = require('crypto');

const MAX_TOURNEYS = 200, MAX_PLAYERS = 32, NAME_MAX = 40, MAX_VIEWERS = 100, CHAT_KEEP = 60, CHAT_GAP_MS = 700;
const KEEP_MS = 45 * 24 * 3600e3, EVICT_MS = 30 * 60e3;      // en el almacén se conserva 45 días sin actividad; de la memoria se descarga a los 30 min sin nadie conectado

module.exports = function makeTourneys(ctx) {
  const { send, cleanName, cleanDev, cleanChat, newToken, newCode, presence, friendsDb, dailyUid, makeRoom, rooms, store, closeRoom } = ctx;
  const pusher = ctx.push || { enabled: false, send: async () => 0, broadcast: async () => 0 }, pushOnce = ctx.pushOnce || (() => true);
  const map = new Map(), loading = new Map(), safe = (p) => Promise.resolve(p).catch(() => null);
  let lastPrune = 0;
  const err = (ws, code, detail) => send(ws, { t: 'terror', code, detail });
  const tname = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
  const byPid = (T, pid) => T.players.find((p) => p.pid === pid);
  const findDuel = (S, id) => { let d = null; S.rounds.forEach((r) => r.duels.forEach((x) => { if (x.id === id) d = x; })); return d; };
  const codeOf = (c) => String(c || '').toUpperCase().trim();

  /* ---------- guardar / cargar ---------- */
  function pack(T) {          // lo que se guarda (sin conexiones, sin partidas en juego)
    return { code: T.code, owner: T.owner, name: T.name, status: T.status, cfg: T.cfg, game: T.game, inv: T.inv, invited: T.invited, seq: T.seq, orgPid: T.orgPid, ev: T.ev || null, S: T.S, created: T.created, last: T.last, chat: (T.chat || []).slice(-CHAT_KEEP),
      players: T.players.map((p) => ({ pid: p.pid, name: p.name, uid: p.uid, token: p.token, spec: !!p.spec })) };
  }
  function hydrate(d) {
    return { code: d.code, owner: d.owner || '', name: d.name, status: d.status, cfg: d.cfg, game: d.game, inv: cleanInv(d.inv), invited: Array.isArray(d.invited) ? d.invited.slice(0, MAX_PLAYERS * 4) : [], seq: d.seq || 0, orgPid: d.orgPid, ev: d.ev || null, S: d.S || null, created: d.created || Date.now(), last: d.last || Date.now(), touched: Date.now(),
      players: (d.players || []).map((p) => ({ pid: p.pid, name: p.name, uid: p.uid || '', token: p.token, spec: !!p.spec, ws: null, go: null })), ready: {}, rooms: {}, note: '', viewers: new Set(), chat: Array.isArray(d.chat) ? d.chat.slice(-CHAT_KEEP) : [], chatSeq: Array.isArray(d.chat) && d.chat.length ? d.chat[d.chat.length - 1].n || d.chat.length : 0 };
  }
  function save(T) { T.last = Date.now(); return safe(store.put(T.code, { owner: T.owner, status: T.status, data: pack(T) })); }
  function load(code) {
    code = codeOf(code); if (!/^[A-Z0-9]{5}$/.test(code)) return Promise.resolve(null);
    if (map.has(code)) return Promise.resolve(map.get(code));
    if (loading.has(code)) return loading.get(code);
    const pr = safe(store.get(code)).then((d) => {
      loading.delete(code);
      if (!d || typeof d !== 'object' || !d.code || !Array.isArray(d.players)) return null;
      const T = map.get(code) || hydrate(d); map.set(code, T); return T;
    });
    loading.set(code, pr); return pr;
  }

  function readyOf(T) { const o = {}; Object.keys(T.ready).forEach((k) => { if (T.ready[k].size) o[k] = [...T.ready[k]]; }); return o; }
  function watchOf(T) { const o = {}; Object.keys(T.rooms).forEach((id) => { const r = rooms.get(T.rooms[id]); if (r && !r.over) o[id] = r.code; }); return o; }      // duelo → sala en juego (para mirarla)
  function canWatch(code, msg) { const T = map.get(codeOf(code)); return !!T && (T.players.some((x) => x.token === String((msg && msg.ttoken) || '')) || (!T.inv.only && codeOf(msg && msg.tcode) === T.code)); }      // se mira una partida del torneo con el token de un participante o, sin ser parte, con el código del torneo (el link)
  function snap(T, p) {
    let S = null; if (T.S) { S = JSON.parse(JSON.stringify(T.S)); S.log = []; }
    const live = p && p.go && rooms.get(p.go.code) && !rooms.get(p.go.code).over ? p.go : null;
    return {
      t: 'tsnap', code: T.code, name: T.name, status: T.status, org: T.orgPid, ev: T.ev ? Object.assign({}, T.ev, { now: Date.now() }) : null, inv: T.inv, you: p ? { pid: p.pid, org: p.pid === T.orgPid } : null,
      players: T.players.map((x) => ({ pid: x.pid, name: x.name, online: !!x.ws, acct: !!x.uid, spec: !!x.spec })),
      cfg: T.cfg, game: T.game, S, ready: readyOf(T), playing: Object.keys(T.rooms), watch: watchOf(T), go: live, note: T.note || '', chat: T.chat || [], viewers: T.viewers ? T.viewers.size : 0
    };
  }
  function push(T) { T.touched = Date.now(); T.players.forEach((p) => { if (p.ws) send(p.ws, snap(T, p)); }); if (T.viewers.size) { const v = snap(T, null); T.viewers.forEach((w) => send(w, v)); } }
  const commit = (T) => save(T).then(() => push(T));      // cambio de verdad (se guarda y se avisa); push solo = cambio de presencia o de partida en juego
  async function auth(ws, msg) {
    const T = await load(msg.code);
    if (!T) { err(ws, 'TN_NOT_FOUND'); return null; }
    const p = T.players.find((x) => x.token === String(msg.token || ''));
    if (!p) { err(ws, 'BAD_TOKEN'); return null; }
    return { T, p };
  }
  async function orgOnly(ws, msg) { const a = await auth(ws, msg); if (!a) return null; if (a.p.pid !== a.T.orgPid) { err(ws, 'NOT_ORGANIZER'); return null; } return a; }
  function bind(T, p, ws) { if (p.ws && p.ws !== ws) { try { p.ws.close(4000, 'replaced'); } catch (e) {} } p.ws = ws; ws.tn = { code: T.code, pid: p.pid }; }

  async function closeNow(T, why) {
    map.delete(T.code); await safe(store.del(T.code));
    T.players.forEach((p) => { if (p.ws) { send(p.ws, { t: 'tclosed', code: T.code, why }); p.ws.tn = null; } });
  }
  async function closeOwned(dev) {
    const codes = (await safe(store.openByOwner(dev))) || [];
    map.forEach((T) => { if (T.owner === dev && T.status === 'open' && !codes.includes(T.code)) codes.push(T.code); });
    for (const c of codes) { const T = await load(c); if (T && T.owner === dev && T.status === 'open') await closeNow(T, 'replaced'); }
  }

  function cleanCfg(c) {
    c = c && typeof c === 'object' ? c : {};
    const n = Math.floor(Number(c.minDuels));
    return {
      name: tname(c.name) || 'Torneo de Pente', format: PT.FORMATS.includes(c.format) ? c.format : 'swiss_cut',
      bestOf: PT.BEST_OF.includes(Number(c.bestOf)) ? Number(c.bestOf) : 3, minDuels: n >= 1 && n <= 63 ? n : 2, cut: [2, 4, 8, 16].includes(Number(c.cut)) ? Number(c.cut) : 4, third: !!c.third
    };
  }
  const cleanInv = (v) => ({ all: !!(v && v.all), only: !!(v && v.only), acct: !!(v && v.acct) });      // acct = solo entran jugadores con cuenta
  function addPlayer(T, ws, name, uid) {
    const low = name.toLowerCase();
    if (uid) { const same = T.players.find((x) => x.uid === uid); if (same) { bind(T, same, ws); return same; } }
    if (T.players.filter((x) => !x.spec).length >= MAX_PLAYERS) { err(ws, 'TN_FULL'); return null; }
    if (T.players.some((x) => x.name.toLowerCase() === low)) { err(ws, 'TN_NAME'); return null; }
    const p = { pid: 'p' + (++T.seq), name, uid: uid || '', token: newToken(), ws: null, go: null };
    T.players.push(p); bind(T, p, ws); return p;
  }

  async function onCreate(ws, msg) {
    if (ws.tn) return err(ws, 'ALREADY_IN_TOURNEY');
    if (map.size >= MAX_TOURNEYS) return err(ws, 'SERVER_BUSY');
    let code = null; for (let i = 0; i < 20 && !code; i++) { const c = newCode(map); if (c && !(await load(c))) code = c; }
    if (!code) return err(ws, 'SERVER_BUSY');
    const dev = cleanDev(msg.dev); if (dev) await closeOwned(dev);
    const cfg = cleanCfg(Object.assign({}, msg.cfg, { name: msg.name != null ? msg.name : (msg.cfg || {}).name }));
    const uid = await safe(dailyUid(ws, msg.jwt));
    if (ws.readyState !== 1 || ws.tn) return;
    const T = { code, owner: dev, name: cfg.name, status: 'open', cfg, game: ctx.cleanOpts(Object.assign({}, msg.game, { players: 2, ffa: false })), inv: cleanInv(msg.inv), invited: [], players: [], seq: 0, orgPid: '', S: null, ready: {}, rooms: {}, viewers: new Set(), chat: [], chatSeq: 0, created: Date.now(), last: Date.now(), touched: Date.now(), note: '' };
    map.set(code, T);
    const p = addPlayer(T, ws, cleanName(msg.pname, 'Organizador'), uid); if (!p) { map.delete(code); return; }
    T.orgPid = p.pid; if (msg.orgPlays === false) p.spec = true;           // el organizador puede solo gestionar: no entra al sorteo ni a los cruces
    await save(T);
    send(ws, { t: 'tjoined', code, token: p.token, pid: p.pid, org: true });
    push(T);
  }
  async function onJoin(ws, msg) {
    const T = await load(msg.code);
    if (!T) return err(ws, 'TN_NOT_FOUND');
    if (ws.tn && ws.tn.code !== T.code) return err(ws, 'ALREADY_IN_TOURNEY');
    const uid = await safe(dailyUid(ws, msg.jwt));
    if (ws.readyState !== 1) return;
    const pname0 = cleanName(msg.name, '');
    let known = uid && T.players.find((x) => x.uid === uid);          // la misma cuenta vuelve a entrar: es la misma persona (también con el torneo ya empezado)
    if (uid && !known && pname0 && !T.players.some((x) => x.uid === uid)) {      // te inscribiste sin sesión (sin que quedara tu cuenta) y ahora entrás con ella: el lugar con tu mismo nombre pasa a ser de tu cuenta
      const cand = T.players.filter((x) => !x.uid && !x.spec && x.name.toLowerCase() === pname0.toLowerCase());
      if (cand.length === 1 && adoptAccount(T, cand[0], uid, pname0)) { known = cand[0]; await save(T); }
    }
    if (T.status !== 'open' && !known) return err(ws, 'TN_STARTED');
    if (T.inv.only && !known && !(uid && T.invited.includes(uid))) return err(ws, 'TN_INVITE_ONLY');
    if (T.inv.acct && !known && !uid) return err(ws, 'TN_NEED_ACCOUNT');                          // solo con cuenta: los invitados sin sesión no entran      // solo por invitación: el código no alcanza
    const pname = cleanName(msg.name, 'Jugador');
    if (!known && !uid && /^invitado\s*\d*$/i.test(pname)) return err(ws, 'TN_NEED_NAME');     // sin cuenta: hace falta un nombre propio para distinguirse
    const fresh = !known, p = known ? (bind(T, known, ws), known) : addPlayer(T, ws, pname, uid);
    if (!p) return;
    if (fresh) await save(T);
    send(ws, { t: 'tjoined', code: T.code, token: p.token, pid: p.pid, org: p.pid === T.orgPid });
    push(T);
  }
  /* Si alguien entró como invitado y después inició sesión, su lugar en el torneo pasa a ser de su cuenta y toma su nombre real
   * (siempre que ese nombre no lo tenga ya otro jugador del torneo). */
  function adoptAccount(T, p, uid, rawName) {
    let changed = false;
    if (uid && !p.uid && !T.players.some((x) => x !== p && x.uid === uid)) { p.uid = uid; changed = true; }
    const nm = typeof rawName === 'string' ? cleanName(rawName, '') : '';
    if (uid && p.uid === uid && nm && nm !== p.name && !T.players.some((x) => x !== p && x.name.toLowerCase() === nm.toLowerCase())) {
      p.name = nm; const q = T.S && T.S.players && T.S.players.find((x) => x.id === p.pid); if (q) q.name = nm; changed = true;
    }
    return changed;
  }
  async function onRejoin(ws, msg) {
    const a = await auth(ws, msg); if (!a) return;
    if (msg.jwt) { const uid = await safe(dailyUid(ws, msg.jwt)); if (uid && adoptAccount(a.T, a.p, uid, msg.name)) await save(a.T); }
    bind(a.T, a.p, ws); send(ws, { t: 'tjoined', code: a.T.code, token: a.p.token, pid: a.p.pid, org: a.p.pid === a.T.orgPid });
    push(a.T);
  }
  async function onStart(ws, msg) {
    const a = await orgOnly(ws, msg); if (!a) return; const T = a.T;
    if (T.status !== 'open') return err(ws, 'TN_STARTED');
    const order = PT.shuffle(T.players.filter((p) => !p.spec).map((p) => p.pid), Math.floor(Math.random() * 1e6) + 1);          // sorteo de cabezas de serie
    let S;
    try { S = PT.create(T.cfg, order.map((pid) => ({ id: pid, name: byPid(T, pid).name }))); } catch (e) { return err(ws, 'TN_INVALID', String(e.message || '').slice(0, 200)); }
    T.S = S; T.status = S.status === 'finished' ? 'finished' : 'running'; await commit(T);
  }
  async function onCfg(ws, msg) {                                      // el organizador corrige el formato mientras se juntan los participantes (p. ej. aplicar una sugerencia)
    const a = await orgOnly(ws, msg); if (!a) return; const T = a.T;
    const noGames = T.status === 'running' && T.S && !Object.keys(T.rooms).length && T.S.rounds.every((r) => r.duels.every((d) => d.bye || !(d.games && d.games.length)));
    if (T.status !== 'open' && !noGames) return err(ws, 'TN_STARTED');
    const cfg = cleanCfg(Object.assign({}, msg.cfg, { name: T.cfg.name }));
    if (T.status === 'open') { T.cfg = cfg; return commit(T); }
    /* Ya arrancó pero todavía no se jugó ninguna partida: se puede cambiar el formato, el mínimo de duelos y el mejor de; se rearma el cuadro con los mismos participantes y orden. */
    const wd = new Set(T.S.withdrawn || []);
    let S; try { S = PT.create(cfg, T.S.players.filter((p) => !wd.has(p.id)).map((p) => ({ id: p.id, name: p.name }))); } catch (e) { return err(ws, 'TN_INVALID', String(e.message || '').slice(0, 200)); }
    T.cfg = cfg; T.S = S; T.ready = {}; T.status = S.status === 'finished' ? 'finished' : 'running'; await commit(T);
    T.players.forEach((p) => { if (p.ws && p.pid !== T.orgPid) send(p.ws, { t: 'tcfg', cfg: { format: cfg.format, bestOf: cfg.bestOf, minDuels: cfg.minDuels, cut: cfg.cut } }); });
  }
  /* El organizador cambia las reglas de las partidas con el torneo ya creado (antes o durante). Rige para las partidas que todavía no empezaron;
   * las que están en juego terminan con las reglas con las que arrancaron. El formato (eliminación, mejor de, etc.) sí queda fijo una vez que empieza. */
  async function onGame(ws, msg) {
    const a = await orgOnly(ws, msg); if (!a) return; const T = a.T;
    if (T.status !== 'open' && T.status !== 'running') return err(ws, 'TN_STARTED');
    const before = JSON.stringify(T.game); T.game = ctx.cleanOpts(Object.assign({}, msg.game, { players: 2, ffa: false }));
    if (JSON.stringify(T.game) === before) return push(T);
    await commit(T);
    T.players.forEach((p) => { if (p.ws && p.pid !== T.orgPid) send(p.ws, { t: 'tgame', game: { size: T.game.size, variant: T.game.variant, blitz: !!T.game.blitz, bullet: !!T.game.bullet } }); });     // avisa a los demás
  }
  async function onPlay(ws, msg) {
    const a = await auth(ws, msg); if (!a) return; const { T, p } = a;
    if (T.status !== 'running') return err(ws, 'TN_NOT_RUNNING');
    const d = findDuel(T.S, String(msg.duel || ''));
    if (!d || d.status === 'done' || d.bye || !d.a || !d.b || (d.a !== p.pid && d.b !== p.pid) || PT.blocked(T.S, d)) return err(ws, 'TN_BAD_DUEL');      // (la final espera al partido por el 3.er puesto)
    if (T.rooms[d.id] && rooms.get(T.rooms[d.id]) && !rooms.get(T.rooms[d.id]).over) { push(T); return; }       // ya hay una partida en juego: se vuelve a mandar su acceso
    if (roundWait(T.S, d.id)) return err(ws, 'TN_WAIT_ROUND');      // la fecha siguiente no se juega hasta que terminen todos los duelos de la anterior
    delete T.rooms[d.id];
    const set = T.ready[d.id] || (T.ready[d.id] = new Set()), fresh = !set.has(p.pid); set.add(p.pid);
    if (set.has(d.a) && set.has(d.b)) startGame(T, d);
    else if (fresh) { const rv = byPid(T, d.a === p.pid ? d.b : d.a); if (rv && rv.ws) send(rv.ws, { t: 'tcall', duel: d.id, from: p.name, code: T.code }); }      // le avisa al rival que ya está listo
    push(T);
  }
  function roundWait(S, duelId) {
    for (let i = 0; i < S.rounds.length; i++) {
      if (!S.rounds[i].duels.some((x) => x.id === duelId)) continue;
      return i > 0 && !S.rounds[i - 1].duels.every((x) => x.status === 'done');
    }
    return false;
  }
  function startGame(T, d) {
    /* Partida que decide el duelo (1-1 en un mejor de 3, 2-2 en un mejor de 5...): quién empieza se sortea (lo tira el servidor). Si no, se alterna. */
    const n = (T.S.cfg.bestOf + 1) / 2, decider = T.S.cfg.bestOf > 1 && d.score && d.score.a === n - 1 && d.score.b === n - 1;
    const first = decider ? (crypto.randomInt(2) ? d.a : d.b) : PT.opener(d, d.games.length), second = first === d.a ? d.b : d.a, pf = byPid(T, first), ps = byPid(T, second);
    const tk = [newToken(), newToken()];
    const room = makeRoom(T.game, [{ name: pf.name, uid: pf.uid, token: tk[0] }, { name: ps.name, uid: ps.uid, token: tk[1] }], { code: T.code, duelId: d.id, pids: { 1: first, 2: second } });
    if (!room) { T.note = 'busy'; return; }
    T.rooms[d.id] = room.code; T.ready[d.id] = new Set(); T.note = '';
    pf.go = { code: room.code, token: tk[0], you: 1 }; ps.go = { code: room.code, token: tk[1], you: 2 };
    if (decider) { pf.go.coin = 1; ps.go.coin = 1; }                                  // el cliente muestra la moneda una vez
  }
  async function onUnplay(ws, msg) { const a = await auth(ws, msg); if (!a) return; const s = a.T.ready[String(msg.duel || '')]; if (s) s.delete(a.p.pid); push(a.T); }

  /* La partida de una sala de torneo terminó: se carga el resultado en el duelo (una partida a la vez). Un empate se vuelve a jugar. */
  function gameOver(room, winner) {
    const tr = room.tourney; if (!tr) return;
    const T = map.get(tr.code); if (!T || !T.S) return;
    delete T.rooms[tr.duelId]; T.players.forEach((p) => { if (p.go && p.go.code === room.code) p.go = null; });
    const tell = (more) => { room.tnext = !!more; [1, 2].forEach((s) => { const x = room.seats && room.seats[s]; if (x && x.ws) send(x.ws, { t: 'tnext', more: !!more }); }); };      // ¿el duelo sigue? entonces en la pantalla final aparece el botón de revancha
    const pid = tr.pids[winner], d = findDuel(T.S, tr.duelId);
    if (!pid) { tell(true); T.note = 'draw'; if (T.ev && T.ev.dl) T.ev.dl[tr.duelId] = Date.now() + EV_WAIT_NEXT; push(T); return; }
    if (d && d.status !== 'done') {
      try { T.S = PT.recordGames(T.S, d.id, d.games.concat([pid])); T.note = ''; } catch (e) { /* ya lo había resuelto el organizador */ }
      if (T.S.status === 'finished') T.status = 'finished';
    }
    const dd = findDuel(T.S, tr.duelId); tell(!!dd && dd.status !== 'done' && T.status === 'running');
    commit(T);
  }
  /* Revancha desde la pantalla final de una partida de torneo: cuenta como «Jugar» de ese jugador; con los dos listos arranca la siguiente partida del duelo. */
  function rematch(room, seat) {
    const tr = room.tourney, T = tr && map.get(tr.code); if (!T || !T.S || T.status !== 'running') return false;
    const d = findDuel(T.S, tr.duelId); if (!d || d.status === 'done' || d.bye || !d.a || !d.b || T.rooms[d.id]) return false;
    const pid = tr.pids[seat]; if (!pid || (pid !== d.a && pid !== d.b)) return false;
    const set = T.ready[d.id] || (T.ready[d.id] = new Set()), fresh = !set.has(pid); set.add(pid);
    if (set.has(d.a) && set.has(d.b)) startGame(T, d);
    else if (fresh) { const rv = byPid(T, d.a === pid ? d.b : d.a), me = byPid(T, pid); if (rv && rv.ws && me) send(rv.ws, { t: 'tcall', duel: d.id, from: me.name, code: T.code }); }
    push(T); return true;
  }
  async function onForfeit(ws, msg) {
    const a = await orgOnly(ws, msg); if (!a) return; const T = a.T;
    if (T.status !== 'running') return err(ws, 'TN_NOT_RUNNING');
    try { T.S = PT.forfeit(T.S, String(msg.duel || ''), String(msg.winner || '')); } catch (e) { return err(ws, 'TN_BAD_DUEL', String(e.message || '').slice(0, 120)); }
    dropGame(T, String(msg.duel)); if (T.S.status === 'finished') T.status = 'finished'; await commit(T);
  }
  /* Poderes del organizador sobre los duelos (todos solo con el torneo en curso). Cada cambio rearma lo que dependa de él y avisa a todos. */
  function dropGame(T, duelId) {                                         // cierra la partida en juego de un duelo (si hay) y la desconecta del torneo
    const code = T.rooms[duelId]; delete T.rooms[duelId]; if (T.ready[duelId]) T.ready[duelId] = new Set();
    const room = code && rooms.get(code); if (room && closeRoom) closeRoom(room);
    T.players.forEach((p) => { if (p.go && (!code || p.go.code === code)) p.go = null; });
  }
  function dropAll(T) { Object.keys(T.rooms).forEach((id) => dropGame(T, id)); T.ready = {}; T.players.forEach((p) => { p.go = null; }); }
  const syncStatus = (T) => { T.status = T.S && T.S.status === 'finished' ? 'finished' : 'running'; };
  async function onResult(ws, msg) {                                     // carga el resultado de un duelo a mano: games = quién ganó cada partida, en orden
    const a = await orgOnly(ws, msg); if (!a) return; const T = a.T;
    if (T.status !== 'running') return err(ws, 'TN_NOT_RUNNING');
    const duel = String(msg.duel || ''), games = Array.isArray(msg.games) ? msg.games.slice(0, 7).map(String) : null;
    if (!games || !games.length) return err(ws, 'BAD_REQUEST');
    try { T.S = PT.recordGames(T.S, duel, games); } catch (e) { return err(ws, 'TN_BAD_DUEL', String(e.message || '').slice(0, 120)); }
    dropGame(T, duel); syncStatus(T); await commit(T);
  }
  async function onUndo(ws, msg) {                                       // deshace la última acción cargada (resultado, victoria a mano o retiro)
    const a = await orgOnly(ws, msg); if (!a) return; const T = a.T;
    if (T.status !== 'running' && T.status !== 'finished') return err(ws, 'TN_NOT_RUNNING');
    if (!T.S || !T.S.log || !T.S.log.length) return err(ws, 'TN_NOTHING');
    try { T.S = PT.undo(T.S); } catch (e) { return err(ws, 'TN_BAD_DUEL', String(e.message || '').slice(0, 120)); }
    dropAll(T); syncStatus(T); await commit(T);
  }
  async function onRewind(ws, msg) {                                     // corrige un resultado: reabre el duelo y se pierde lo que venía después
    const a = await orgOnly(ws, msg); if (!a) return; const T = a.T;
    if (T.status !== 'running' && T.status !== 'finished') return err(ws, 'TN_NOT_RUNNING');
    try { T.S = PT.rewind(T.S, String(msg.duel || '')); } catch (e) { return err(ws, 'TN_BAD_DUEL', String(e.message || '').slice(0, 120)); }
    dropAll(T); syncStatus(T); await commit(T);
  }
  async function onCancelGame(ws, msg) {                                 // cancela la partida en juego de un duelo (el duelo queda pendiente, con lo ya jugado)
    const a = await orgOnly(ws, msg); if (!a) return; const T = a.T;
    if (T.status !== 'running') return err(ws, 'TN_NOT_RUNNING');
    const duel = String(msg.duel || ''); if (!T.rooms[duel]) return err(ws, 'TN_BAD_DUEL');
    dropGame(T, duel); await commit(T);
  }
  function removeFrom(T, pid) {
    if (T.status === 'open') { T.players = T.players.filter((p) => p.pid !== pid); return true; }
    if (T.status === 'running') { try { T.S = PT.withdraw(T.S, pid); if (T.S.status === 'finished') T.status = 'finished'; return true; } catch (e) { return false; } }
    return false;
  }
  async function onWithdraw(ws, msg) {
    const a = await auth(ws, msg); if (!a) return; const { T, p } = a;
    const pid = String(msg.pid || p.pid);
    if (pid !== p.pid && p.pid !== T.orgPid) return err(ws, 'NOT_ORGANIZER');
    if (pid === T.orgPid && T.status === 'open') return err(ws, 'ORG_CANNOT_LEAVE');
    const target = byPid(T, pid); if (!target) return err(ws, 'BAD_REQUEST');
    if (!removeFrom(T, pid)) return err(ws, 'TN_BAD_DUEL');
    if (target.ws) { send(target.ws, { t: 'tclosed', code: T.code, why: pid === p.pid ? 'left' : 'kicked' }); target.ws.tn = null; }
    Object.keys(T.ready).forEach((k) => T.ready[k].delete(pid));
    await commit(T);
  }
  async function onInvCfg(ws, msg) {                                   // el organizador decide quién puede invitar y si el torneo es solo por invitación
    const a = await orgOnly(ws, msg); if (!a) return; const T = a.T;
    if (T.status !== 'open') return err(ws, 'TN_STARTED');
    T.inv = cleanInv(msg); await commit(T);
  }
  async function onClose(ws, msg) { const a = await orgOnly(ws, msg); if (!a) return; await closeNow(a.T, 'owner'); }

  const AV_OK = /^[a-z][a-z0-9]{0,15}$|^c(\.[a-z]{3,12}){5}$/;
  async function onInvite(ws, msg) {
    const bad = (reason) => send(ws, { t: 'tinviteRes', ok: false, reason, to: String(msg.to || '') });
    const a = await auth(ws, msg); if (!a) return; const { T, p } = a;
    if (p.pid !== T.orgPid && !T.inv.all) return err(ws, 'NOT_ORGANIZER');
    if (T.status !== 'open') return bad('started');
    const now = Date.now(); if (now - (ws.lastTInvite || 0) < 800) return bad('rate'); ws.lastTInvite = now;
    const to = String(msg.to || ''); if (!/^[0-9a-f-]{36}$/i.test(to)) return bad('bad');
    if (T.players.some((x) => x.uid === to)) return bad('already');
    try {
      const from = await dailyUid(ws, msg.jwt);
      if (!from || from === to) return bad('bad');
      let friends = false; try { friends = await friendsDb.are(from, to); } catch (e) { return bad('error'); }
      if (!friends) return bad('notfriends');
      const live = [...(presence.get(to) || [])].filter((w) => w.readyState === 1);
      if (!live.length) {                                          // no está conectado: si activó los avisos, le llega al celular
        const n = pusher.enabled && pushOnce('tinv|' + T.code + '|' + to, 30000) ? await pusher.send(to, 'tourney', { title: p.name + ' te invitó a un torneo', body: T.name || 'Torneo de Pente', url: './?t=' + T.code, tag: 'tn-' + T.code }) : 0;
        if (!n) return bad('offline');
        if (!T.invited.includes(to)) { T.invited.push(to); if (T.invited.length > MAX_PLAYERS * 4) T.invited.shift(); await save(T); }
        return send(ws, { t: 'tinviteRes', ok: true, to, pushed: true });
      }
      const av = AV_OK.test(String(msg.avatar || '')) ? String(msg.avatar) : '', co = /^[A-Z]{2}$/.test(String(msg.country || '')) ? String(msg.country) : '';
      if (!T.invited.includes(to)) { T.invited.push(to); if (T.invited.length > MAX_PLAYERS * 4) T.invited.shift(); await save(T); }
      live.forEach((w) => send(w, { t: 'tinvite', code: T.code, name: T.name, from: { name: p.name, avatar: av, country: co }, cfg: T.cfg, game: { size: T.game.size, variant: T.game.variant, blitz: !!T.game.blitz, bullet: !!T.game.bullet } }));
      send(ws, { t: 'tinviteRes', ok: true, to });
    } catch (e) { bad('error'); }
  }

  /* Ver el torneo sin participar (con el código / el link): solo lectura, y desde ahí se miran las partidas en juego. */
  async function onSpectateT(ws, msg) {
    const T = await load(msg.code); if (!T) return err(ws, 'TN_NOT_FOUND');
    if (T.inv.only) return err(ws, 'TN_INVITE_ONLY');
    if (T.viewers.size >= MAX_VIEWERS && !T.viewers.has(ws)) return err(ws, 'TN_FULL');
    T.viewers.add(ws); ws.tv = T.code; T.touched = Date.now();
    send(ws, { t: 'tview', code: T.code, name: T.name }); send(ws, snap(T, null));
  }
  let chatTimer = null; const chatDirty = new Set();
  function saveChatSoon(T) { chatDirty.add(T); if (chatTimer) return; chatTimer = setTimeout(() => { chatTimer = null; const l = [...chatDirty]; chatDirty.clear(); l.forEach((x) => { if (map.get(x.code) === x) save(x); }); }, 4000); if (chatTimer.unref) chatTimer.unref(); }
  async function onChat(ws, msg) {
    const a = await auth(ws, msg); if (!a) return; const { T, p } = a;
    const text = cleanChat(msg.text); if (!text) return;
    const now = Date.now(); if (now - (ws.lastTChat || 0) < CHAT_GAP_MS) return err(ws, 'CHAT_RATE'); ws.lastTChat = now;
    const m = { n: ++T.chatSeq, pid: p.pid, name: p.name, text };
    T.chat.push(m); if (T.chat.length > CHAT_KEEP) T.chat.shift(); T.touched = now;
    const o = { t: 'tchat', code: T.code, m };
    T.players.forEach((x) => { if (x.ws) send(x.ws, o); }); T.viewers.forEach((w) => send(w, o)); saveChatSoon(T);
  }

  /* ---------- eventos fijos (viernes y sábado) ----------
   * Se abren solos a las 20:00 (hora Argentina), arrancan a las 21:00 (todas las partidas son bullet: 1 minuto por jugador) si hay al menos EV_MIN inscriptos (si no, se cancelan) y terminan a las 23:00.
   * No tienen organizador (orgPid vacío): los maneja el servidor. El código es fijo por día, así el reinicio de Render no los duplica.
   * Quien despierta al servidor (un ping a /health, o alguien que abre el menú) dispara tickEvents; si se durmió pasadas las 21:00 y ya había gente inscripta, arranca tarde. */
  const ART_MS = -3 * 3600e3, DAY_MS = 86400e3, EV_DAYS = [5, 6], EV_MIN = 4, EV_NAMES = { 5: 'Evento del viernes', 6: 'Evento del sábado' };
  const EV_WAIT_FIRST = 5 * 60e3, EV_WAIT_NEXT = 3 * 60e3, EV_GRACE = 90e3;      // tiempo para presentarse al duelo (5 min en la primera ronda, 3 en las demás)
  const EV_CFG = { name: '', format: 'swiss_cut', bestOf: 1, minDuels: 3, cut: 4, third: false };
  function evSlotOfDay(dayN) {
    const dow = (dayN + 4) % 7; if (!EV_DAYS.includes(dow)) return null;      // 1/1/1970 fue jueves
    const mid = dayN * DAY_MS - ART_MS;
    return { dow, code: 'E' + dayN.toString(36).toUpperCase().padStart(4, '0'), name: EV_NAMES[dow], openAt: mid + 20 * 3600e3, startAt: mid + 21 * 3600e3, endAt: mid + 23 * 3600e3 };
  }
  function evNext(now) {                                                          // el evento en curso o el próximo
    const d0 = Math.floor((now + ART_MS) / DAY_MS);
    for (let i = 0; i < 8; i++) { const s = evSlotOfDay(d0 + i); if (s && s.endAt > now) return s; }
    return null;
  }
  /* Presentarse al duelo: cada duelo jugable tiene un plazo. Si vence, gana quien tocó «Jugar» y está esperando; si no se presentó ninguno, quedan los dos fuera del evento. */
  async function evTimeouts(T, now) {
    const ev = T.ev, S0 = T.S; if (!ev || !S0) return;
    ev.dl = ev.dl || {}; let changed = false;
    const live = (id) => { const r = T.rooms[id] && rooms.get(T.rooms[id]); return !!(r && !r.over); };
    S0.rounds.forEach((r, ri) => r.duels.forEach((d) => {
      if (d.bye || d.status === 'done' || !d.a || !d.b || PT.blocked(S0, d) || roundWait(S0, d.id) || live(d.id)) return;
      if (!ev.dl[d.id]) { ev.dl[d.id] = now + (ri === 0 ? EV_WAIT_FIRST : EV_WAIT_NEXT); changed = true; }
    }));
    for (const id of Object.keys(ev.dl)) {
      const d = findDuel(T.S, id);
      if (!d || d.status === 'done' || d.bye) { delete ev.dl[id]; changed = true; continue; }
      if (live(id)) { ev.dl[id] = Math.max(ev.dl[id], now + EV_WAIT_NEXT); continue; }          // se está jugando: el plazo corre recién si termina en empate
      if (now < ev.dl[id]) continue;
      if (now - ev.dl[id] > EV_GRACE) { ev.dl[id] = now + 2 * 60e3; changed = true; continue; }      // el servidor estuvo dormido: nadie pudo presentarse, se da una prórroga
      const rd = T.ready[id] || new Set(), a = rd.has(d.a), b = rd.has(d.b);
      try {
        if (a !== b) T.S = PT.forfeit(T.S, id, a ? d.a : d.b);
        else T.S = PT.withdraw(PT.withdraw(T.S, d.a), d.b);
      } catch (e) { delete ev.dl[id]; continue; }
      delete ev.dl[id]; delete T.ready[id]; dropGame(T, id); changed = true;
    }
    if (changed) { syncStatus(T); await commit(T); }
  }
  const evDone = new Set(); let evBusy = false;
  async function tickEvents(now) {
    if (evBusy) return; evBusy = true;
    try {
      const slot = evSlotOfDay(Math.floor((now + ART_MS) / DAY_MS));
      if (!slot || now < slot.openAt || now >= slot.endAt || evDone.has(slot.code)) return;
      let T = await load(slot.code);
      if (!T) {
        if (now >= slot.startAt) { evDone.add(slot.code); return; }                // pasó la hora de arranque y nadie lo abrió: no hay evento
        const cfg = Object.assign({}, EV_CFG, { name: slot.name });
        T = { code: slot.code, owner: 'event', name: slot.name, status: 'open', cfg, game: ctx.cleanOpts({ variant: 'classic', bullet: true, players: 2, ffa: false }), inv: cleanInv({}), invited: [], players: [], seq: 0, orgPid: '', ev: { openAt: slot.openAt, startAt: slot.startAt, endAt: slot.endAt }, S: null, ready: {}, rooms: {}, viewers: new Set(), chat: [], chatSeq: 0, created: now, last: now, touched: now, note: '' };
        map.set(slot.code, T); await save(T);
      }
      T.touched = now;
      /* Recordatorio (una sola vez por evento): al abrirse la inscripción, una hora antes del arranque, se avisa a quienes tengan prendidos los avisos de torneos y todavía no se anotaron. */
      if (T.status === 'open' && T.ev && !T.ev.rem && pusher.enabled && now >= slot.openAt && now < slot.startAt - 10 * 60e3) {
        T.ev.rem = now; await save(T);                                        // se marca ANTES de mandar: si algo falla no se repite el aviso
        const mins = Math.round((slot.startAt - now) / 60e3), hs = new Date(slot.startAt + ART_MS).getUTCHours();
        const cuando = mins >= 55 ? 'En una hora' : 'En ' + mins + ' minutos';
        pusher.broadcast('tourney', { title: slot.name + ' a las ' + hs + ':00', body: cuando + ' comienza el evento. ¡No te olvides de unirte!', url: './?t=' + T.code, tag: 'ev-' + T.code }, T.players.map((p) => p.uid).filter(Boolean), 3000).catch(() => {});
      }
      if (T.status === 'open' && now >= slot.startAt) {
        const plr = T.players.filter((p) => !p.spec);
        if (plr.length < EV_MIN) { await closeNow(T, 'noplayers'); return; }
        const order = PT.shuffle(plr.map((p) => p.pid), Math.floor(Math.random() * 1e6) + 1);
        T.cfg = Object.assign({}, T.cfg, plr.length >= 6 ? { minDuels: 3, cut: 4 } : { minDuels: 2, cut: 2 });      // con pocos jugadores el suizo no da para 3 duelos
        try { T.S = PT.create(T.cfg, order.map((pid) => ({ id: pid, name: byPid(T, pid).name }))); } catch (e) { await closeNow(T, 'noplayers'); return; }
        T.status = T.S.status === 'finished' ? 'finished' : 'running'; await commit(T); await evTimeouts(T, now);
      } else if (T.status === 'running' && T.S) await evTimeouts(T, now);
      else if (T.status !== 'open') evDone.add(slot.code);
    } catch (e) { /* se reintenta en el próximo latido */ } finally { evBusy = false; }
  }
  async function onEvents(ws) {                                                   // qué evento viene (o está en curso) para la tarjeta del menú
    const now = Date.now(); await tickEvents(now);
    const s = evNext(now); if (!s) return send(ws, { t: 'tevents', ev: null });
    const T = await load(s.code), n = T && T.status === 'open' ? T.players.filter((p) => !p.spec).length : (T ? (T.S ? T.S.players.length : 0) : 0);
    send(ws, { t: 'tevents', ev: { code: s.code, name: s.name, openAt: s.openAt, startAt: s.startAt, endAt: s.endAt, min: EV_MIN, exists: !!T, status: T ? T.status : 'pending', players: n, now } });
  }

  const HANDLERS = { tevents: onEvents, tchat: onChat, tspectate: onSpectateT, tcreate: onCreate, tjoin: onJoin, trejoin: onRejoin, tstart: onStart, tcfg: onCfg, tgame: onGame, tplay: onPlay, tunplay: onUnplay, tforfeit: onForfeit, tresult: onResult, tundo: onUndo, trewind: onRewind, tcancel: onCancelGame, twithdraw: onWithdraw, tleave: onWithdraw, tclose: onClose, tinvite: onInvite, tinvcfg: onInvCfg };
  function handle(ws, msg) {
    const h = HANDLERS[msg.t]; if (!h) return false;
    Promise.resolve().then(() => h(ws, msg)).catch(() => err(ws, 'SERVER_ERROR'));
    return true;
  }
  function onSocketClose(ws) {
    if (ws.tv) { const V = map.get(ws.tv); if (V) V.viewers.delete(ws); ws.tv = null; }
    const k = ws.tn; if (!k) return; const T = map.get(k.code); if (!T) return;
    const p = byPid(T, k.pid); if (p && p.ws === ws) { p.ws = null; push(T); }
  }
  /* Cada tanto: se descargan de la memoria los torneos sin nadie conectado (siguen guardados) y se borran los viejos del almacén. */
  function sweep(now) {
    tickEvents(now);
    map.forEach((T, code) => { if (now - T.touched > EVICT_MS && !T.players.some((p) => p.ws) && !Object.keys(T.rooms).length) map.delete(code); });
    if (now - lastPrune > 6 * 3600e3) { lastPrune = now; safe(store.prune(now - KEEP_MS)); }
  }

  /* Marcador de la serie de un duelo: partidas ganadas por cada asiento de esta sala (las anteriores del duelo + las que ya sumó el torneo). */
  function duelScore(room) {
    const tr = room.tourney, T = tr && map.get(tr.code), d = T && T.S && findDuel(T.S, tr.duelId), o = { 1: 0, 2: 0 };
    if (d) (d.games || []).forEach((w) => { if (w === tr.pids[1]) o[1]++; else if (w === tr.pids[2]) o[2]++; });
    return o;
  }
  return { handle, onSocketClose, gameOver, rematch, sweep, map, canWatch, duelScore };
};
