const express=require('express'),http=require('http'),{Server}=require('socket.io'),path=require('path'),zlib=require('zlib'),crypto=require('crypto');
const MAP=require('./public/map.js');
const app=express(),srv=http.createServer(app),io=new Server(srv,{perMessageDeflate:{threshold:256}});
const createScan=require('./scan'),createDeskFx=require('./deskfx');
let lastFeedAt=0;
const deskFx=createDeskFx({io});
// Outbound sieve is off unless SIEVE_ENABLED=1. POST /api/feed still stores it in memory.
const SIEVE_ENABLED=process.env.SIEVE_ENABLED==='1';
const scan=createScan({io,extra:()=>({lastFeedAt:lastFeedAt||null}),onEnrich:()=>refreshPositionEnrich(),sieveEnabled:SIEVE_ENABLED});
scan.start();
app.use(express.json({limit:'1mb'})); // per-seat sieves are up to 200 items on top of the rest of the feed
function gzipJson(req,res,next){
  const orig=res.json.bind(res);
  res.json=function(body){
    const ae=String(req.headers['accept-encoding']||'');
    if(!ae.includes('gzip')||res.headersSent) return orig(body);
    const raw=JSON.stringify(body);
    zlib.gzip(raw,(err,buf)=>{
      if(err||buf.length>=raw.length) return orig(body);
      res.setHeader('Content-Encoding','gzip');
      res.setHeader('Content-Type','application/json; charset=utf-8');
      res.end(buf);
    });
  };
  next();
}
function sendCachedJson(req,res,body){
  const tag='"'+crypto.createHash('sha1').update(JSON.stringify(body)).digest('hex')+'"';
  res.setHeader('ETag', tag);
  res.setHeader('Cache-Control','private, max-age=8');
  if(req.headers['if-none-match']===tag) return res.status(304).end();
  return res.json(body);
}
app.use(gzipJson);
const v2Index=path.join(__dirname,'public','v2','index.html');
app.get(['/v2','/v2/'],(q,r)=>r.sendFile(v2Index));
app.use(express.static(path.join(__dirname,'public'),{maxAge:process.env.NODE_ENV==='production'?'86400000':0,etag:true,lastModified:true}));
app.get('/health',(q,r)=>r.json({ok:true,players:Object.values(players).filter(p=>!p.bot).length,bots:Object.values(players).filter(p=>p.bot).length}));
const players={};const COLORS=['#ff2bd6','#00f0ff','#39ff14','#ffe600','#ff6b00','#b026ff','#ffffff','#ff3b3b'];
const clean=(s,n)=>String(s||'').replace(/[<>]/g,'').trim().slice(0,n);
// ---- NPC bots (server-side, static at desks) ----
const BOT_CFG={CHIEF:{color:'#ff3b3b',lines:['Koordynuję zespół...','Odprawa o 9:00!','Kto ma update?','Decyzja zapadła.','Trzymamy plan.']},
 SIZE:{color:'#ffe600',lines:['Liczę wielkość pozycji...','Max 2% kapitału!','Kelly mówi: mniej.','Skaluję wejście...']},
 SCAN:{color:'#00f0ff',lines:['Skanuję rynek...','Nowy sygnał na SOL!','Wolumen rośnie 📈','Szukam setupów...']},
 BOOK:{color:'#39ff14',lines:['Księguję transakcje...','Saldo się zgadza.','Aktualizuję dziennik.','PnL zapisany ✔']},
 RISK:{color:'#ff6b00',lines:['Sprawdzam ryzyko...','Stop-loss ustawiony.','Ekspozycja OK.','Uwaga na dźwignię!']},
 VET:{color:'#b026ff',lines:['Weryfikuję projekt...','Audyt kontraktu...','To wygląda na scam 🚩','Zespół zweryfikowany.']},
 FILLS:{color:'#ff2bd6',lines:['Realizuję zlecenia...','Fill po 68 012 $','Slippage minimalny.','Zlecenie wypełnione ✔']}};
for(const b of MAP.BOT_DESKS){const c=BOT_CFG[b.name];players['bot-'+b.name]={id:'bot-'+b.name,name:b.name,color:c.color,sprite:0,bot:true,x:b.x,y:b.y,dir:'down',zone:MAP.zoneAt(b.x,b.y)};}
// ---- Tablica Pozycji: API dla botów ----
const fs=require('fs');
const POS_FILE=process.env.POSITIONS_FILE||path.join(__dirname,'positions.json'),TOKEN_FILE=path.join(__dirname,'.bot-token');
let BOT_TOKEN=process.env.BOT_API_TOKEN;
if(!BOT_TOKEN){try{BOT_TOKEN=fs.readFileSync(TOKEN_FILE,'utf8').trim();}catch{}
  if(!BOT_TOKEN){BOT_TOKEN=crypto.randomBytes(24).toString('hex');fs.writeFileSync(TOKEN_FILE,BOT_TOKEN+'\n',{mode:0o600});}
  console.log('BOT_API_TOKEN nie ustawiony - token zapisany w pliku '+TOKEN_FILE);}
let positions={};try{positions=JSON.parse(fs.readFileSync(POS_FILE,'utf8'))||{};}catch{}
const save=()=>{try{fs.writeFileSync(POS_FILE+'.tmp',JSON.stringify(positions,null,1));fs.renameSync(POS_FILE+'.tmp',POS_FILE);}catch(e){console.error('Zapis positions.json nieudany:',e.message);}};
const BOT_NAMES=Object.keys(BOT_CFG);
const bots=require('./bots.js')({io,players,MAP,BOT_CFG});
app.get('/api/bots',(q,r)=>r.json(bots.list()));
function auth(q,r,n){const h=q.get('authorization')||'';const t=h.startsWith('Bearer ')?h.slice(7):'';
  const a=Buffer.from(t),b=Buffer.from(BOT_TOKEN);if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return r.status(401).json({error:'Brak autoryzacji'});n();}
const num=v=>typeof v==='number'?v:(typeof v==='string'&&v.trim()!==''?Number(v):NaN);
const pos=v=>{const x=num(v);return isFinite(x)&&x>0&&x<1e12?x:null;};
function botSay(bot,text){io.emit('bubble',{id:'bot-'+bot,text});io.emit('chat',{system:true,bot,text:`🤖 ${bot}: ${text}`,scope:'global',ts:Date.now()});}
app.get('/api/positions',(q,r)=>r.json(allPositions()));
app.post('/api/positions',auth,(q,r)=>{const b=q.body||{};const e=[];
  const bot=String(b.bot||'').toUpperCase();if(!BOT_NAMES.includes(bot))e.push('bot: jeden z '+BOT_NAMES.join(','));
  const symbol=String(b.symbol||'').toUpperCase();if(!/^[A-Z0-9]{2,20}$/.test(symbol))e.push('symbol: 2-20 znaków A-Z0-9');
  const side=String(b.side||'').toUpperCase();if(!['LONG','SHORT'].includes(side))e.push('side: LONG lub SHORT');
  const size=pos(b.size),entry=pos(b.entry);if(size==null)e.push('size: liczba > 0');if(entry==null)e.push('entry: liczba > 0');
  const price=b.price==null?null:pos(b.price);if(b.price!=null&&price==null)e.push('price: liczba > 0');
  if(b.id!=null&&!/^[A-Za-z0-9_-]{1,40}$/.test(String(b.id)))e.push('id: 1-40 znaków A-Za-z0-9_-');
  if(e.length)return r.status(400).json({error:'Błędne dane',details:e});
  const id=b.id!=null?String(b.id):crypto.randomBytes(6).toString('hex');const old=positions[id];
  const p={id,bot,symbol,side,size,entry,price:price??old?.price??null,priceSource:price!=null?'bot':(old?.priceSource||null),note:b.note?String(b.note).replace(/[<>]/g,'').slice(0,140):(old?.note||''),openedAt:old?.openedAt||Date.now(),updatedAt:Date.now()};
  positions[id]=p;save();io.emit('position',p);
  if(!old){botSay(bot,`Otwieram ${side} ${symbol} @ ${entry}`);bots.onPosition('open',p);}r.status(old?200:201).json(p);});
app.patch('/api/positions/:id',auth,(q,r)=>{const p=positions[q.params.id];if(!p)return r.status(404).json({error:'Nie znaleziono pozycji'});const b=q.body||{};const e=[];
  if(b.price!=null&&pos(b.price)==null)e.push('price: liczba > 0');if(b.size!=null&&pos(b.size)==null)e.push('size: liczba > 0');
  if(b.price==null&&b.size==null&&b.note==null)e.push('podaj price, size lub note');if(e.length)return r.status(400).json({error:'Błędne dane',details:e});
  if(b.price!=null){p.price=pos(b.price);p.priceSource='bot';}if(b.size!=null)p.size=pos(b.size);if(b.note!=null)p.note=String(b.note).replace(/[<>]/g,'').slice(0,140);
  p.updatedAt=Date.now();save();io.emit('position',p);r.json(p);});
function close(q,r){const p=positions[q.params.id];if(!p)return r.status(404).json({error:'Nie znaleziono pozycji'});delete positions[p.id];save();io.emit('positionClosed',p.id);
  const c=p.price??p.entry,pl=(c-p.entry)/p.entry*100*(p.side==='LONG'?1:-1);botSay(p.bot,`Zamykam ${p.side} ${p.symbol} (${pl>=0?'+':''}${pl.toFixed(2)}%)`);bots.onPosition('close',p);deskFx.onClose(p.symbol,pl,null);r.json({closed:true,position:p,pnlPct:+pl.toFixed(4)});}
app.delete('/api/positions/:id',auth,close);app.post('/api/positions/:id/close',auth,close);
// live prices from Binance public ticker (every 30s); falls back to bot price
async function refreshPrices(){const ps=Object.values(positions);if(!ps.length||process.env.LIVE_PRICES==='0')return;
  try{const syms=[...new Set(ps.flatMap(p=>{const s=String(p.symbol||'').toUpperCase();return /^[A-Z0-9]{2,12}$/.test(s)?[s.endsWith('USDT')?s:s+'USDT']:[];}))];if(!syms.length)return;const res=await fetch('https://api.binance.com/api/v3/ticker/price?symbols='+encodeURIComponent(JSON.stringify(syms)),{signal:AbortSignal.timeout(8000)});if(!res.ok)return;const m={};for(const t of await res.json())m[t.symbol]=+t.price;
    for(const p of ps){const v=m[p.symbol]??m[p.symbol+'USDT'];if(v&&p.priceSource!=='bot-locked'){if(p.price!==v){p.price=v;p.priceSource='live';io.emit('position',p);}}}save();}catch{}}
setInterval(refreshPrices,120000); // only our symbols, every 2 min (data saving)setTimeout(refreshPrices,3000);
// ---- Top 10 Krypto (CoinGecko -> CoinPaprika -> CoinLore fallback, cached) ----
const TOP10_MS=Math.max(120000,+process.env.TOP10_INTERVAL_MS||180000);
let top10={updatedAt:null,source:null,items:[],error:'brak danych'};let top10Backoff=0;
const MOCK10=[['BTC','Bitcoin',68000,1.2,1.34e12],['ETH','Ethereum',3400,-0.8,4.1e11],['USDT','Tether',1,0.01,1.2e11],['BNB','BNB',580,0.5,8.5e10],['SOL','Solana',150,3.1,7e10],['USDC','USD Coin',1,0,3.4e10],['XRP','XRP',0.52,-1.4,2.9e10],['DOGE','Dogecoin',0.15,2.2,2.2e10],['TRX','TRON',0.12,0.3,1.05e10],['ADA','Cardano',0.45,-2.1,1.6e10]]
 .map(([symbol,name,price,change24h,marketCap],i)=>({rank:i+1,symbol,name,price,change24h,marketCap}));
const getJSON=async u=>{const r=await fetch(u,{headers:{accept:'application/json','user-agent':'krypto-biuro/1.0'},signal:AbortSignal.timeout(10000)});if(!r.ok){const e=new Error('HTTP '+r.status);e.status=r.status;throw e;}return r.json();};
const SOURCES=[
 ['CoinGecko',async()=>(await getJSON('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=10&page=1&price_change_percentage=24h'))
   .map(c=>({rank:c.market_cap_rank,symbol:String(c.symbol).toUpperCase(),name:c.name,price:c.current_price,change24h:c.price_change_percentage_24h,marketCap:c.market_cap}))],
 ['CoinLore',async()=>(await getJSON('https://api.coinlore.net/api/tickers/?start=0&limit=10')).data
   .map(c=>({rank:+c.rank,symbol:c.symbol,name:c.name,price:+c.price_usd,change24h:+c.percent_change_24h,marketCap:+c.market_cap_usd})),
 ['CoinPaprika',async()=>(await getJSON('https://api.coinpaprika.com/v1/tickers?quotes=USD')).filter(c=>c.rank>0).sort((a,b)=>a.rank-b.rank).slice(0,10)
   .map(c=>({rank:c.rank,symbol:c.symbol,name:c.name,price:c.quotes.USD.price,change24h:c.quotes.USD.percent_change_24h,marketCap:c.quotes.USD.market_cap}))]]];
async function refreshTop10(){if(process.env.TOP10_MOCK==='1'){top10={updatedAt:Date.now(),source:'mock',items:MOCK10};io.emit('top10',top10);return top10;}
  if(Date.now()<top10Backoff)return top10;const errs=[];
  for(const [name,fn] of SOURCES){try{const items=(await fn()).filter(i=>i.symbol&&isFinite(i.price)&&i.price>0).slice(0,10);if(items.length<5)throw new Error('za mało danych');
    top10={updatedAt:Date.now(),source:name,items};if(!deskTop10())io.emit('top10',top10);return top10;}catch(e){errs.push(name+': '+e.message);if(e.status===429&&name==='CoinGecko')console.log('CoinGecko 429 - używam zapasowego źródła');}}
  top10={...top10,error:'Nie udało się pobrać danych ('+errs.join('; ')+')'};top10Backoff=Date.now()+60000;console.log('Top10:',top10.error);io.emit('top10',top10);return top10;}
setInterval(refreshTop10,TOP10_MS);setTimeout(refreshTop10,process.env.TOP10_MOCK==='1'?0:1500);
// ---- Ticker (marquee on the top wall): world news from the local WorldMonitor + CoinGecko top 10, cached server-side ----
// News: local WorldMonitor only (never api.worldmonitor.app). Crypto: CoinGecko public markets endpoint. Read-only GET /api/ticker.
const WM_URL=(process.env.WM_URL||'http://[::1]:3004').replace(/\/$/,'');if(/worldmonitor\.app/i.test(WM_URL))throw new Error('WM_URL musi wskazywać lokalny WorldMonitor');
const NEWS_MS=5*60000,CRYPTO_MS=180000,NEWS_CATS=['politics','us','europe','middleeast','asia','intel','finance','energy','africa','latam','ai','tech'];
const ticker={news:{items:[],updatedAt:null,error:'brak danych',source:WM_URL},crypto:{items:[],updatedAt:null,error:'brak danych',source:'CoinGecko'}};
let feedNews=null; // optional 'news' from the desk feed (box reads the local WorldMonitor) – used when our own WM fetch fails/is absent (e.g. on Render)
const tickerOut=()=>({news:(!ticker.news.error&&ticker.news.items.length)||!feedNews?ticker.news:{...feedNews,note:'z feedu desku ('+ticker.news.error+')'},crypto:ticker.crypto});
async function refreshNews(){try{const j=await getJSON(WM_URL+'/api/news/v1/list-feed-digest?variant=full&lang=en');const seen=new Set(),all=[];
  for(const c of NEWS_CATS)for(const it of ((j.categories||{})[c]||{}).items||[]){const title=String(it.title||'').replace(/\s+/g,' ').trim();const k=title.toLowerCase().slice(0,60);if(!title||seen.has(k))continue;seen.add(k);
   all.push({title:title.slice(0,140),source:String(it.source||'').slice(0,40),category:c,publishedAt:+it.publishedAt||null,score:+it.importanceScore||0});}
  all.sort((a,b)=>b.score-a.score||(b.publishedAt||0)-(a.publishedAt||0));const items=all.slice(0,15);if(!items.length)throw new Error('pusta lista');
  ticker.news={items,updatedAt:Date.now(),error:null,source:WM_URL};}
 catch(e){ticker.news={...ticker.news,error:'WorldMonitor: '+e.message};}io.emit('ticker',tickerOut());}
async function refreshCrypto(){try{if(top10.items&&top10.items.length>=5&&top10.source!=='mock'&&Date.now()-(top10.updatedAt||0)<300000){ticker.crypto={items:top10.items,updatedAt:top10.updatedAt,error:null,source:top10.source};io.emit('ticker',tickerOut());return;}const items=(await getJSON('https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=10'))
   .map(c=>({rank:c.market_cap_rank,symbol:String(c.symbol).toUpperCase(),name:c.name,price:c.current_price,change24h:c.price_change_percentage_24h,marketCap:c.market_cap})).filter(c=>c.symbol&&isFinite(c.price));
  if(!items.length)throw new Error('pusta lista');ticker.crypto={items,updatedAt:Date.now(),error:null,source:'CoinGecko'};}
 catch(e){ticker.crypto={...ticker.crypto,error:'CoinGecko: '+e.message};}io.emit('ticker',tickerOut());}
if(process.env.TICKER_OFF!=='1'){setTimeout(refreshNews,500);setTimeout(refreshCrypto,2500);setInterval(refreshNews,NEWS_MS);setInterval(refreshCrypto,CRYPTO_MS);}
app.get('/api/ticker',(q,r)=>sendCachedJson(q,r,tickerOut()));
// ---- Desk feed: /workspace/desk/board.json written by desk main.py (state.json + ledger) ----
const DESK_BOARD=process.env.DESK_BOARD_FILE||'/workspace/desk/board.json';let desk=null,deskMtime=0;
function deskPosition(){const p=desk&&desk.position;if(!p)return null;const hb=p.latest_heartbeat||{};const ref=p.entry_priceUSD??p.reference_priceUSD??null;
  return {id:'desk-'+String(p.order_id).replace(/[^A-Za-z0-9_-]/g,''),desk:true,mode:(desk.shadow||p.virtual)?'SHADOW':'REAL',bot:'RISK',symbol:String(p.token),side:'LONG',size:p.ticket_usd,sizeUsd:p.ticket_usd,
    entry:p.entry_priceUSD,ref:p.reference_priceUSD,refSource:p.reference_source,price:hb.priceUSD??null,priceTs:hb.ts||null,priceSource:'desk-heartbeat',
    pnlBase:ref,movePct:p.move_vs_ref_pct,chain:p.chain,orderId:p.order_id,risk:p.risk_status,
    note:`${p.chain} · order ${p.order_id} · entry ${p.entry_priceUSD??'brak'} · ref ${p.reference_priceUSD??'-'} · ${p.risk_status}`,openedAt:Date.parse(p.ts)||Date.now(),updatedAt:Date.parse(desk.updatedAt)||Date.now()};}
const allPositions=()=>{const d=Date.now()-lastFeedAt<15*60000?null:deskPosition();return d?[d,...Object.values(positions)]:Object.values(positions);};
const finTop=v=>typeof v==='number'&&isFinite(v)?v:(typeof v==='string'&&v.trim()!==''&&isFinite(+v)?+v:null);
function deskItems(l){return (Array.isArray(l)?l:[]).slice(0,12).map((c,i)=>({
  rank:i+1,symbol:String(c.ticker??c.symbol??'').replace(/[<>]/g,'').slice(0,40),name:c.name?String(c.name).replace(/[<>]/g,'').slice(0,40):String(c.chain||''),chain:c.chain||null,
  address:cleanAddr(c.address),price:finTop(c.priceUSD??c.price),marketCap:finTop(c.marketCap),fdv:finTop(c.fdv),liquidity:finTop(c.liquidity),
  volume:finTop(c.volume??c.volume_h1),change5m:finTop(c.change_5m??c.change5m),change1h:finTop(c.change_1h??c.change1h),change6h:finTop(c.change_6h??c.change6h),
  change24h:finTop(c.change_24h!=null?c.change_24h:c.change24h),buys:finTop(c.buys),sells:finTop(c.sells),holders:finTop(c.holders),stage:c.stage||null,reason:c.reason?String(c.reason).replace(/[\u0000-\u001f]/g,'').slice(0,180):''}));}
// Zlotr 2026-10-22 22:39: top 12 + previous SCAN batch (top10_prev from sync-feed) for the second TOP DESK table
function deskTop10(){if(!desk||!Array.isArray(desk.top10)||!desk.top10.length)return null;
  const pv=Array.isArray(desk.top10_prev)&&desk.top10_prev.length?{updatedAt:Date.parse(desk.top10_prev_cycle_ts)||null,items:deskItems(desk.top10_prev)}:null;
  return {updatedAt:Date.parse(desk.top10_cycle_ts||desk.updatedAt)||Date.now(),source:'desk',rule:desk.top10_rule,items:deskItems(desk.top10),prev:pv,cycleTs:desk.top10_cycle_ts||null};}
function publishDesk(){const t=deskTop10();if(t){io.emit('top10',t);scan.setFromTop(t);}return t;}
function readDesk(){try{const m=fs.statSync(DESK_BOARD).mtimeMs;if(m===deskMtime)return;deskMtime=m;desk=JSON.parse(fs.readFileSync(DESK_BOARD,'utf8'));
  io.emit('positions',allPositions());publishDesk();}catch{}}
readDesk();setInterval(readDesk,15000);
app.get('/api/top10',(q,r)=>sendCachedJson(q,r,deskTop10()||top10));
// ---- POST /api/feed: desk state pushed by sync-feed.js (contract: /workspace/desk/OFFICE_FEED.md) ----
let portfolio=null; // portfolio history from the feed (optional field, real desk data only)
const fin=v=>typeof v=='number'&&isFinite(v)?v:null,str=(v,n=40)=>v==null?null:String(v).replace(/[<>]/g,'').slice(0,n);
function nameField(v){const s=cleanSymbol(v);return s||null;}
function stageList(arr){if(!Array.isArray(arr)||arr.length<5)return null;const s=[0,1,2,3,4].map(i=>{const n=Number(arr[i]);return Number.isFinite(n)?Math.max(0,n|0):0;});return s.some(n=>n>0)?s:null;}
function sumStages(s){return s.reduce((a,b)=>a+b,0);}
function pickStages(raw, events, pf){
  const sent=stageList(raw&&(raw.closeStages||raw.close_stages))||stageList(raw&&raw.stages);
  const ok=s=>s&&(sumStages(s)===pf.wins||sumStages(s)===pf.trades||(pf.closes!=null&&sumStages(s)===pf.closes));
  if(ok(sent)) return sent;
  const hist=[0,0,0,0,0];
  for(const e of events||[]){
    if(!e||e.action!=='CLOSE'||(e.pct!=null&&e.pct<0)) continue;
    const basis=e.peak!=null?e.peak:(e.pct>0?e.pct:0);
    const st=deskFx.winStage(basis);
    if(st>=0&&st<=4) hist[st]++;
  }
  return ok(hist)?hist:null;
}
function cleanPortfolio(p){if(!p||typeof p!=='object')return null;const tr=t=>{if(!t||typeof t!=='object')return null;const displaySymbol=nameField(t.displaySymbol),token=nameField(t.token)||displaySymbol;if(!token)return null;return {token,displaySymbol,net:fin(t.net),pct:fin(t.pct),closed:str(t.closed,40),partial:!!t.partial};};
  return {start:fin(p.start)??1000,bank:fin(p.bank),realizedPnl:fin(p.realizedPnl),roiPct:fin(p.roiPct),trades:Math.max(0,fin(p.trades)|0),partial:Math.max(0,fin(p.partial)|0),closes:fin(p.closes)==null?null:Math.max(0,p.closes|0),tiers:Array.isArray(p.tiers)?[0,1,2].map(i=>Math.max(0,fin(p.tiers[i])|0)):null,openFull:fin(p.open_full)==null?null:Math.max(0,p.open_full|0),openTiers:Array.isArray(p.open_tiers)?[0,1,2,3].map(i=>Math.max(0,fin(p.open_tiers[i])|0)):null,wins:Math.max(0,fin(p.wins)|0),losses:Math.max(0,fin(p.losses)|0),fees:fin(p.fees??p.feesUsd),
   winRate:fin(p.winRate),maxDrawdownPct:fin(p.maxDrawdownPct),maxDrawdownUsd:fin(p.maxDrawdownUsd),best:tr(p.best),worst:tr(p.worst),mode:str(p.mode,8),updatedAt:str(p.updatedAt),receivedAt:Date.now(),
   series:(Array.isArray(p.series)?p.series:[]).slice(-500).map(x=>({ts:Date.parse(x&&x.ts)||null,bank:fin(x&&x.bank)})).filter(x=>x.ts&&x.bank!=null),
   recent:(Array.isArray(p.recent)?p.recent:[]).slice(0,10).map(x=>{const displaySymbol=nameField(x&&x.displaySymbol),token=nameField(x&&x.token)||displaySymbol;return {ts:Date.parse(x&&x.ts)||null,kind:x&&x.kind=='close'?'close':'open',token,displaySymbol,net:fin(x&&x.net),pct:fin(x&&x.pct),size:fin(x&&x.size),partial:!!(x&&x.partial),runner:!!(x&&x.runner),mode:str(x&&x.mode,8)};}).filter(x=>x.token)};}const feedSeen=new Set(),feedActivity=[];let posEvents=[];
// Zlotr 2026-10-22 00:20: position action feed (OPEN / SELL 1/4 / CLOSE) for the panel above the chat
function cleanPosEvents(a){return (Array.isArray(a)?a:[]).slice(0,50).map(x=>{const token=cleanSymbol(x&&x.token),displaySymbol=cleanSymbol(x&&x.displaySymbol)||null,name=displaySymbol||token;if(!name)return null;
  return {ts:Date.parse(x&&x.ts)||null,action:['OPEN','SELL','CLOSE'].includes(x&&x.action)?x.action:null,frac:str(x&&x.frac,5),token:token||name,displaySymbol,address:cleanAddr(x&&x.address),chain:str(x&&x.chain,16),usd:fin(x&&x.usd),price:fin(x&&x.price),pct:fin(x&&x.pct),net:fin(x&&x.net),peak:fin(x&&x.peak),reason:str(x&&x.reason,24)};}).filter(x=>x&&x.ts&&x.action&&x.token).sort((a,b)=>b.ts-a.ts);}
const FEED_KIND_BOT={scan:'SCAN',vet:'VET',book:'BOOK',size:'SIZE',fills:'FILLS',risk:'RISK',chief:'CHIEF'};
function cleanAddr(v){if(v==null||v==='')return null;const s=String(v).replace(/[^A-Za-z0-9]/g,'').slice(0,90);return s||null;}
function cleanSymbol(v){return [...String(v??'').replace(/[<>]/g,'').replace(/[\u0000-\u001f]/g,'').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,'')].slice(0,32).join('').trim();}
function cleanSteps(s){
  if(!s||typeof s!=='object'||Array.isArray(s))return null;
  const n=v=>typeof v==='number'&&isFinite(v)?(v|0):null;
  const total0=n(s.total), done0=n(s.done);
  const total=total0==null?6:Math.max(1,Math.min(6,total0));
  const done=done0==null?0:Math.max(0,Math.min(total,done0));
  return {done,total,last:fin(s.last),next:fin(s.next),runner:s.runner===true,peak:fin(s.peak)};
}
function cleanImage(v){
  if(typeof v!=='string')return null;
  const s=v.trim().slice(0,400);
  if(!/^https?:\/\//i.test(s)||/[<>"\s]/.test(s))return null;
  return s;
}
const SIEVE_CAP=200;
// Known stage slugs. Anything else still passes through as a lowercase slug.
const SIEVE_STAGES=new Set(['cheap_reject','buysell_dropped','reject','soft_pass','hard_pass','handoff','cooldown','hard_reject','soft_reject','soft_missing','held','quarantine','size_zero','fee_floor']);
const SIEVE_SEATS=['scan','vet','book','size','fills'];
const seatSieves={scan:null,vet:null,book:null,size:null,fills:null};
function cleanSieve(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)) return null;
  const numOr=v=>{const n=typeof v==='number'?v:+v; return (typeof v==='number'||(typeof v==='string'&&v.trim()!==''))&&Number.isFinite(n)?n:null;};
  const capN=numOr(raw.cap);
  const cap=Math.max(1, Math.min(SIEVE_CAP, capN==null?SIEVE_CAP:Math.round(capN)));
  const items=[];
  for(const it of (Array.isArray(raw.items)?raw.items:[]).slice(0, cap)){
    if(!it||typeof it!=='object') continue;
    const symbol=cleanSymbol(it.symbol||it.ticker);
    if(!symbol) continue;
    const stageRaw=String(it.stage||'').toLowerCase().replace(/[^a-z_]/g,'').slice(0,32);
    const stage=SIEVE_STAGES.has(stageRaw)?stageRaw:(stageRaw?stageRaw.slice(0,32):null);
    const mcap=numOr(it.mcap_usd!=null?it.mcap_usd:it.marketCap);
    const handoff=it.handoff===true||it.handoff===1||String(it.handoff||'').toLowerCase()==='true'||stage==='handoff';
    items.push({
      symbol, address:cleanAddr(it.address), chain:str(it.chain,16), image:cleanImage(it.image),
      mcap_usd:mcap, marketCap:mcap, stage, reason:it.reason?String(it.reason).replace(/[\u0000-\u001f]/g,'').slice(0,180):'',
      ticket_usd:numOr(it.ticket_usd),
      handoff
    });
  }
  const totalN=numOr(raw.total), uncN=numOr(raw.total_uncapped), handN=numOr(raw.handoff_n);
  return {
    batch_id:str(raw.batch_id,40), cycleTs:str(raw.cycleTs||raw.cycle_ts,40),
    interval_s:numOr(raw.interval_s), gap_s:numOr(raw.gap_s), batch_s:numOr(raw.batch_s),
    total:totalN==null?items.length:Math.max(0, totalN|0),
    total_uncapped:uncN==null?null:Math.max(0, uncN|0),
    handoff_n:handN==null?items.filter(x=>x.handoff).length:Math.max(0, handN|0),
    preview:raw.preview===true, cap, items
  };
}
function sieveSnapshot(){return {scan:seatSieves.scan,vet:seatSieves.vet,book:seatSieves.book,size:seatSieves.size,fills:seatSieves.fills};}
function sieveWire(seat, sv){return sv?Object.assign({seat}, sv):{seat, items:null};}
function storeSieve(seat, raw){
  if(!SIEVE_SEATS.includes(seat)) return false;
  const next=raw==null?null:cleanSieve(raw);
  const sig=next?JSON.stringify(next):'';
  const prevSig=seatSieves[seat]?JSON.stringify(seatSieves[seat]):'';
  if(sig===prevSig) return false;
  seatSieves[seat]=next;
  if(SIEVE_ENABLED) io.emit('sieve', sieveWire(seat, next));
  if(seat==='scan') scan.setSieve(next);
  return true;
}
function livePnl(p){const b=p.pnlBase;if(b==null||!isFinite(b)||!b||p.price==null||!isFinite(+p.price))return null;return (p.price-b)/b*100*(p.side==='SHORT'?-1:1);}
const enrSig=new WeakMap();
function enrichPosition(p){if(!p||!p.address)return false;const v=scan.lookup(p.address);if(!v)return false;
  const sig=[v.change5m,v.change1h,v.change6h,v.change24h,v.volume1h,v.fdv,v.marketCap,v.buys1h,v.sells1h,v.holders,v.pairCreatedAt,v.chart&&v.chart.length].join(',');
  if(enrSig.get(p)===sig)return false;enrSig.set(p,sig);
  if(p.h1==null&&v.change1h!=null)p.h1=v.change1h;
  if(p.h6==null&&p.change6h==null&&v.change6h!=null){p.h6=v.change6h;p.change6h=v.change6h;}
  if(p.mcap==null&&v.marketCap!=null)p.mcap=v.marketCap;
  p.change5m=v.change5m;p.change24h=v.change24h;if(v.change24h!=null)p.h24=v.change24h;p.volume1h=v.volume1h;p.fdv=v.fdv;p.buys1h=v.buys1h;p.sells1h=v.sells1h;p.pairCreatedAt=v.pairCreatedAt;p.holders=v.holders;p.holdersTop10=v.holdersTop10;
  if(v.chart)p.chart=v.chart;if(v.image&&!p.image)p.image=v.image;return true;}
function refreshPositionEnrich(){let changed=false;for(const p of Object.values(positions))if(p&&p.feed&&enrichPosition(p))changed=true;if(changed)io.emit('positions',allPositions());}
const TAPE_SEATS=['vet','book','size','fills'];
const deskTapes={vet:[],book:[],size:[],fills:[]};
const tapeSig={vet:'[]',book:'[]',size:'[]',fills:'[]'};
function tapeNum(v){
  if(v==null||v==='') return null;
  const n=typeof v==='number'?v:+v;
  return (typeof v==='number'||(typeof v==='string'&&String(v).trim()!==''))&&Number.isFinite(n)?n:null;
}
function cleanTapeRow(raw){
  if(!raw||typeof raw!=='object') return null;
  let s=String(raw.s??'').replace(/[<>]/g,'').replace(/[\u0000-\u001f]/g,'').trim();
  s=[...s].slice(0,16).join('');
  if(!s) return null;
  const g=String(raw.g??'').toLowerCase().replace(/[^a-z_]/g,'').slice(0,24);
  const r=String(raw.r??'').replace(/[\u0000-\u001f]/g,'').slice(0,40);
  const h=raw.h===1?1:0;
  const i=typeof raw.i==='string'&&/^[A-Za-z0-9_-]{6,40}$/.test(raw.i)?raw.i:null;
  const image=i?('https://cdn.dexscreener.com/cms/images/'+i+'?width=96&height=96&quality=60&format=auto'):null;
  return {s, g, r, m:tapeNum(raw.m), h, i, image};
}
function cleanTapeList(list){
  const out=[];
  for(const raw of (Array.isArray(list)?list:[])){
    if(out.length>=10) break;
    const row=cleanTapeRow(raw);
    if(row) out.push(row);
  }
  return out;
}
function tapesAll(){return {vet:deskTapes.vet,book:deskTapes.book,size:deskTapes.size,fills:deskTapes.fills};}
function storeTapes(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)) return;
  const changed={};
  let any=false;
  for(const seat of TAPE_SEATS){
    if(!Object.prototype.hasOwnProperty.call(raw, seat)) continue;
    const rows=cleanTapeList(raw[seat]);
    const sig=JSON.stringify(rows);
    if(sig===tapeSig[seat]) continue;
    tapeSig[seat]=sig; deskTapes[seat]=rows; changed[seat]=rows; any=true;
  }
  if(any) io.emit('tapes', changed);
}
function applyFeed(b){const errs=[];if(!b||typeof b!=='object')return {error:['body: obiekt JSON']};
  const ps=b.positions,acts=b.activity??[];if(!Array.isArray(ps))errs.push('positions: tablica');if(!Array.isArray(acts))errs.push('activity: tablica');
  const clean=[];if(Array.isArray(ps))ps.slice(0,50).forEach((p,i)=>{const e=[];const id=String(p&&p.id||'');if(!/^[A-Za-z0-9_.:-]{1,80}$/.test(id))e.push('id');
    const bot=String(p.bot||'').toUpperCase();if(!BOT_NAMES.includes(bot))e.push('bot');
    let symbol=cleanSymbol(p&&p.symbol);const displaySymbol=cleanSymbol(p&&p.displaySymbol)||null;if(!symbol&&displaySymbol)symbol=displaySymbol;
    const side=String(p.side||'LONG').toUpperCase();if(!['LONG','SHORT'].includes(side))e.push('side');const mode=String(p.mode||'SHADOW').toUpperCase();if(!['REAL','SHADOW'].includes(mode))e.push('mode');
    const size=p.size==null?null:pos(p.size),entry=p.entry==null?null:pos(p.entry),price=p.price==null?null:pos(p.price),ref=p.refPrice==null?null:pos(p.refPrice);
    if(p.size!=null&&size==null)e.push('size');if(p.entry!=null&&entry==null)e.push('entry');if(p.price!=null&&price==null)e.push('price');if(p.refPrice!=null&&ref==null)e.push('refPrice');
    // A symbol that filters down to nothing drops or is repaired from displaySymbol. Other field errors still reject the feed.
    if(!symbol){if(e.length)errs.push(`positions[${i}]: `+e.join(','));return;}
    if(e.length)return errs.push(`positions[${i}]: `+e.join(','));
    // Zlotr 2026-10-23 21:34: positions carry mcap, h1, h6/change6h, pass{n,wins,losses} for TABLICA
    clean.push({id:'feed-'+id.replace(/[^A-Za-z0-9_-]/g,'_'),feedId:id,feed:true,desk:true,bot,symbol,displaySymbol,address:cleanAddr(p.address),peakPct:fin(p.peakPct),side,mode,size,sizeUsd:size,entry,ref,pnlBase:entry??ref,price,
      chain:p.chain?String(p.chain).slice(0,20):null,status:p.status?String(p.status).replace(/[<>]/g,'').slice(0,200):'',note:[p.chain,p.status].filter(Boolean).join(' · ').replace(/[<>]/g,'').slice(0,200),
      tiers:(Number.isInteger(p.tiers)&&p.tiers>=0&&p.tiers<=4)?p.tiers:0,h1:fin(p.h1),h6:fin(p.h6??p.change6h),change6h:fin(p.change6h??p.h6),h24:fin(p.h24??p.change24h),change24h:fin(p.change24h??p.h24),mcap:fin(p.mcap),pass:(p.pass&&typeof p.pass==='object')?{n:Math.max(0,fin(p.pass.n)|0),wins:Math.max(0,fin(p.pass.wins)|0),losses:Math.max(0,fin(p.pass.losses)|0)}:{n:0,wins:0,losses:0},steps:cleanSteps(p.steps),image:cleanImage(p.image),openedAt:Date.parse(p.openedAt)||Date.now(),updatedAt:Date.now(),priceSource:'desk'});});
  if(errs.length)return {error:errs};
  lastFeedAt=Date.now();const res={opened:[],updated:[],closed:[],activity:0};const ids=new Set(clean.map(p=>p.id));
  scan.watch(clean.filter(p=>p.address).map(p=>({address:p.address,chain:p.chain,symbol:p.symbol,displaySymbol:p.displaySymbol})));
  const skipClose=new Set(),closePeak=new Map();
  if(Array.isArray(b.posEvents))for(const e of b.posEvents)if(e&&e.action==='CLOSE'){const pk=fin(e.peak);if(e.token){skipClose.add(cleanSymbol(e.token).toUpperCase());if(pk!=null)closePeak.set(cleanSymbol(e.token).toUpperCase(),pk);}if(e.displaySymbol){skipClose.add(cleanSymbol(e.displaySymbol).toUpperCase());if(pk!=null)closePeak.set(cleanSymbol(e.displaySymbol).toUpperCase(),pk);}}
  for(const p of clean){const names=[p.symbol,p.displaySymbol];if(p.peakPct!=null)deskFx.notePeaks(names,p.peakPct);const lp=livePnl(p);if(lp!=null)deskFx.notePeaks(names,lp);p.peak=deskFx.notePeaks(names,null);enrichPosition(p);const old=positions[p.id];positions[p.id]=p;io.emit('position',p);
    const shown=p.displaySymbol||p.symbol;if(!old){res.opened.push(p.id);botSay(p.bot,`Otwieram ${p.side} ${shown}`);bots.onPosition('open',p);deskFx.onOpen(shown,p.bot);}else res.updated.push(p.id);}
  for(const p of Object.values(positions))if(p.feed&&!ids.has(p.id)){delete positions[p.id];io.emit('positionClosed',p.id);res.closed.push(p.id);
    const cr=(b.closeReasons&&typeof b.closeReasons=='object')?b.closeReasons[p.feedId]:null;const b0=p.pnlBase,pl0=b0&&p.price?(p.price-b0)/b0*100*(p.side==='LONG'?1:-1):null;const pl=cr&&fin(cr.pct)!=null?fin(cr.pct):pl0;const why=cr&&cr.reason?' - '+str(cr.reason,90):'';const shown=p.displaySymbol||p.symbol;botSay(p.bot,`Zamykam ${shown}${pl!=null?` (${pl>=0?'+':''}${pl.toFixed(2)}%)`:''}${why}`);bots.onPosition('close',p);
    const fromEv=closePeak.get(String(p.symbol||'').toUpperCase());const fromDisp=p.displaySymbol?closePeak.get(String(p.displaySymbol).toUpperCase()):null;const feedPeak=fin(cr&&cr.peak)!=null?fin(cr&&cr.peak):(fromEv!=null?fromEv:(fromDisp!=null?fromDisp:null));
    if(!skipClose.has(String(p.symbol||'').toUpperCase())&&!(p.displaySymbol&&skipClose.has(String(p.displaySymbol).toUpperCase())))deskFx.onClose(shown,pl,cr&&fin(cr.net),feedPeak,[p.symbol,p.displaySymbol]);}
  save();io.emit('positions',allPositions());
  // activity -> chat + bubbles (+ errand when the bot is idle); first feed only marks history as seen
  const first=feedSeen.size===0;const fresh=[];
  for(const a of (Array.isArray(acts)?acts.slice(-200):[])){if(!a)continue;const bot=String(a.bot||'').toUpperCase();if(!BOT_NAMES.includes(bot))continue;
    const text=deskFx.scrub(bot,String(a.text||'').replace(/[<>]/g,'').replace(/[\u0000-\u001f]/g,'').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,'').slice(0,240));if(!text)continue;const ts=String(a.ts||'');const k=ts+'|'+bot+'|'+text;if(feedSeen.has(k))continue;feedSeen.add(k);
    const item={ts,bot,text,kind:String(a.kind||'').slice(0,40)};const prev=feedActivity[feedActivity.length-1];
    // Zlotr 2026-10-25 01:10: same bot + same text (ignoring HH:MM) as previous line -> refresh time, no new chat line
    if(prev&&prev.bot===bot&&noTm(prev.text)===noTm(text)){prev.ts=ts;prev.text=text;continue;}
    feedActivity.push(item);fresh.push(item);}
  while(feedActivity.length>200)feedActivity.shift();if(feedSeen.size>5000)feedSeen.clear();
  // Zlotr 2026-10-23 21:28: within same-second bot burst: VET summary→pass→reject→handoff; SCAN batch→handoff; RISK Pilnuje IV→…→FRESH
  function riskStageRank(text){const t=String(text||'');if(/\bFRESH\b/.test(t))return 5;if(/\bSTAGE\s*0\b/i.test(t)||/:\s*Stage\s*0\b/i.test(t))return 4;const m=/\bStage\s+(IV|III|II|I)\b/i.exec(t);if(m)return({IV:0,III:1,II:2,I:3})[m[1].toUpperCase()];return 6;}
  function chatKindRank(a){const k=String(a.kind||''),bot=String(a.bot||'').toUpperCase();
   if(bot==='VET'){if(k==='vet.summary')return 0;if(k==='soft.pass'||k==='hard.pass')return 1;if(k==='soft.reject'||k==='hard.reject'||k==='vet.reject')return 2;if(k==='handoff')return 3;return 9;}
   if(bot==='SCAN'){if(k==='scan.batch')return 0;if(k==='handoff')return 1;return 9;}
   if(bot==='RISK'&&(k==='position.open'||/^Pilnuje\b/i.test(a.text||'')))return riskStageRank(a.text);
   return 9;}
  function chatBurstSort(a,c){const ta=Date.parse(a.ts)||0,tc=Date.parse(c.ts)||0;const dt=ta-tc;if(Math.abs(dt)>=1000)return dt;if(String(a.bot).toUpperCase()===String(c.bot).toUpperCase()){const r=chatKindRank(a)-chatKindRank(c);if(r)return r;}return dt;}
  const announce=first?fresh.slice(-3):fresh.slice(-168); // Zlotr 2026-10-20 22:28: 7 bots x 24 (was 6)
  res.activity=fresh.length;
  announce.sort(chatBurstSort);
  announce.forEach((a,i)=>setTimeout(()=>{const tm=/^\d\d:\d\d /.test(a.text)?a.text.slice(0,6):'',bt=tm?a.text.slice(6):a.text;io.emit('chat',{system:true,bot:a.bot,text:`${tm}🤖 ${a.bot}: ${bt}`,kind:a.kind||'',scope:'global',ts:Date.now()});io.emit('bubble',{id:'bot-'+a.bot,text:bt});bots.nudge(a.bot);},i*1500));
  if(b.top10&&Array.isArray(b.top10)&&b.top10.length){desk={...(desk||{}),top10:b.top10.slice(0,30),top10_cycle_ts:b.top10_cycle_ts,top10_prev:Array.isArray(b.top10_prev)?b.top10_prev.slice(0,30):null,top10_prev_cycle_ts:b.top10_prev_cycle_ts||null,top10_rule:b.top10_rule,updatedAt:b.updatedAt};publishDesk();}
  for(const seat of SIEVE_SEATS){const key=seat+'_sieve'; if(Object.prototype.hasOwnProperty.call(b,key)) storeSieve(seat, b[key]);}
  if(b.tapes&&typeof b.tapes==='object') storeTapes(b.tapes);
  if(b.news&&typeof b.news==='object'&&Array.isArray(b.news.items)){const items=b.news.items.slice(0,20).map(x=>({title:String(x&&x.title||'').replace(/[<>]/g,'').slice(0,140),source:String(x&&x.source||'').replace(/[<>]/g,'').slice(0,40),category:String(x&&x.category||'').slice(0,20),publishedAt:+(x&&x.publishedAt)||null})).filter(x=>x.title);
    if(items.length){feedNews={items,updatedAt:Date.parse(b.news.updatedAt)||Date.now(),error:null,source:'feed:'+String(b.news.source||'desk').slice(0,30)};io.emit('ticker',tickerOut());}}
  if(b.botEvents&&typeof b.botEvents==='object'){const ev={};for(const n of BOT_NAMES){const l=b.botEvents[n];ev[n]=(Array.isArray(l)?l:[]).slice(0,10).map(x=>({ts:String(x&&x.ts||'').slice(0,40),
     text:deskFx.scrub(n,String(x&&x.text||'').replace(/[<>]/g,'').replace(/[\u0000-\u001f]/g,'').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,'').replace(/0x[0-9a-fA-F]{6,}/g,'').replace(/[1-9A-HJ-NP-Za-km-z]{40,}/g,'').replace(/\s+/g,' ').trim()).slice(0,200)})).filter(x=>x.text);}bots.setEvents(ev);}
  if(Array.isArray(b.posEvents)){posEvents=cleanPosEvents(b.posEvents);io.emit('posEvents',posEvents);deskFx.takePos(posEvents);}
  deskFx.onActivity(fresh);deskFx.arm();
  if(b.portfolio!==undefined){const pf=cleanPortfolio(b.portfolio);if(pf){pf.closeStages=pickStages(b.portfolio,posEvents,pf);portfolio=pf;io.emit('portfolio',portfolio);}}
  return res;}
app.post('/api/feed',auth,(q,r)=>{const res=applyFeed(q.body);if(res.error)return r.status(400).json({error:'Błędne dane',details:res.error});r.json({ok:true,...res});});
const noTm=t=>String(t||'').replace(/^\d\d:\d\d /,'');
const dedupAdj=l=>{const o=[];for(const a of l){const p=o[o.length-1];if(p&&p.bot===a.bot&&noTm(p.text)===noTm(a.text))o[o.length-1]=a;else o.push(a);}return o;};
app.get('/api/feed',(q,r)=>{
  const body={lastFeedAt:lastFeedAt||null,positions:Object.values(positions).filter(p=>p.feed),activity:dedupAdj(feedActivity).slice(-100),posEvents};
  if(SIEVE_ENABLED) body.sieves=sieveSnapshot();
  sendCachedJson(q,r,body);
});
app.get('/api/scan',(q,r)=>{try{r.json(scan.snapshot());}catch(e){r.status(500).json({error:'scan'});}});
app.get('/api/tapes',(q,r)=>sendCachedJson(q,r,tapesAll()));
app.get('/api/sieve',(q,r)=>{
  if(!SIEVE_ENABLED) return r.json([]);
  const seat=String(q.query.seat||'').toLowerCase();
  if(!seat) return r.json(sieveSnapshot());
  if(!SIEVE_SEATS.includes(seat)) return r.status(400).json({error:'seat'});
  r.json(sieveWire(seat, seatSieves[seat]));
});
app.get('/api/vet',(q,r)=>{
  if(!SIEVE_ENABLED) return r.json([]);
  r.json(sieveWire('vet', seatSieves.vet));
});
app.get('/api/bot-events',(q,r)=>r.json(bots.events()));
app.get('/api/portfolio',(q,r)=>sendCachedJson(q,r,portfolio||{empty:true,trades:0,series:[],recent:[],note:'brak historii portfela (feed jeszcze nie przysłał danych)'}));
app.get('/api/desk',(q,r)=>r.json(desk||{error:'brak board.json'}));
io.on('connection',s=>{
  s.emit('top10',deskTop10()||top10);
  s.emit('scan',scan.wire());
  s.emit('tapes',tapesAll());
  if(SIEVE_ENABLED) for(const seat of SIEVE_SEATS) s.emit('sieve', sieveWire(seat, seatSieves[seat]));
  s.emit('positions',allPositions());
  if(portfolio)s.emit('portfolio',portfolio);s.emit('posEvents',posEvents);
  s.emit('ticker',tickerOut());
  s.emit('printer',{pile:bots.printer()});
  s.on('join',d=>{
    if(d&&d.spectate&&!players[s.id]){s.emit('init',{you:null,players,spectate:true});return;}
    if(players[s.id])return;
    const p={id:s.id,name:clean(d&&d.name,16)||'Anon',color:COLORS.includes(d&&d.color)?d.color:COLORS[0],sprite:Math.max(0,Math.min(3,(d&&d.sprite)|0)),x:MAP.SPAWN.x,y:MAP.SPAWN.y,dir:'down'};
    p.zone=MAP.zoneAt(p.x,p.y);players[s.id]=p;
    s.emit('init',{you:s.id,players});s.broadcast.emit('playerJoined',p);
    io.emit('chat',{system:true,text:`${p.name} wchodzi do biura`,scope:'global',ts:Date.now()});
  });
  s.on('move',d=>{const p=players[s.id];if(!p||!d)return;const x=+d.x,y=+d.y;if(!isFinite(x)||!isFinite(y))return;
    if(Math.hypot(x-p.x,y-p.y)>64||MAP.blocked(x,y))return s.emit('correct',{x:p.x,y:p.y});
    p.x=x;p.y=y;p.dir=['up','down','left','right'].includes(d.dir)?d.dir:p.dir;p.zone=MAP.zoneAt(x,y);
    s.broadcast.emit('playerMoved',{id:p.id,x,y,dir:p.dir,zone:p.zone});});
  s.on('chat',d=>{const p=players[s.id];if(!p)return;const text=clean(d&&d.text,200);if(!text)return;
    const scope=d.scope==='zone'?'zone':'global';const m={id:p.id,name:p.name,color:p.color,text,scope,zone:p.zone,ts:Date.now()};
    if(scope==='global')io.emit('chat',m);else for(const q of Object.values(players))if(q.zone===p.zone)io.to(q.id).emit('chat',m);});
  s.on('disconnect',()=>{const p=players[s.id];if(!p)return;delete players[s.id];io.emit('playerLeft',s.id);
    io.emit('chat',{system:true,text:`${p.name} wychodzi`,scope:'global',ts:Date.now()});});
});
const PORT=process.env.PORT||3000;srv.listen(PORT,()=>console.log('Arcade Office na porcie '+PORT));
