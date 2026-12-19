import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowUp, ArrowDown, Copy, Link2, Play, RotateCcw } from 'lucide-react';
import { advance, BALL, beginMatch, FACE, frame, H, isFrame, makeMatch, PAD, W, WIN, type Direction, type PongFrame } from '../pong/engine';
import { createPongRoom, joinPongRoom, type PongConnection } from '../pong/online';
import { GuestPaddle } from '../pong/prediction';
import './PongGameView.css';

type Mode = 'local' | 'host' | 'guest';
type Status = 'offline' | 'opening' | 'waiting' | 'connected' | 'disconnected';
const roomFromHash = () => (new URLSearchParams(location.hash.split('?')[1] || '').get('room') || '').toUpperCase().slice(0,6);
const direction = (n: number): Direction => n < 0 ? -1 : n > 0 ? 1 : 0;
const held = (keys: Set<string>, up: string, down: string) => Number(keys.has(down)) - Number(keys.has(up));
const controlCodes = new Set(['KeyW','KeyS','ArrowUp','ArrowDown']);

export function PongGameView({onBack}: {onBack: () => void}) {
  const [code, setCode] = useState(roomFromHash), [activeCode, setActiveCode] = useState('');
  const [mode, showMode] = useState<Mode>('local'), [status, showStatus] = useState<Status>('offline');
  const [notice,setNotice] = useState(''), [copied,setCopied] = useState('');
  const [snapshot,draw] = useState<PongFrame>(() => frame(makeMatch()));
  const m = useRef(makeMatch()), role = useRef<Mode>('local'), netStatus = useRef<Status>('offline');
  const keys = useRef(new Set<string>()), touches = useRef(new Map<number,{side:0|1;d:Direction}>());
  const peer = useRef<PongConnection|null>(null), abort = useRef<AbortController|null>(null);
  const remote = useRef<{dir:Direction; at:number; stamp?:number}>({dir:0,at:0});
  const guestPaddle = useRef(new GuestPaddle());
  const guestFrames = useRef<{from:PongFrame; to:PongFrame; at:number}|null>(null);
  const lastFrame = useRef<PongFrame>(snapshot), copyTimer = useRef<ReturnType<typeof setTimeout>|null>(null);
  function paint(s:PongFrame) { lastFrame.current = s; draw(s); }
  function changeStatus(s:Status) { netStatus.current=s; showStatus(s); }
  function readControls() {
    let l=held(keys.current,'KeyW','KeyS'), r=held(keys.current,'ArrowUp','ArrowDown');
    for(const {side,d} of touches.current.values()){if(side===0)l+=d;else r+=d;}
    return {l,r};
  }
  function syncGuestInput(now=performance.now()) {
    const c=peer.current;
    if(role.current!=='guest' || netStatus.current!=='connected' || !c) return;
    const {l,r}=readControls();
    guestPaddle.current.input(direction(l+r),now,msg=>c.send(msg));
  }
  function clearInput() { keys.current.clear(); touches.current.clear(); syncGuestInput(); }
  function releaseTouch(id:number) { if(touches.current.delete(id)) syncGuestInput(); }
  function detach() {
    abort.current?.abort(); abort.current=null;
    peer.current?.close(); peer.current=null; remote.current={dir:0,at:0};
    guestPaddle.current=new GuestPaddle(); guestFrames.current=null; clearInput();
  }
  function reset(next:Mode) {
    detach(); role.current=next; showMode(next); changeStatus(next==='local'?'offline':'opening');
    setNotice(''); setCopied(''); setActiveCode(''); m.current=makeMatch(); paint(frame(m.current));
  }
  useEffect(() => {
    const down = (e:KeyboardEvent) => {
      if(e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || !controlCodes.has(e.code) ||
        e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      e.preventDefault(); keys.current.add(e.code); syncGuestInput();
    };
    const up = (e:KeyboardEvent) => { if(keys.current.delete(e.code)) syncGuestInput(); };
    const hidden = () => { if(document.hidden) clearInput(); };
    window.addEventListener('keydown',down); window.addEventListener('keyup',up);
    window.addEventListener('blur',clearInput); document.addEventListener('visibilitychange',hidden);
    let loop=0, previous=performance.now(), sent=0;
    const run = () => {
      const now=performance.now(), dt=(now-previous)/1000; previous=now;
      if(role.current==='guest' && netStatus.current==='connected') {
        syncGuestInput(now);
        const r=guestPaddle.current.tick(now), g=guestFrames.current;
        if(g && g.to.phase==='play' && g.from.phase==='play' && g.to.a===g.from.a && g.to.b===g.from.b){
          const t=Math.min(1,(now-g.at)/40), mix=(a:number,b:number)=>a+(b-a)*t;
          paint({...g.to,x:mix(g.from.x,g.to.x),y:mix(g.from.y,g.to.y),l:mix(g.from.l,g.to.l),r});
          if(t===1) guestFrames.current=null;
        } else if(r!==lastFrame.current.r) paint({...lastFrame.current,r});
      } else if(role.current==='local' || (role.current==='host' && netStatus.current==='connected')) {
        const game=m.current;
        if(game.phase==='serve' || game.phase==='play') {
          const {l,r}=readControls();
          const left=direction(l+(role.current==='host'?r:0));
          const right=role.current==='local'?direction(r):(now-remote.current.at<600?remote.current.dir:0);
          advance(game,dt,left,right); paint(frame(game));
        }
        if(role.current==='host' && peer.current && now-sent>=40){
          const {stamp,at}=remote.current;
          peer.current.send({t:'state',s:frame(game),echo:stamp,age:now-at}); sent=now;
        }
      }
      loop=requestAnimationFrame(run);
    };
    loop=requestAnimationFrame(run);
    return () => {
      cancelAnimationFrame(loop); window.removeEventListener('keydown',down); window.removeEventListener('keyup',up);
      window.removeEventListener('blur',clearInput); document.removeEventListener('visibilitychange',hidden);
      if(copyTimer.current) clearTimeout(copyTimer.current); detach();
    };
  },[]);

  async function connect(which:'host'|'guest') {
    const requested=code.trim().toUpperCase();
    if(which==='guest' && !/^[A-Z2-9]{6}$/.test(requested)){setNotice('Введите код из 6 символов, который прислал друг.');return;}
    reset(which); const controller=new AbortController(); abort.current=controller;
    const options={
      signal:controller.signal,
      onStatus:(s:'waiting'|'connected'|'disconnected',detail?:string)=>{
        if(controller.signal.aborted)return;
        changeStatus(s); if(s==='disconnected') {clearInput(); guestFrames.current=null; setNotice(detail||'Связь прервалась. Создайте комнату или войдите снова.');}
      },
      onMessage:(raw:unknown)=>{
        if(controller.signal.aborted || netStatus.current!=='connected' || !raw || typeof raw!=='object')return;
        const v=raw as Record<string,unknown>;
        if(which==='host' && v.t==='input' && (v.d===0 || v.d===1 || v.d===-1)) remote.current={dir:v.d,at:performance.now(),stamp:typeof v.stamp==='number' && Number.isFinite(v.stamp)?v.stamp:undefined};
        if(which==='guest' && v.t==='state' && isFrame(v.s)){
          const s=v.s, from=lastFrame.current, now=performance.now();
          const r=guestPaddle.current.receive(s,now,v.echo,v.age);
          if(from.phase==='play' && s.phase==='play' && from.a===s.a && from.b===s.b) guestFrames.current={from,to:s,at:now};
          else {guestFrames.current=null;paint({...s,r});}
        }
      },
    };
    try{
      const c=await (which==='host'?createPongRoom(options):joinPongRoom(requested,options));
      if(controller.signal.aborted){c.close();return;}
      peer.current=c; setActiveCode(c.code);
    }catch(error){
      if(controller.signal.aborted)return;
      changeStatus('disconnected'); setNotice(error instanceof Error?error.message:'Не удалось подключиться. Попробуйте ещё раз.');
    }
  }
  function start() {
    if(role.current==='guest' || (role.current==='host' && netStatus.current!=='connected')) return;
    clearInput(); m.current=beginMatch(); paint(frame(m.current)); peer.current?.send({t:'state',s:frame(m.current)});
  }
  function copy(asLink:boolean) {
    const url=new URL(location.href); url.search=''; url.hash='game/pong?room='+encodeURIComponent(activeCode);
    const value=asLink?url.href:activeCode;
    navigator.clipboard?.writeText(value).then(()=>{
      setCopied(asLink?'Ссылка скопирована':'Код скопирован'); if(copyTimer.current)clearTimeout(copyTimer.current);
      copyTimer.current=setTimeout(()=>setCopied(''),2000);
    }).catch(()=>setNotice('Не удалось скопировать. Передайте другу код комнаты: '+activeCode));
    if(!navigator.clipboard)setNotice('Передайте другу код комнаты: '+activeCode);
  }
  const offline=mode==='local', host=mode==='host', playable=offline||status==='connected';
  const underway=playable && (snapshot.phase==='play'||snapshot.phase==='serve');
  const won=snapshot.phase==='won', mine=host?'слева':'справа';
  const leftLabel=offline?'Игрок 1':host?'Вы':'Соперник', rightLabel=offline?'Игрок 2':host?'Соперник':'Вы';
  const title=!playable?(status==='disconnected'?'Нет соединения':status==='opening'?'Соединяемся…':'Ждём соперника'):
    won?(snapshot.a>snapshot.b?leftLabel:rightLabel)+(offline?' победил':((snapshot.a>snapshot.b?leftLabel:rightLabel)==='Вы'?' победили':' победил')):
    'Готовы к подаче?';
  function controls(side:0|1,name:string){
    return <div className="pg-controls"><small>{name}</small>{([-1,1] as const).map(d=><button type="button" key={d}
      aria-label={name+(d===-1?': вверх':': вниз')} onPointerDown={e=>{e.preventDefault();e.currentTarget.setPointerCapture(e.pointerId);touches.current.set(e.pointerId,{side,d});syncGuestInput();}}
      onPointerUp={e=>releaseTouch(e.pointerId)} onPointerCancel={e=>releaseTouch(e.pointerId)}
      onLostPointerCapture={e=>releaseTouch(e.pointerId)}>{d===-1?<ArrowUp size={18}/>:<ArrowDown size={18}/>}</button>)}</div>;
  }
  return <main className="pong-page"><div className="pg-wrap">
    <button className="pg-back" onClick={()=>{detach();onBack();}}><ArrowLeft size={16}/>К играм</button>
    <header className="pg-head"><div><p className="pg-kicker">CHUITS / ARCADE 01</p><h1>PONG<span>.</span></h1></div>
      <p>Две ракетки. Один мяч.<br/>Побеждает первый, кто наберёт {WIN} очков.</p></header>
    <section className="pg-layout">
      <div className="pg-machine"><div className="pg-score">
        <span className="pg-l">{leftLabel}</span><strong aria-label={'Счёт '+snapshot.a+' : '+snapshot.b}>{snapshot.a}<i>:</i>{snapshot.b}</strong><span className="pg-r">{rightLabel}</span>
      </div>
      <div className="pg-field">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Поле для пинг-понга с двумя ракетками">
          <line x1={W/2} y1="0" x2={W/2} y2={H} stroke="#49606a" strokeWidth="2" strokeDasharray="7 12"/>
          <rect x={FACE-9} y={snapshot.l-PAD/2} width="9" height={PAD} rx="2" fill="#6fe5d4"/>
          <rect x={W-FACE} y={snapshot.r-PAD/2} width="9" height={PAD} rx="2" fill="#ffb57d"/>
          {playable && snapshot.phase!=='idle' && !won && <circle cx={snapshot.x} cy={snapshot.y} r={BALL} fill="#f3f5ef"/>}
        </svg>
        {!underway && <div className="pg-overlay"><div className="pg-popup"><p>{playable?'МАТЧ ДО 7':'КОМНАТА ОНЛАЙН'}</p><h2>{title}</h2>
          {playable && (offline||host)?<button className="pg-primary" onClick={start}>{won?<RotateCcw size={15}/>:<Play size={15}/>} {won?'Реванш':'Начать матч'}</button>:
          <small>{playable?'Матч запускает хозяин комнаты.':status==='waiting'?'Пригласите друга по коду или ссылке.':status==='disconnected'?'Можно начать новую игру.':'Подключение к комнате…'}</small>}
        </div></div>}
        {underway && snapshot.phase==='serve' && <span className="pg-serve">Подача</span>}
      </div><div className="pg-bottom"><span className="pg-live-dot"/>{offline?'Локальный матч':host?'Онлайн · хозяин':'Онлайн · гость'}<small>{offline?'Одна клавиатура':'Вы '+mine}</small></div>
      </div>
      <aside className="pg-panel"><h2>Как играем?</h2>
      <button className={'pg-choice '+(offline?'pg-selected':'')} aria-pressed={offline} onClick={()=>{if(!offline)reset('local');}}>На одном экране</button>
      <p className="pg-hint">Слева <kbd>W</kbd> <kbd>S</kbd>, справа <kbd>↑</kbd> <kbd>↓</kbd>.</p>
      <hr/><h3>По сети</h3>
      {(offline||status==='disconnected')?<><button className="pg-choice" onClick={()=>connect('host')}>Создать комнату</button>
      <form className="pg-join" onSubmit={e=>{e.preventDefault();void connect('guest');}}><label htmlFor="pg-room">Или войдите по коду</label><div><input id="pg-room" value={code} onChange={e=>setCode(e.target.value.toUpperCase())} placeholder="Код друга" maxLength={6} autoComplete="off" autoCapitalize="characters" spellCheck={false}/><button type="submit">Войти</button></div></form></>:
      <div className="pg-room"><label>Код комнаты</label><strong>{activeCode||'······'}</strong>
      {activeCode&&<div className="pg-share"><button onClick={()=>copy(false)}><Copy size={14}/>Код</button><button onClick={()=>copy(true)}><Link2 size={14}/>Ссылка</button></div>}
      <p className="pg-hint">{status==='connected'?'Соперник на связи.':status==='waiting'?'Оставьте вкладку открытой.':'Подключаемся…'}</p>
      <button className="pg-leave" onClick={()=>reset('local')}>Выйти из комнаты</button></div>}
      {(notice||copied)&&<p role="status" className="pg-notice">{notice||copied}</p>}
      </aside>
    </section>
    <div className="pg-touch">{offline?<>{controls(0,'Слева')}{controls(1,'Справа')}</>:controls(host?0:1,'Моя ракетка')}</div>
  </div></main>;
}
