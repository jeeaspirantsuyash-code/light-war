const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());
app.get('/healthz', (_req, res) => res.json({ ok: true, service: 'LIGHT WARS AR backend' }));
app.get('/api/rooms/:code/qr', async (req, res) => {
  const url = `https://light-war.onrender.com/?room=${encodeURIComponent(req.params.code.toUpperCase())}`;
  try { res.json({ qrDataUrl: await QRCode.toDataURL(url) }); }
  catch { res.status(500).json({ error: 'QR generation failed' }); }
});
const leaderboard = new Map();
app.get('/api/leaderboard', (_req, res) => res.json({ leaderboard: [...leaderboard.values()].sort((a,b) => b.score-a.score).slice(0,50) }));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
const rooms = new Map();
const timers = new Map();
const code = () => Math.random().toString(36).slice(2,8).toUpperCase();
const publicPlayer = p => ({ playerId:p.playerId, name:p.name, avatar:p.avatar, markerId:p.markerId, team:p.team, hp:p.hp, maxHp:p.maxHp, shield:p.shield, status:p.status, connected:p.connected, eliminations:p.eliminations, assists:p.assists, damageDealt:p.damageDealt, revivesPerformed:p.revivesPerformed, score:p.score });
function state(r) {
  return { roomCode:r.code, config:r.config, status:r.status, remainingSec:r.remainingSec, scores:r.scores, players:[...r.players.values()].map(publicPlayer) };
}
function broadcast(r) { io.to(r.code).emit('room:state', state(r)); }
function ack(cb, data) { if (typeof cb === 'function') cb(data); }
function getRoom(socket) { return socket.data.roomCode && rooms.get(socket.data.roomCode); }
function endMatch(r) {
  if (r.status !== 'ACTIVE') return;
  r.status = 'ENDED'; clearInterval(timers.get(r.code)); timers.delete(r.code);
  const standings = [...r.players.values()].map(p => ({ playerName:p.name, team:p.team, score:p.score, eliminations:p.eliminations, assists:p.assists, damageDealt:p.damageDealt, revivesPerformed:p.revivesPerformed, accuracy:0 })).sort((a,b)=>b.score-a.score);
  const aliveTeams = [...new Set([...r.players.values()].filter(p=>p.status!=='ELIMINATED').map(p=>p.team))];
  const winningTeam = r.config.mode === 'solo_deathmatch' || r.config.mode === 'free_for_all' ? (standings[0]?.playerName || 'Draw') : (aliveTeams.length===1 ? aliveTeams[0] : (r.scores.BLUE===r.scores.RED?'Draw':r.scores.BLUE>r.scores.RED?'BLUE':'RED'));
  io.to(r.code).emit('match:ended', { winningTeam, standings });
  broadcast(r);
}
io.on('connection', socket => {
  socket.on('room:create', (cfg={}, cb) => {
    const maxPlayers = Math.max(2, Math.min(16, Number(cfg.maxPlayers)||8));
    let roomCode; do { roomCode=code(); } while (rooms.has(roomCode));
    const r = { code:roomCode, config:{ mode:cfg.mode||'team_deathmatch', maxPlayers, durationSec:Math.max(60,Math.min(900,Number(cfg.durationSec)||180)), teamsCount:Math.max(1,Math.min(4,Number(cfg.teamsCount)||2)), livesPerPlayer:Math.max(1,Math.min(10,Number(cfg.livesPerPlayer)||3)), revivesPerPlayer:Math.max(0,Math.min(5,Number(cfg.revivesPerPlayer)||3)) }, status:'LOBBY', remainingSec:Math.max(60,Math.min(900,Number(cfg.durationSec)||180)), scores:{BLUE:0,RED:0,ALPHA:0,OMEGA:0}, players:new Map(), paused:false };
    rooms.set(roomCode,r); ack(cb,{ok:true,roomCode});
  });
  socket.on('room:join', (data={}, cb) => {
    const r=rooms.get(String(data.roomCode||'').toUpperCase());
    if (!r) return ack(cb,{ok:false,error:'ROOM_NOT_FOUND'});
    if (r.status!=='LOBBY') return ack(cb,{ok:false,error:'MATCH_ALREADY_STARTED'});
    if (r.players.size>=r.config.maxPlayers && !r.players.has(data.playerId)) return ack(cb,{ok:false,error:'ROOM_FULL'});
    const id=String(data.playerId||socket.id).slice(0,80);
    const existing=r.players.get(id);
    const p=existing||{ playerId:id, name:String(data.name||'Operator').slice(0,24), avatar:data.avatar||'vanguard', markerId:String(data.markerId||('M-'+id.slice(-6))).slice(0,40), team:String(data.team||'BLUE').toUpperCase(), hp:100,maxHp:100,shield:0,status:'ALIVE',connected:true, lives:r.config.livesPerPlayer, revivesLeft:r.config.revivesPerPlayer, eliminations:0,assists:0,damageDealt:0,revivesPerformed:0,score:0,weaponId:'standard_pistol' };
    p.connected=true; p.name=String(data.name||p.name).slice(0,24); p.team=String(data.team||p.team).toUpperCase();
    r.players.set(id,p); socket.join(r.code); socket.data.roomCode=r.code; socket.data.playerId=id;
    broadcast(r); ack(cb,{ok:true,state:state(r)});
  });
  socket.on('room:team', ({team}={}) => { const r=getRoom(socket),p=r?.players.get(socket.data.playerId); if(!p||r.status!=='LOBBY')return; p.team=String(team||'BLUE').toUpperCase(); broadcast(r); });
  socket.on('match:start', () => {
    const r=getRoom(socket); if(!r||r.status!=='LOBBY'||r.players.size<1)return;
    r.status='ACTIVE'; io.to(r.code).emit('match:countdown',{seconds:3});
    setTimeout(()=>{ if(r.status!=='ACTIVE')return; io.to(r.code).emit('match:started'); broadcast(r); },3000);
    timers.set(r.code,setInterval(()=>{ if(r.paused)return; r.remainingSec=Math.max(0,r.remainingSec-1); broadcast(r); if(r.remainingSec<=0)endMatch(r); },1000));
    broadcast(r);
  });
  socket.on('match:pause', () => { const r=getRoom(socket); if(r&&r.status==='ACTIVE'){r.paused=!r.paused; broadcast(r);} });
  socket.on('player:weapon', ({weaponId}={}) => { const p=getRoom(socket)?.players.get(socket.data.playerId); if(p)p.weaponId=String(weaponId||'standard_pistol'); });
  socket.on('combat:fire', payload => {
    const r=getRoom(socket), attacker=r?.players.get(socket.data.playerId);
    if(!r||r.status!=='ACTIVE'||!attacker||attacker.status!=='ALIVE')return;
    const target=[...r.players.values()].find(p=>p.markerId===payload?.targetMarkerId && p.status==='ALIVE');
    if(!target||target.playerId===attacker.playerId)return;
    if(['team_deathmatch','squad_battle'].includes(r.config.mode)&&target.team===attacker.team)return;
    if(!Number.isFinite(payload.trackingConfidence)||payload.trackingConfidence<0.62||!Number.isFinite(payload.aimOffset)||payload.aimOffset>0.25)return;
    const damage=payload.weaponId==='burst_blaster'?20:payload.weaponId==='energy_rifle'?35:payload.weaponId==='plasma_blaster'?40:25;
    const blocked=Math.min(target.shield,damage); target.shield-=blocked; const dealt=damage-blocked; target.hp=Math.max(0,target.hp-dealt);
    attacker.damageDealt+=dealt; attacker.score+=dealt; io.to(r.code).emit('combat:hit',{attackerId:attacker.playerId,targetId:target.playerId,damage:dealt,isCritical:false,shieldBlocked:blocked});
    if(target.hp<=0){ target.status='DOWNED'; target.bleedoutAt=Date.now()+20000; io.to(r.code).emit('player:downed',{playerId:target.playerId,bleedoutRemaining:20}); setTimeout(()=>{ if(target.status==='DOWNED'){target.status='ELIMINATED';target.lives=Math.max(0,target.lives-1); if(target.lives>0){target.status='ALIVE';target.hp=50;} else {attacker.eliminations++;attacker.score+=100;if(r.scores[attacker.team]!==undefined)r.scores[attacker.team]++;io.to(r.code).emit('player:eliminated',{playerId:target.playerId});} broadcast(r); if([...r.players.values()].filter(p=>p.status!=='ELIMINATED').length<=1)endMatch(r); } },20000); }
    broadcast(r);
  });
  socket.on('ability:use', ({abilityId}={}) => { const r=getRoom(socket),p=r?.players.get(socket.data.playerId); if(!p||r.status!=='ACTIVE'||p.status!=='ALIVE')return; if(abilityId==='energy_shield')p.shield=Math.min(100,p.shield+40); if(abilityId==='medkit')p.hp=Math.min(100,p.hp+35); io.to(r.code).emit('ability:activated',{playerId:p.playerId,abilityId}); broadcast(r); });
  socket.on('revive:start', ({targetPlayerId}={}) => { const r=getRoom(socket),p=r?.players.get(socket.data.playerId),t=r?.players.get(targetPlayerId); if(!p||!t||p.status!=='ALIVE'||t.status!=='DOWNED'||p.team!==t.team)return; io.to(r.code).emit('revive:started',{playerId:p.playerId,targetId:t.playerId}); setTimeout(()=>{if(t.status==='DOWNED'&&p.status==='ALIVE'){t.status='ALIVE';t.hp=50;p.revivesPerformed++;io.to(r.code).emit('revive:completed',{targetId:t.playerId});broadcast(r);}},5000); });
  socket.on('disconnect',()=>{ const r=getRoom(socket),p=r?.players.get(socket.data.playerId); if(p){p.connected=false;broadcast(r);} });
});
const PORT=process.env.PORT||3000;
server.listen(PORT,'0.0.0.0',()=>console.log('LIGHT WARS backend listening on '+PORT));
