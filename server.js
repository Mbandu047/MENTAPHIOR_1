const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { analyze, evaluate: evaluateConfluence, CORE: CORE_TIMEFRAMES } = require('./analysis_engine_v2');

const root = __dirname;
function loadLocalEnv(){try{const file=path.join(root,'.env');if(!fs.existsSync(file))return;for(const line of fs.readFileSync(file,'utf8').split(/\r?\n/)){const match=line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);if(!match||match[1] in process.env)continue;let value=match[2];if((value.startsWith('"')&&value.endsWith('"'))||(value.startsWith("'")&&value.endsWith("'")))value=value.slice(1,-1);process.env[match[1]]=value}}catch(error){console.error('Could not read local environment settings:',error.message)}}
loadLocalEnv();
const port = Number(process.env.PORT || 4173);
const bridgeUrl = process.env.MENTAPHOR_MT5_BRIDGE_URL || 'http://127.0.0.1:4180';
const bridgePort = Number(new URL(bridgeUrl).port || 4180);
const bridgePython = process.env.MENTAPHOR_MT5_PYTHON || path.join(root,'.venv','Scripts','python.exe');
const bridgeManager = { child:null, starting:null };
const db = new DatabaseSync(path.join(root, 'data', 'mentaphior.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS local_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE,
    password_salt TEXT NOT NULL, password_hash TEXT NOT NULL, age INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS local_sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES local_users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    instrument TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('BUY','SELL')),
    entry REAL NOT NULL,
    exit REAL,
    stop_loss REAL,
    take_profit REAL,
    volume REAL NOT NULL,
    net_pnl REAL,
    strategy TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    opened_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'manual',
    account TEXT,
    position_id TEXT,
    closed_at TEXT,
    status TEXT NOT NULL DEFAULT 'closed'
  );
  CREATE TABLE IF NOT EXISTS mt5_deals (
    account TEXT NOT NULL,
    ticket TEXT NOT NULL,
    position_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    PRIMARY KEY(account,ticket)
  );
  CREATE TABLE IF NOT EXISTS execution_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, params TEXT NOT NULL,
    result TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS market_signals (
    id TEXT PRIMARY KEY, symbol TEXT NOT NULL, direction TEXT NOT NULL, score INTEGER NOT NULL,
    status TEXT NOT NULL, signal_key TEXT NOT NULL, details TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, resolved_at TEXT
  );
  CREATE TABLE IF NOT EXISTS journal_attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    journal_id INTEGER NOT NULL REFERENCES journal(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    event_key TEXT NOT NULL,
    filename TEXT NOT NULL,
    event_time TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '{}',
    UNIQUE(journal_id,event_type,event_key)
  );
  CREATE TABLE IF NOT EXISTS pretrade_reviews (
    id TEXT PRIMARY KEY, symbol TEXT NOT NULL, direction TEXT NOT NULL, verdict TEXT NOT NULL,
    inputs TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS auto_trade_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, signal_key TEXT NOT NULL,
    status TEXT NOT NULL, details TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(symbol,signal_key)
  );
  CREATE TABLE IF NOT EXISTS active_storylines (
    id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL, timeframe TEXT NOT NULL,
    direction TEXT NOT NULL, key_level REAL NOT NULL, status TEXT NOT NULL,
    started_at TEXT NOT NULL, started_bar INTEGER NOT NULL, ended_at TEXT, end_reason TEXT
  );
`);
const journalColumns = new Set(db.prepare('PRAGMA table_info(journal)').all().map(x=>x.name));
for (const [name,definition] of [['source',"TEXT NOT NULL DEFAULT 'manual'"],['account','TEXT'],['position_id','TEXT'],['status',"TEXT NOT NULL DEFAULT 'closed'"],['screenshot','TEXT'],['closed_at','TEXT'],['setup_notes',"TEXT NOT NULL DEFAULT ''"],['trade_details',"TEXT NOT NULL DEFAULT ''"]]) if(!journalColumns.has(name)) db.exec(`ALTER TABLE journal ADD COLUMN ${name} ${definition}`);
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS journal_mt5_position ON journal(account,position_id) WHERE source='mt5' AND account IS NOT NULL AND position_id IS NOT NULL");
const defaults = { maxRiskPercent: 1, maxDailyLoss: 100, maxLotSize: 1, maxOpenPositions: 3, minRiskReward: 2, tradingLocked: true };
const getSetting = db.prepare('SELECT value FROM settings WHERE key=?');
const saveSetting = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
if (!getSetting.get('risk')) saveSetting.run('risk', JSON.stringify(defaults));

const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };
const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
async function readJson(req,maxBytes=32_000) {
  let raw = ''; for await (const chunk of req) { raw += chunk; if (raw.length > maxBytes) throw new Error('Request too large'); }
  return JSON.parse(raw || '{}');
}
function validNumber(v, min = 0) { return typeof v === 'number' && Number.isFinite(v) && v >= min; }
const hashPassword=(password,salt)=>crypto.scryptSync(password,salt,64).toString('hex');
const sessionUser=req=>{const raw=String(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('tf_session='))?.slice(11);if(!raw||! /^[a-f0-9]{64}$/.test(raw))return null;const hash=crypto.createHash('sha256').update(raw).digest('hex');db.prepare('DELETE FROM local_sessions WHERE expires_at < ?').run(Date.now());return db.prepare('SELECT u.id,u.email,u.age FROM local_users u JOIN local_sessions s ON s.user_id=u.id WHERE s.token_hash=? AND s.expires_at>?').get(hash,Date.now())||null};
function startSession(res,userId){const token=crypto.randomBytes(32).toString('hex'),hash=crypto.createHash('sha256').update(token).digest('hex'),expires=Date.now()+30*86400000;db.prepare('INSERT INTO local_sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(hash,userId,expires);res.setHeader('Set-Cookie',`tf_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`)}
const risk = () => JSON.parse(getSetting.get('risk').value);
const orderPreviews=new Map();
// Auto trading is deliberately process-local and always starts disarmed after a restart.
const autoTrading={enabled:false,config:null,lastStatus:'OFF',lastMessage:'Automatic trading is off.',lastAttempt:null,lastEvaluation:null};
let autoTradingBusy=false,autoTradingLastBar=null;
async function bridgeJson(route,body,timeout=10000){const r=await fetch(`${bridgeUrl}${route}`,{method:body?'POST':'GET',headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(timeout)});const value=await r.json();if(!r.ok){const err=new Error(value.error||`MT5 bridge request failed (${r.status}).`);Object.assign(err,value);throw err}return value}
const tradingDayEAT=(date=new Date())=>date.toLocaleDateString('en-CA',{timeZone:'Africa/Nairobi'});
async function tradeRules(symbol,overview,ignoreReservation=null){
  const today=tradingDayEAT();
  const entries=(overview.deals||[]).filter(d=>Number(d.entry)===0&&tradingDayEAT(new Date(d.time))===today);
  const brokerCount=new Set(entries.map(d=>String(d.order||d.ticket))).size,localCount=db.prepare("SELECT created_at,result FROM execution_audit WHERE action='order'").all().filter(x=>{try{const r=JSON.parse(x.result);return (r.confirmed===true||r.status==='sending'||r.status==='outcome_unknown')&&tradingDayEAT(new Date(x.created_at))===today}catch{return false}}).length;
  const confirmedCount=Math.max(brokerCount,Number(localCount||0)),reservations=[...orderPreviews.entries()].filter(([token,p])=>token!==ignoreReservation&&p.action==='order'&&p.expires>Date.now()&&p.dailyDay===today).length,count=confirmedCount+reservations;
  return {ok:true,dailyTradeCount:count,maxDailyTrades:null,tradingDay:today,tradingTimezone:'Africa/Nairobi',resetsAt:'00:00 EAT',newsBlackoutEnabled:false};
}
function consecutiveLossStreakToday(deals){
  const today=tradingDayEAT(),closed=(deals||[]).filter(d=>[1,3].includes(Number(d.entry))&&tradingDayEAT(new Date(d.time))===today),positions=new Map();
  for(const d of closed){const id=String(d.positionId||d.position_id||d.position||d.order||d.ticket);const x=positions.get(id)||{time:0,pnl:0};x.time=Math.max(x.time,Date.parse(d.time)||0);x.pnl+=Number(d.profit||0)+Number(d.commission||0)+Number(d.swap||0);positions.set(id,x)}
  const ordered=[...positions.values()].sort((a,b)=>b.time-a.time);let n=0;for(const x of ordered){if(x.pnl<0)n++;else break}return n;
}
function refreshStoryline(symbol,input,market){
  const tf=String(input.storylineTimeframe||''),dir=String(input.direction||''),level=Number(input.keyLevel),bars=market.timeframes?.[tf]||[],last=bars.length>1?bars.at(-2):null,close=Number(last?.close),barTime=Number(last?.time);
  if(!['MN1','W1','D1'].includes(tf)||!Number.isFinite(level)||!Number.isFinite(close)||!Number.isFinite(barTime)){input.storylineActive=false;return {active:false,reason:'Storyline timeframe candle or key close level is unavailable.'}}
  const existing=db.prepare("SELECT * FROM active_storylines WHERE symbol=? AND timeframe=? AND status='Active' ORDER BY started_at DESC LIMIT 1").get(symbol,tf);
  if(existing){const invalid=existing.direction==='BUY'?close<existing.key_level:close>existing.key_level;
    if(invalid){db.prepare("UPDATE active_storylines SET status='Invalidated',ended_at=?,end_reason=? WHERE id=?").run(new Date().toISOString(),`Closed ${close} through key level ${existing.key_level}.`,existing.id)}
    else if(existing.direction===dir){input.keyLevel=Number(existing.key_level);input.storylineActive=true;input.storylineRejection=true;input.storylineLowerBreak=true;return {active:true,id:existing.id,keyLevel:existing.key_level,timeframe:tf,direction:dir}}
    else{input.storylineActive=false;return {active:false,reason:`An active ${existing.direction} ${tf} storyline conflicts with this direction.`}}
  }
  const closeOnExpectedSide=dir==='BUY'?close>=level:close<=level;
  if(!closeOnExpectedSide){input.storylineActive=false;return {active:false,reason:`Latest closed ${tf} candle ${close} is on the wrong side of key level ${level}.`}}
  if(input.storylineRejection===true&&input.storylineLowerBreak===true){
    const created=new Date().toISOString(),result=db.prepare("INSERT INTO active_storylines(symbol,timeframe,direction,key_level,status,started_at,started_bar) VALUES(?,?,?,?,'Active',?,?)").run(symbol,tf,dir,level,created,barTime);
    input.storylineActive=true;return {active:true,id:Number(result.lastInsertRowid),keyLevel:level,timeframe:tf,direction:dir};
  }
  input.storylineActive=false;return {active:false,reason:'Automatic storyline rejection and lower-timeframe confirmation are not both present.'};
}
function refreshAllStorylines(symbol,market){
  const rows=db.prepare("SELECT * FROM active_storylines WHERE symbol=? AND status='Active'").all(symbol),now=new Date().toISOString();
  for(const row of rows){const bars=market.timeframes?.[row.timeframe]||[],last=bars.length>1?bars.at(-2):null,close=Number(last?.close);if(!Number.isFinite(close))continue;const crossed=row.direction==='BUY'?close<row.key_level:close>row.key_level;if(crossed)db.prepare("UPDATE active_storylines SET status='Invalidated',ended_at=?,end_reason=? WHERE id=?").run(now,`Closed ${close} through key level ${row.key_level}.`,row.id)}
  return db.prepare("SELECT timeframe,direction,key_level,started_at,started_bar FROM active_storylines WHERE symbol=? AND status='Active' ORDER BY started_at DESC").all(symbol);
}
async function readCoreMarket(symbol){
  const market=await bridgeJson(`/analysis?symbol=${encodeURIComponent(symbol)}`,undefined,12000),clock=brokerQuoteClock(market.quote?.time);
  for(const tf of Object.keys(market.timeframes||{}))market.timeframes[tf]=normalizeBrokerBars(market.timeframes[tf],clock.correctionMinutes);
  if(clock.time)market.quote.time=clock.time;return {market,clock};
}
async function revalidateReview(review,overview,ignoreReservation=null){
  const saved=typeof review==='string'?db.prepare('SELECT * FROM pretrade_reviews WHERE id=?').get(review):review;
  if(!saved||saved.verdict!=='PASS'||Date.parse(saved.expires_at)<Date.now())throw new Error('A current passing confluence review is required. Re-evaluate the setup.');
  const inputs=JSON.parse(saved.inputs),{market,clock}=await readCoreMarket(saved.symbol),storyline=refreshStoryline(saved.symbol,inputs,market);
  const rules=await tradeRules(saved.symbol,overview,ignoreReservation);
  const preview=await bridgeJson('/order/preview',{symbol:saved.symbol,direction:saved.direction,volume:Number(inputs.volume),stopLoss:Number(inputs.stopLoss),takeProfit:Number(inputs.takeProfit)});
  const limits=risk(),maxRisk=overview.account.balance*limits.maxRiskPercent/100;
  const today=tradingDayEAT(),realized=(overview.deals||[]).filter(d=>tradingDayEAT(new Date(d.time))===today).reduce((s,d)=>s+Number(d.profit||0)+Number(d.commission||0)+Number(d.swap||0),0),floating=(overview.positions||[]).reduce((s,p)=>s+Number(p.profit||0)+Number(p.swap||0),0);
  const riskOk=!limits.tradingLocked&&preview.volume<=limits.maxLotSize&&preview.estimatedRisk<=maxRisk&&preview.riskReward>=limits.minRiskReward&&realized+floating-preview.estimatedRisk>-limits.maxDailyLoss;
  const gate=evaluateConfluence(market,inputs,{tradeRules:rules,lossStreak:consecutiveLossStreakToday(overview.deals),riskOk,riskMessage:riskOk?'Broker-calculated risk, volume, daily loss and reward/risk pass.':'Trading lock, daily loss, volume, risk, or reward/risk violates saved limits.'});
  if(!clock.fresh||gate.verdict!=='PASS')throw Object.assign(new Error('Confluence review no longer passes. Re-evaluate before placing an order.'),{review:gate});
  return {saved,inputs,market,preview,gate,storyline};
}
async function autoTradeCycle(){
  if(!autoTrading.enabled||!autoTrading.config||autoTradingBusy)return;
  autoTradingBusy=true;
  const config={...autoTrading.config},now=new Date().toISOString();
  try{
    const overview=await bridgeJson('/overview?days=2',undefined,7000);
    if(!liveAccountAllowed(overview.account.tradeMode))throw new Error('Live-account execution is disabled by the existing MT5 live-trading safeguard.');
    const {market,clock}=await readCoreMarket(config.symbol);
    if(!clock.fresh)throw new Error('MT5 quote is stale or unavailable. Auto trading is paused until a fresh quote arrives.');
    const m5=market.timeframes?.M5||[],closedM5=m5.length>1?m5.at(-2):null;
    if(!closedM5?.time)throw new Error('A confirmed, closed M5 candle is not available.');
    const barKey=`${config.symbol}:${closedM5.time}`;
    if(autoTradingLastBar===barKey)return;
    autoTradingLastBar=barKey;
    autoTrading.lastEvaluation=now;
    const report=analyze(market,config.threshold);
    if(!report.dataFresh||!['BUY','SELL'].includes(report.signal)||!report.direction){autoTrading.lastStatus='ARMED · WAITING';autoTrading.lastMessage=`${config.symbol}: ${report.status||report.signal||'No confirmed setup'}; no order sent.`;return}
    const signalKey=String(report.signalKey||`${config.symbol}:${closedM5.time}:${report.direction}`);
    const prior=db.prepare('SELECT status FROM auto_trade_attempts WHERE symbol=? AND signal_key=?').get(config.symbol,signalKey);
    if(prior){autoTrading.lastStatus='ARMED · SIGNAL ALREADY HANDLED';autoTrading.lastMessage=`${config.symbol} ${report.direction}: this setup was already processed (${prior.status}); duplicate order suppressed.`;return}
    if(overview.positions.some(p=>String(p.symbol).toUpperCase()===config.symbol))throw new Error(`A ${config.symbol} position is already open; another entry on this symbol is blocked.`);
    const direction=report.direction,stopLoss=Number(report.stopLoss),takeProfit=Number(report.takeProfits?.[0]);
    if(!(stopLoss>0&&takeProfit>0))throw new Error('The confirmed setup has no valid broker-side stop and target.');
    const limits=risk(),rules=await tradeRules(config.symbol,overview),input={symbol:config.symbol,direction,volume:config.volume,stopLoss,takeProfit,threshold:config.threshold,accountMode:config.accountMode};
    let preview;
    try{preview=await bridgeJson('/order/preview',input)}catch(e){throw new Error(`MT5 order preflight failed: ${e.message}`)}
    const realized=(overview.deals||[]).filter(d=>tradingDayEAT(new Date(d.time))===tradingDayEAT()).reduce((s,d)=>s+Number(d.profit||0)+Number(d.commission||0)+Number(d.swap||0),0);
    const floating=(overview.positions||[]).reduce((s,p)=>s+Number(p.profit||0)+Number(p.swap||0),0);
    const maxRisk=Number(overview.account.balance)*limits.maxRiskPercent/100;
    const riskOk=!limits.tradingLocked&&overview.positions.length<limits.maxOpenPositions&&preview.volume<=limits.maxLotSize&&preview.estimatedRisk<=maxRisk&&preview.riskReward>=limits.minRiskReward&&realized+floating-preview.estimatedRisk>-limits.maxDailyLoss;
    const riskMessage=riskOk?`Broker risk ${overview.account.currency} ${Number(preview.estimatedRisk).toFixed(2)}; R/R ${Number(preview.riskReward).toFixed(2)}; configured position and daily loss limits pass.`:'Trading lock, open-position count, daily loss, volume, per-trade risk, or reward/risk limit failed.';
    const gate=evaluateConfluence(market,input,{tradeRules:rules,lossStreak:consecutiveLossStreakToday(overview.deals),riskOk,riskMessage});
    if(gate.verdict!=='PASS')throw new Error(`Automatic pre-trade check returned ${gate.verdict}: ${(gate.missing||[]).join(', ')||riskMessage}`);
    // Re-read the quote and account immediately before sending, then enforce all money limits again.
    const freshOverview=await bridgeJson('/overview?days=2',undefined,7000),freshRead=await readCoreMarket(config.symbol);
    if(!freshRead.clock.fresh)throw new Error('Quote became stale during the final pre-trade check.');
    if(freshOverview.positions.some(p=>String(p.symbol).toUpperCase()===config.symbol)||freshOverview.positions.length>=limits.maxOpenPositions)throw new Error('Open-position limit changed during the final pre-trade check.');
    const freshRules=await tradeRules(config.symbol,freshOverview),freshAnalysis=analyze(freshRead.market,config.threshold);
    if(freshAnalysis.signal!==direction||freshAnalysis.signalKey!==report.signalKey||!freshAnalysis.dataFresh)throw new Error('The confirmed setup changed during the final check; no order was sent.');
    if(!freshRules.ok)throw new Error(freshRules.error||'Daily trading safeguards failed.');
    const finalPreview=await bridgeJson('/order/preview',{symbol:config.symbol,direction,volume:config.volume,stopLoss,takeProfit});
    const dayPnl=(freshOverview.deals||[]).filter(d=>tradingDayEAT(new Date(d.time))===tradingDayEAT()).reduce((s,d)=>s+Number(d.profit||0)+Number(d.commission||0)+Number(d.swap||0),0)+(freshOverview.positions||[]).reduce((s,p)=>s+Number(p.profit||0)+Number(p.swap||0),0);
    const finalRiskOk=!limits.tradingLocked&&finalPreview.volume<=limits.maxLotSize&&finalPreview.estimatedRisk<=Number(freshOverview.account.balance)*limits.maxRiskPercent/100&&finalPreview.riskReward>=limits.minRiskReward&&dayPnl-finalPreview.estimatedRisk>-limits.maxDailyLoss;
    if(!finalRiskOk)throw new Error('Final broker quote no longer meets the saved risk limits. No order was sent.');
    const finalGate=evaluateConfluence(freshRead.market,{...input,volume:finalPreview.volume},{tradeRules:freshRules,lossStreak:consecutiveLossStreakToday(freshOverview.deals),riskOk:finalRiskOk,riskMessage:'Final broker quote and saved risk limits pass.'});
    if(finalGate.verdict!=='PASS')throw new Error(`Final confluence check returned ${finalGate.verdict}: ${(finalGate.missing||[]).join(', ')}`);
    if(!autoTrading.enabled)throw new Error('Auto trading was switched off before order submission.');
    const sentAt=new Date().toISOString();
    db.prepare("INSERT INTO auto_trade_attempts(symbol,signal_key,status,details,created_at,updated_at) VALUES(?,?,'SENDING',?,?,?)").run(config.symbol,signalKey,JSON.stringify({direction,score:report.score,closedM5Time:closedM5.time,entry:finalPreview.entryPrice,volume:finalPreview.volume,stopLoss,takeProfit}),sentAt,sentAt);
    let result;
    try{result=await auditedBridgeSend('auto-order',{symbol:config.symbol,direction,volume:finalPreview.volume,stopLoss,takeProfit,signalKey},'/order/send',{previewId:finalPreview.previewId})}
    catch(e){db.prepare('UPDATE auto_trade_attempts SET status=?,details=?,updated_at=? WHERE symbol=? AND signal_key=?').run(e.outcomeUnknown?'OUTCOME UNKNOWN':'NOT CONFIRMED',JSON.stringify({error:e.message}),new Date().toISOString(),config.symbol,signalKey);throw e}
    const status=result.confirmed?'CONFIRMED':result.stage==='check'?'NOT SENT':'OUTCOME UNKNOWN';
    db.prepare('UPDATE auto_trade_attempts SET status=?,details=?,updated_at=? WHERE symbol=? AND signal_key=?').run(status,JSON.stringify({direction,score:report.score,order:result.order,deal:result.deal,price:result.price,comment:result.comment}),new Date().toISOString(),config.symbol,signalKey);
    autoTrading.lastAttempt=new Date().toISOString();autoTrading.lastStatus=result.confirmed?'ARMED · ORDER SENT':'ARMED · ORDER NOT CONFIRMED';autoTrading.lastMessage=result.confirmed?`MT5 confirmed ${config.symbol} ${direction} ${result.volume||finalPreview.volume} lots at ${result.price}.`:`MT5 did not confirm the request (${result.comment||result.retcode||'unknown'}). This setup will not be retried automatically.`;
  }catch(e){autoTrading.lastStatus=autoTrading.enabled?'ARMED · SAFETY PAUSE':'OFF';autoTrading.lastMessage=String(e.message||e);}
  finally{autoTradingBusy=false;}
}
async function auditedBridgeSend(action,params,route,payload){
  const audit=db.prepare('INSERT INTO execution_audit(action,params,result,created_at) VALUES(?,?,?,?)').run(action,JSON.stringify(params),JSON.stringify({status:'sending'}),new Date().toISOString());
  try{
    const result=await bridgeJson(route,payload,60000);
    db.prepare('UPDATE execution_audit SET result=? WHERE id=?').run(JSON.stringify(result),audit.lastInsertRowid);
    return result;
  }catch(err){
    const detail=String(err?.message||'Unknown local bridge failure'),preSend=err?.sent===false||err?.stage==='prepare'||err?.stage==='check';
    db.prepare('UPDATE execution_audit SET result=? WHERE id=?').run(JSON.stringify({status:preSend?'not_sent':'outcome_unknown',stage:err?.stage||null,error:detail}),audit.lastInsertRowid);
    const failure=new Error(preSend?`MT5 rejected the request before sending it; no trade was placed. (${detail})`:`MT5 did not confirm the request. Check open positions and account history before trying again. (${detail})`);
    failure.outcomeUnknown=!preSend;throw failure;
  }
}
function liveAccountAllowed(tradeMode){return tradeMode!==2||process.env.MENTAPHOR_LIVE_ENABLED==='1'}
const activeSignalSql="SELECT * FROM market_signals WHERE symbol=? AND status IN ('Developing','Waiting for confirmation','Confirmed') ORDER BY created_at DESC LIMIT 1";
function signalHistory(symbol,limit=12){return db.prepare('SELECT id,symbol,direction,score,status,details,created_at,updated_at FROM market_signals WHERE symbol=? ORDER BY created_at DESC LIMIT ?').all(symbol,limit).map(x=>({...x,details:JSON.parse(x.details)}))}
function closeTrackedSignal(row,price){if(!row||row.status!=='Confirmed')return null;const d=JSON.parse(row.details),targets=d.takeProfits||[],isBuy=row.direction==='BUY';if(isBuy&&price<=d.stopLoss||!isBuy&&price>=d.stopLoss)return 'Stop Loss Reached';for(let i=targets.length-1;i>=0;i--)if(isBuy?price>=targets[i]:price<=targets[i])return `Take Profit ${i+1} Reached`;return null}
function updateSignalRow(row,status,details,now,resolved=false){db.prepare('UPDATE market_signals SET status=?,score=?,details=?,updated_at=?,resolved_at=? WHERE id=?').run(status,details.score,JSON.stringify(details),now,resolved?now:null,row.id)}
function brokerQuoteClock(when){const rawTime=Date.parse(when||''),now=Date.now();if(!Number.isFinite(rawTime))return {fresh:false,ageMs:Infinity,time:null,correctionMinutes:0};const rawAge=now-rawTime;let correction=0;if(rawAge< -180000){const hour=Math.round(-rawAge/3600000);if(hour>=1&&hour<=3)correction=hour*3600000}const ageMs=rawAge+correction;return {fresh:ageMs>=-60000&&ageMs<=180000,ageMs,time:new Date(rawTime-correction).toISOString(),correctionMinutes:correction/60000}}
function normalizeBrokerBars(bars,correctionMinutes){const offset=correctionMinutes*60;return Array.isArray(bars)?bars.map(bar=>({...bar,time:Number(bar.time)-offset})):bars}

function accountEmailConfig(){const apiKey=String(process.env.RESEND_API_KEY||'').trim(),from=String(process.env.TITANFORGE_EMAIL_FROM||'').trim(),address=from.match(/<([^<>]+)>/)?.[1]||from;return{apiKey,from,configured:Boolean(apiKey&&!/replace|your_|example|placeholder/i.test(apiKey)&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))}}
async function sendAccountWelcomeEmail(email,age){
  const {apiKey,from,configured}=accountEmailConfig();
  if(!configured)return{sent:false,reason:'Email needs a valid Resend key and sender email address in the project .env file.'};
  const safeEmail=email.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  try{const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json'},body:JSON.stringify({from,to:[email],subject:'Welcome to Mentaphior Solutions',text:`Your Mentaphior Solutions account has been created for ${email}.\n\nThis account is currently stored on the computer where it was created. Keep your password private.`,html:`<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#17212b"><h1 style="color:#d94d62">Welcome to Mentaphior Solutions</h1><p>Your account has been created for <b>${safeEmail}</b>.</p><p>This account is currently stored on the computer where it was created. Keep your password private.</p><p style="color:#71808c;font-size:12px">If you did not create this account, you can ignore this message.</p></div>`}),signal:AbortSignal.timeout(10000)});if(!response.ok){console.error(`Mentaphior Solutions welcome email provider returned HTTP ${response.status}.`);return{sent:false,reason:'Account created, but the email provider could not send the welcome message.'}}return{sent:true}}catch(error){console.error('Mentaphior Solutions welcome email delivery failed:',error.name||'provider error');return{sent:false,reason:'Account created, but email delivery is temporarily unavailable.'}}
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if(url.pathname==='/api/auth/email-status'&&req.method==='GET')return send(res,200,{configured:accountEmailConfig().configured,provider:'Resend'});
    if(url.pathname==='/api/auth/me'&&req.method==='GET')return send(res,200,{user:sessionUser(req)});
    if(url.pathname==='/api/auth/register'&&req.method==='POST'){
      const input=await readJson(req,4000),email=String(input.email||'').trim().toLowerCase(),password=String(input.password||''),age=Number(input.age);
      if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254)return send(res,400,{error:'Enter a valid email address.'});
      if(password.length<8||password.length>128)return send(res,400,{error:'Use a password between 8 and 128 characters.'});
      if(!Number.isInteger(age)||age<1||age>120)return send(res,400,{error:'Enter your age as a whole number.'});
      const salt=crypto.randomBytes(16).toString('hex'),created=new Date().toISOString();let result;try{result=db.prepare('INSERT INTO local_users(email,password_salt,password_hash,age,created_at) VALUES(?,?,?,?,?)').run(email,salt,hashPassword(password,salt),age,created)}catch(e){if(String(e.message).includes('UNIQUE'))return send(res,409,{error:'An account with that email already exists on this computer.'});throw e}
      const emailDelivery=await sendAccountWelcomeEmail(email,age);startSession(res,Number(result.lastInsertRowid));return send(res,201,{user:{email,age},emailDelivery});
    }
    if(url.pathname==='/api/auth/login'&&req.method==='POST'){
      const input=await readJson(req,4000),email=String(input.email||'').trim().toLowerCase(),password=String(input.password||''),user=db.prepare('SELECT id,email,age,password_salt,password_hash FROM local_users WHERE email=?').get(email);
      const candidate=hashPassword(password,user?.password_salt||'invalid-user-salt'),ok=Boolean(user)&&crypto.timingSafeEqual(Buffer.from(candidate,'hex'),Buffer.from(user.password_hash,'hex'));
      if(!ok)return send(res,401,{error:'Email or password is incorrect.'});startSession(res,user.id);return send(res,200,{user:{email:user.email,age:user.age}});
    }
    if(url.pathname==='/api/auth/logout'&&req.method==='POST'){
      const raw=String(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('tf_session='))?.slice(11);if(raw){const hash=crypto.createHash('sha256').update(raw).digest('hex');db.prepare('DELETE FROM local_sessions WHERE token_hash=?').run(hash)}res.setHeader('Set-Cookie','tf_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');return send(res,200,{ok:true});
    }
    if (url.pathname === '/api/mt5/connect' && req.method === 'POST') {
      if(!fs.existsSync(bridgePython)||!fs.existsSync(path.join(root,'mt5_bridge.py')))
        return send(res,503,{connected:false,error:'Local MT5 bridge files are missing. Open the project folder and check its Python environment.'});
      if(bridgeManager.starting){try{return send(res,200,await bridgeManager.starting)}catch(e){return send(res,503,{connected:false,error:e.message})}}
      bridgeManager.starting=(async()=>{
        let child=bridgeManager.child,startedHere=false,lastError='';
        try{
          const r=await fetch(`${bridgeUrl}/status`,{signal:AbortSignal.timeout(12000)}),state=await r.json();
          if(r.ok&&state.connected&&state.account?.server)return {connected:true,account:state.account,alreadyConnected:true};
          if(r.ok&&state.connected&&!state.account?.server)lastError='The bridge responded without MT5 account details.';
          else if(state.error)lastError=state.error;
        }catch(e){lastError=e.name==='TimeoutError'?'MT5 is taking too long to answer.':`${e.cause?.code||''} ${e.cause?.message||e.message}`.trim()}
        if(!child||child.killed||child.exitCode!==null){
          const logPath=path.join(root,'data','mt5-bridge.log');fs.mkdirSync(path.dirname(logPath),{recursive:true});const logFd=fs.openSync(logPath,'a');
          child=spawn(bridgePython,['-u','mt5_bridge.py'],{cwd:root,windowsHide:true,stdio:['ignore',logFd,logFd],env:{...process.env,MENTAPHOR_MT5_PORT:String(bridgePort)}});fs.closeSync(logFd);
          bridgeManager.child=child;startedHere=true;child.once('error',err=>{fs.appendFileSync(logPath,`${new Date().toISOString()} spawn error: ${err.stack||err}\n`)});child.once('exit',()=>{if(bridgeManager.child===child)bridgeManager.child=null});
        }
        for(let attempt=0;attempt<5;attempt++){
          if(child.exitCode!==null)throw new Error(`The MT5 bridge exited (${child.exitCode}). ${lastError||'Check the MT5 terminal path and sign-in.'}`);
          await new Promise(resolve=>setTimeout(resolve,500));
          try{
            const r=await fetch(`${bridgeUrl}/status`,{signal:AbortSignal.timeout(14000)}),state=await r.json();
            if(r.ok&&state.connected&&state.account?.server)return {connected:true,account:state.account,alreadyConnected:false};
            if(r.ok&&state.connected&&!state.account?.server)lastError='MT5 responded but the bridge returned no account details.';
            else if(state.error)lastError=state.error;
          }catch(e){lastError=e.name==='TimeoutError'?'MT5 did not answer the bridge within 14 seconds.':`${e.cause?.code||''} ${e.cause?.message||e.message}`.trim()}
        }
        if(startedHere&&child.exitCode===null){child.kill();if(bridgeManager.child===child)bridgeManager.child=null}
        throw new Error(`MT5 is not ready yet. ${lastError||'Confirm that the terminal is open, signed in, and using the configured terminal path.'}`);
      })();
      try{return send(res,200,await bridgeManager.starting)}catch(e){return send(res,503,{connected:false,error:e.message})}finally{bridgeManager.starting=null}
    }
    if (url.pathname === '/api/status' && req.method === 'GET') {
      let bridge = { connected: false, detail: 'Read-only MT5 bridge is not running; no account data is being shown.' };
      try { const r=await fetch(`${bridgeUrl}/status`,{signal:AbortSignal.timeout(700)}); if(r.ok){const v=await r.json();bridge={connected:Boolean(v.connected),detail:v.connected?'Connected to MT5.':(v.error||bridge.detail)}} } catch {}
      return send(res, 200, { app: 'Mentaphior Solutions', mode: 'local trading workspace', mt5: { installed: fs.existsSync('C:/Program Files/MetaTrader 5/terminal64.exe'), ...bridge }, database: { type: 'SQLite', ready: true }, host: os.hostname(), updatedAt: new Date().toISOString() });
    }
    if (url.pathname === '/api/mt5/activity' && req.method === 'GET') {
      try { const value=await bridgeJson('/overview?days=1',undefined,5000); return send(res,200,{connected:true,account:value.account,positions:value.positions||[],deals:value.deals||[],updatedAt:new Date().toISOString()}); }
      catch(e) { return send(res,503,{connected:false,error:`MT5 trade activity is unavailable: ${e.message}`}); }
    }
    if (url.pathname === '/api/mt5/overview' && req.method === 'GET') {
      const days=Math.max(1,Math.min(3650,Number(url.searchParams.get('days')||30)||30));
      try { const r=await fetch(`${bridgeUrl}/overview?days=${days}`,{signal:AbortSignal.timeout(5000)}); const value=await r.json(); return send(res,r.status,value); }
      catch { return send(res,503,{connected:false,error:'Read-only MT5 bridge is not running.'}); }
    }
    if (url.pathname === '/api/mt5/rates' && req.method === 'GET') {
      const qs=new URLSearchParams({symbol:url.searchParams.get('symbol')||'',timeframe:url.searchParams.get('timeframe')||'M15',count:url.searchParams.get('count')||'200'});
      try { const r=await fetch(`${bridgeUrl}/rates?${qs}`,{signal:AbortSignal.timeout(5000)}),data=await r.json();if(data.quote?.time){const clock=brokerQuoteClock(data.quote.time);data.quote.time=clock.time||data.quote.time;data.bars=normalizeBrokerBars(data.bars,clock.correctionMinutes);data.serverClockAdjustmentMinutes=clock.correctionMinutes}return send(res,r.status,data); }
      catch { return send(res,503,{error:'MT5 chart bridge is unavailable.'}); }
    }
    if(url.pathname==='/api/mt5/news-study'&&req.method==='POST'){
      const input=await readJson(req,500000),symbols=Array.isArray(input.symbols)?input.symbols.map(x=>String(x).trim().toUpperCase()).filter(x=>/^[A-Z0-9._-]{2,32}$/.test(x)).slice(0,8):[],events=Array.isArray(input.events)?input.events.slice(-180):[];
      if(!symbols.length||!events.length)return send(res,400,{error:'Provide at least one valid broker symbol and historical calendar events.'});
      try{return send(res,200,await bridgeJson('/news-study',{symbols,events},90000))}catch(e){return send(res,503,{connected:false,error:`MT5 historical news study unavailable: ${e.message}`})}
    }
    if(url.pathname==='/api/mt5/quotes'&&req.method==='GET'){
      const symbols=[...new Set(String(url.searchParams.get('symbols')||'').split(',').map(s=>s.trim().toUpperCase()).filter(Boolean))].slice(0,30);
      if(!symbols.length||symbols.some(s=>!/^[A-Z0-9._-]{2,32}$/.test(s)))return send(res,400,{error:'Enter valid MT5 symbols.'});
      try{const qs=new URLSearchParams({symbols:symbols.join(',')}),data=await bridgeJson(`/quotes?${qs}`,undefined,5000);for(const q of data.quotes||[]){if(q.time){const clock=brokerQuoteClock(q.time);q.time=clock.time||q.time;q.ageSeconds=Math.max(0,Math.round(clock.ageMs/1000));q.fresh=clock.fresh}}return send(res,200,data)}catch(e){return send(res,503,{connected:false,error:`MT5 quote board unavailable: ${e.message}`})}
    }
    if(url.pathname==='/api/mt5/symbols'&&req.method==='GET'){
      try{return send(res,200,await bridgeJson('/symbols',undefined,8000))}catch(e){return send(res,503,{connected:false,symbols:[],error:`MT5 broker symbol list unavailable: ${e.message}`})}
    }
    if(url.pathname==='/api/mt5/depth'&&req.method==='GET'){
      const symbol=String(url.searchParams.get('symbol')||'').trim().toUpperCase();
      if(!/^[A-Z0-9._-]{2,32}$/.test(symbol))return send(res,400,{error:'Enter a valid MT5 symbol.'});
      try{return send(res,200,await bridgeJson(`/depth?symbol=${encodeURIComponent(symbol)}`,undefined,5000))}catch(e){return send(res,503,{available:false,symbol,error:`MT5 depth unavailable: ${e.message}`,levels:[]})}
    }
    if(url.pathname==='/api/mt5/footprint'&&req.method==='GET'){
      const symbol=String(url.searchParams.get('symbol')||'').trim().toUpperCase(),timeframe=String(url.searchParams.get('timeframe')||'M5').toUpperCase(),count=Math.max(4,Math.min(20,Number(url.searchParams.get('count')||12)||12));
      if(!/^[A-Z0-9._-]{2,32}$/.test(symbol)||!['M1','M5','M15'].includes(timeframe))return send(res,400,{error:'Footprint supports valid MT5 symbols on M1, M5 or M15.'});
      try{return send(res,200,await bridgeJson(`/footprint?symbol=${encodeURIComponent(symbol)}&timeframe=${timeframe}&count=${count}`,undefined,10000))}catch(e){return send(res,503,{available:false,symbol,timeframe,error:`Footprint data unavailable: ${e.message}`,bars:[]})}
    }
    if(url.pathname==='/api/mt5/auto-trading'&&req.method==='GET'){
      const recent=db.prepare('SELECT status,details,updated_at FROM auto_trade_attempts ORDER BY id DESC LIMIT 1').get();
      return send(res,200,{enabled:autoTrading.enabled,config:autoTrading.config,lastStatus:autoTrading.lastStatus,lastMessage:autoTrading.lastMessage,lastAttempt:autoTrading.lastAttempt,lastEvaluation:autoTrading.lastEvaluation,recentAttempt:recent?{status:recent.status,details:JSON.parse(recent.details),updatedAt:recent.updated_at}:null});
    }
    if(url.pathname==='/api/mt5/auto-trading'&&req.method==='POST'){
      const input=await readJson(req,4000);
      if(input.enabled!==true){autoTrading.enabled=false;autoTrading.config=null;autoTrading.lastStatus='OFF';autoTrading.lastMessage='Automatic trading is off. No new positions will be opened automatically.';return send(res,200,{enabled:false,lastStatus:autoTrading.lastStatus,lastMessage:autoTrading.lastMessage})}
      const symbol=String(input.symbol||'').trim().toUpperCase(),volume=Number(input.volume),rawThreshold=Number(input.threshold||80),threshold=Number.isInteger(rawThreshold)?Math.max(80,Math.min(95,rawThreshold)):80,accountMode=input.accountMode==='PERSONAL'?'PERSONAL':'PROP',limits=risk();
      if(!/^[A-Z0-9._-]{2,32}$/.test(symbol)||!Number.isFinite(volume)||volume<=0||volume>limits.maxLotSize)return send(res,400,{error:`Select a valid broker symbol and lot size no greater than ${limits.maxLotSize}.`});
      if(limits.tradingLocked)return send(res,423,{error:'Trading is locked. Save risk limits with the lock turned off before arming automatic trading.'});
      try{const overview=await bridgeJson('/overview?days=1',undefined,7000);if(!liveAccountAllowed(overview.account.tradeMode))return send(res,403,{error:'Live-account execution is disabled by the existing safeguard.'});if(overview.positions.length>=limits.maxOpenPositions)return send(res,403,{error:'The configured maximum number of open positions is already reached.'});const symbols=await bridgeJson('/symbols',undefined,7000);if(!(symbols.symbols||[]).some(s=>String(s.symbol).toUpperCase()===symbol))return send(res,400,{error:`${symbol} is not in the connected broker's instrument list.`})}catch(e){return send(res,503,{error:`Cannot arm auto trading until MT5 is connected and verified: ${e.message}`})}
      autoTrading.config={symbol,volume,threshold,accountMode};autoTrading.enabled=true;autoTradingLastBar=null;autoTrading.lastStatus='ARMED · WAITING FOR CLOSED M5';autoTrading.lastMessage=`Armed for ${symbol} at ${volume} lots; requires a confirmed ${threshold}+/100 setup and every MT5 risk check to pass.`;
      return send(res,200,{enabled:true,config:autoTrading.config,lastStatus:autoTrading.lastStatus,lastMessage:autoTrading.lastMessage});
    }
    if(url.pathname==='/api/mt5/analysis'&&req.method==='GET'){
      const symbol=String(url.searchParams.get('symbol')||'').trim().toUpperCase(),rawThreshold=Number(url.searchParams.get('threshold')||70),threshold=Number.isInteger(rawThreshold)?Math.max(50,Math.min(95,rawThreshold)):70;
      if(!/^[A-Z0-9._-]{2,32}$/.test(symbol))return send(res,400,{error:'Enter a valid MT5 symbol.'});
      let market;try{market=await bridgeJson(`/analysis?symbol=${encodeURIComponent(symbol)}`,undefined,12000)}catch(e){return send(res,503,{dataFresh:false,error:`Live MT5 analysis data unavailable: ${e.message}`})}
      const quoteClock=brokerQuoteClock(market.quote?.time),quoteAge=quoteClock.ageMs,now=new Date().toISOString(),active=db.prepare(activeSignalSql).get(symbol);
      for(const tf of Object.keys(market.timeframes||{}))market.timeframes[tf]=normalizeBrokerBars(market.timeframes[tf],quoteClock.correctionMinutes);
      if(quoteClock.time)market.quote.time=quoteClock.time;
      if(!quoteClock.fresh){if(active){const previous=JSON.parse(active.details);previous.status='Invalidated';previous.resolutionReason='Live quote is delayed or stale.';updateSignalRow(active,'Invalidated',previous,now,true)}return send(res,200,{symbol,dataFresh:false,quoteAgeSeconds:Number.isFinite(quoteAge)?Math.round(quoteAge/1000):null,error:'Live quote is stale. No signal is generated from delayed data.',history:signalHistory(symbol)})}
      const activeStorylines=refreshAllStorylines(symbol,market);
      let result;try{result=analyze(market,threshold)}catch(e){return send(res,503,{symbol,dataFresh:false,error:`Analysis could not be completed: ${e.message}`})}
      result.activeStorylines=activeStorylines;
      if(result.dataFresh===false)return send(res,200,{...result,quoteAgeSeconds:Math.max(0,Math.round(quoteAge/1000)),receivedAt:market.receivedAt,history:signalHistory(symbol)});
      result.dataFresh=true;result.digits=market.digits;result.quoteAgeSeconds=Math.max(0,Math.round(quoteAge/1000));result.quoteTime=quoteClock.time;result.serverClockAdjustmentMinutes=quoteClock.correctionMinutes;result.receivedAt=market.receivedAt;
      const prior=active&&JSON.parse(active.details),terminal=closeTrackedSignal(active,Number(market.quote.bid));
      if(terminal){prior.status=terminal;prior.currentPrice=Number(market.quote.bid);prior.resolutionReason=terminal;updateSignalRow(active,terminal,prior,now,true);return send(res,200,{...result,signalId:active.id,signalStatus:terminal,newAlert:false,history:signalHistory(symbol)})}
      if(result.signal==='NO TRADE'||!result.signalKey){
        if(active){prior.status='Invalidated';prior.resolutionReason='Current price action no longer meets the setup threshold.';prior.currentPrice=Number(market.quote.bid);updateSignalRow(active,'Invalidated',prior,now,true)}
        return send(res,200,{...result,signalStatus:'No trade',signalId:active?.id||null,newAlert:false,history:signalHistory(symbol)})
      }
      let row=active,newAlert=false;
      if(row&&row.signal_key===result.signalKey){if(Number(row.score)!==result.score||row.status!==result.status)updateSignalRow(row,result.status,result,now);}
      else{
        if(row){prior.status='Invalidated';prior.resolutionReason='A new setup fingerprint or structure replaced this signal.';updateSignalRow(row,'Invalidated',prior,now,true)}
        const cutoff=new Date(Date.now()-6*3600000).toISOString(),duplicate=db.prepare('SELECT id FROM market_signals WHERE symbol=? AND signal_key=? AND created_at>=? ORDER BY created_at DESC LIMIT 1').get(symbol,result.signalKey,cutoff),id=require('node:crypto').randomUUID();
        newAlert=!duplicate;row={id};db.prepare('INSERT INTO market_signals(id,symbol,direction,score,status,signal_key,details,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run(id,symbol,result.direction,result.score,result.status,result.signalKey,JSON.stringify(result),now,now);
      }
      return send(res,200,{...result,signalId:row.id,signalStatus:result.status,newAlert,history:signalHistory(symbol)});
    }
    if(url.pathname==='/api/mt5/signals'&&req.method==='GET')return send(res,200,signalHistory(String(url.searchParams.get('symbol')||'').trim().toUpperCase(),30));
    if (url.pathname === '/api/mt5/live' && req.method === 'GET') {
      const qs=new URLSearchParams({symbol:url.searchParams.get('symbol')||''});
      try { const r=await fetch(`${bridgeUrl}/live?${qs}`,{signal:AbortSignal.timeout(5000)}),data=await r.json();if(data.quote?.time){const clock=brokerQuoteClock(data.quote.time);data.quote.time=clock.time||data.quote.time;data.serverClockAdjustmentMinutes=clock.correctionMinutes}return send(res,r.status,data); }
      catch { return send(res,503,{error:'MT5 live feed is unavailable.'}); }
    }
    if(url.pathname==='/api/mt5/calendar'&&req.method==='GET'){
      try{return send(res,200,await bridgeJson('/calendar',undefined,4000))}catch(e){return send(res,503,{connected:false,error:e.message,events:[]})}
    }
    if(url.pathname==='/api/mt5/risk/calculate'&&req.method==='POST'){
      try{return send(res,200,await bridgeJson('/risk/calculate',await readJson(req)))}catch(e){return send(res,400,{error:e.message})}
    }
    if(url.pathname==='/api/mt5/ict-audit/calculate'&&req.method==='POST'){
      try{
        const input=await readJson(req,8000),symbol=String(input.symbol||'').trim().toUpperCase();
        if(!/^[A-Z0-9._-]{2,32}$/.test(symbol))return send(res,400,{error:'Enter a valid MT5 instrument.'});
        return send(res,200,await bridgeJson('/audit/calculate',{...input,symbol},8000));
      }catch(e){return send(res,400,{error:e.message})}
    }
    if(url.pathname==='/api/mt5/trade-rules'&&req.method==='GET'){
      try{const overview=await bridgeJson('/overview?days=2'),symbol=url.searchParams.get('symbol')||'';return send(res,200,await tradeRules(symbol,overview))}catch(e){return send(res,503,{ok:false,error:`Could not verify MT5 trade safeguards: ${e.message}`,dailyTradeCount:null,maxDailyTrades:null})}
    }
    if(url.pathname==='/api/mt5/confluence/evaluate'&&req.method==='POST'){
      const input=await readJson(req),symbol=String(input.symbol||'').trim().toUpperCase();
      if(!/^[A-Z0-9._-]{2,32}$/.test(symbol)||!['BUY','SELL'].includes(input.direction))return send(res,400,{error:'Select a valid MT5 instrument and direction.'});
      const overview=await bridgeJson('/overview?days=2');if(!liveAccountAllowed(overview.account.tradeMode))return send(res,403,{error:'Live-account execution is disabled.'});
      let {market,clock}=await readCoreMarket(symbol);const rules=await tradeRules(symbol,overview),limits=risk();
      let riskOk=false,riskMessage='Broker risk preview could not be completed.',brokerRisk=Infinity;
      try{const p=await bridgeJson('/order/preview',{symbol,direction:input.direction,volume:Number(input.volume),stopLoss:Number(input.stopLoss),takeProfit:Number(input.takeProfit)});brokerRisk=Number(p.estimatedRisk);const max=overview.account.balance*limits.maxRiskPercent/100;riskOk=p.volume<=limits.maxLotSize&&p.estimatedRisk<=max&&p.riskReward>=limits.minRiskReward;riskMessage=riskOk?`Broker risk ${overview.account.currency} ${Number(p.estimatedRisk).toFixed(2)}; R/R ${Number(p.riskReward).toFixed(2)}.`:'Broker risk, volume, or reward/risk breaches saved limits.'}catch(e){riskMessage=e.message}
      const today=tradingDayEAT(),realized=(overview.deals||[]).filter(d=>tradingDayEAT(new Date(d.time))===today).reduce((s,d)=>s+Number(d.profit||0)+Number(d.commission||0)+Number(d.swap||0),0),floating=(overview.positions||[]).reduce((s,p)=>s+Number(p.profit||0)+Number(p.swap||0),0),dailyRiskOk=!limits.tradingLocked&&realized+floating-brokerRisk>-limits.maxDailyLoss;
      riskOk=riskOk&&dailyRiskOk;riskMessage=dailyRiskOk?riskMessage:'Trading is locked or the daily loss limit has been reached.';
      const measured=analyze(market),story=measured.storylines.find(s=>s.direction===input.direction);
      input.storylineTimeframe=story?.timeframe||'D1';input.keyLevel=Number(story?.keyLevel??measured.timeframes.D1.support);input.storylineRejection=Boolean(story);input.storylineLowerBreak=Boolean(story);
      const storyline=refreshStoryline(symbol,input,market);
      const result=evaluateConfluence(market,input,{tradeRules:rules,lossStreak:consecutiveLossStreakToday(overview.deals),riskOk,riskMessage});result.storyline=storyline;
      if(!clock.fresh){result.verdict='WAIT';result.items.push({key:'quoteFreshness',label:'Fresh broker quote',status:'WAIT',detail:'MT5 quote is delayed or unavailable.'});}
      const id=require('node:crypto').randomUUID(),created=new Date().toISOString(),expires=new Date(Date.now()+60000).toISOString();
      db.prepare('INSERT INTO pretrade_reviews(id,symbol,direction,verdict,inputs,result,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)').run(id,symbol,input.direction,result.verdict,JSON.stringify(input),JSON.stringify(result),created,expires);
      return send(res,200,{reviewId:id,...result});
    }
    if(url.pathname==='/api/mt5/order/preview' && req.method==='POST'){
      const limits=risk();if(limits.tradingLocked)return send(res,423,{error:'Trading is locked. Save risk settings with the lock turned off before requesting an order preview.'});
      const data=await readJson(req),eatToday=tradingDayEAT(),reservation=`reserve:${require('node:crypto').randomBytes(12).toString('hex')}`;
      orderPreviews.set(reservation,{expires:Date.now()+60000,action:'order',dailyDay:eatToday,reservation:true});
      const reject=(status,body)=>{orderPreviews.delete(reservation);return send(res,status,body)};
      const overview=await bridgeJson('/overview?days=2');
      if(!liveAccountAllowed(overview.account.tradeMode))return reject(403,{error:'Live-account execution is disabled. Set MENTAPHOR_LIVE_ENABLED=1 explicitly before enabling live mode.'});
      const rules=await tradeRules(data.symbol,overview,reservation);if(!rules.ok)return reject(403,{error:rules.error,...rules});
      let reviewed;try{reviewed=await revalidateReview(data.confluenceReviewId,overview,reservation)}catch(e){return reject(403,{error:e.message,confluence:e.review})}
      if(reviewed.saved.symbol!==String(data.symbol).toUpperCase()||reviewed.saved.direction!==data.direction)return reject(403,{error:'Confluence review does not match this instrument and direction.'});
      if(Number(reviewed.inputs.volume)!==Number(data.volume)||Number(reviewed.inputs.stopLoss)!==Number(data.stopLoss)||Number(reviewed.inputs.takeProfit)!==Number(data.takeProfit))return reject(403,{error:'Order size or stop/target changed after the confluence review. Re-evaluate this exact order.'});
      if(overview.positions.length>=limits.maxOpenPositions)return reject(403,{error:'Maximum open positions reached.'});
      let preview;try{preview=await bridgeJson('/order/preview',data)}catch(e){return reject(400,{error:e.message})}
      if(preview.volume>limits.maxLotSize)return reject(400,{error:`Volume exceeds your ${limits.maxLotSize} lot limit.`});
      const maxRisk=overview.account.balance*limits.maxRiskPercent/100;
      if(preview.estimatedRisk>maxRisk)return reject(400,{error:`Estimated risk exceeds your ${limits.maxRiskPercent}% per-trade limit (${overview.account.currency} ${maxRisk.toFixed(2)}).`});
      const realizedToday=(overview.deals||[]).filter(d=>new Date(d.time).toLocaleDateString('en-CA',{timeZone:'Africa/Nairobi'})===eatToday).reduce((s,d)=>s+Number(d.profit||0)+Number(d.commission||0)+Number(d.swap||0),0),floatingPnl=(overview.positions||[]).reduce((s,p)=>s+Number(p.profit||0)+Number(p.swap||0),0),todayNet=realizedToday+floatingPnl;
      if(todayNet<=-limits.maxDailyLoss||todayNet-preview.estimatedRisk<-limits.maxDailyLoss)return reject(403,{error:'This order would breach the configured daily loss limit.'});
      if(preview.riskReward<limits.minRiskReward)return reject(400,{error:`Risk/reward ${Number(preview.riskReward).toFixed(2)} is below your ${limits.minRiskReward} minimum.`});
      const token=require('node:crypto').randomBytes(24).toString('base64url');orderPreviews.delete(reservation);orderPreviews.set(token,{expires:Date.now()+60000,previewId:preview.previewId,action:'order',dailyDay:eatToday,data:preview,confluenceReviewId:data.confluenceReviewId});
      return send(res,200,{...preview,confirmationToken:token,maxRisk,todayNet,...rules});
    }
    if(url.pathname==='/api/mt5/close/preview' && req.method==='POST'){
      const input=await readJson(req),overview=await bridgeJson('/overview?days=2');
      if(!liveAccountAllowed(overview.account.tradeMode))return send(res,403,{error:'Live-account close requests are disabled until MENTAPHOR_LIVE_ENABLED=1 is set.'});
      const preview=await bridgeJson('/close/preview',{ticket:input.ticket,volume:input.volume}),token=require('node:crypto').randomBytes(24).toString('base64url');
      orderPreviews.set(token,{expires:Date.now()+60000,previewId:preview.previewId,action:'close',data:preview});
      return send(res,200,{...preview,confirmationToken:token});
    }
    if(url.pathname==='/api/mt5/position/preview'&&req.method==='POST'){
      const input=await readJson(req),overview=await bridgeJson('/overview?days=1');
      if(!liveAccountAllowed(overview.account.tradeMode))return send(res,403,{error:'Live-account position changes are disabled until MENTAPHOR_LIVE_ENABLED=1 is set.'});
      const preview=await bridgeJson('/position/preview',input),token=require('node:crypto').randomBytes(24).toString('base64url');
      orderPreviews.set(token,{expires:Date.now()+60000,previewId:preview.previewId,action:'position',data:preview});
      return send(res,200,{...preview,confirmationToken:token});
    }
    if((url.pathname==='/api/mt5/order/execute'||url.pathname==='/api/mt5/close/execute'||url.pathname==='/api/mt5/position/execute')&&req.method==='POST'){
      const input=await readJson(req),tokenKey=String(input.confirmationToken||''),saved=orderPreviews.get(tokenKey);
      const expected=url.pathname.includes('/close/')?'close':url.pathname.includes('/position/')?'position':'order';
      if(!saved||saved.expires<Date.now()||saved.inUse||saved.action!==expected){orderPreviews.delete(tokenKey);return send(res,410,{error:'Preview expired or was already used. Review a fresh preview.'})}
      saved.inUse=true;
      let result;
      if(saved.action==='order'){
        const limits=risk();if(limits.tradingLocked)return send(res,423,{error:'Trading was locked after the preview. Request a new order preview.'});
        const overview=await bridgeJson('/overview?days=2');if(!liveAccountAllowed(overview.account.tradeMode))return send(res,403,{error:'Account mode changed or live execution is disabled.'});
        try{await revalidateReview(saved.confluenceReviewId,overview,tokenKey)}catch(e){orderPreviews.delete(tokenKey);return send(res,403,{error:e.message,confluence:e.review})}
        const rules=await tradeRules(saved.data.symbol,overview,tokenKey);if(!rules.ok){orderPreviews.delete(tokenKey);return send(res,403,{error:rules.error,...rules});}
        if(overview.positions.length>=limits.maxOpenPositions)return send(res,403,{error:'Maximum open positions reached since the preview.'});
        const d=saved.data, fresh=await bridgeJson('/order/preview',{symbol:d.symbol,direction:d.direction,volume:d.volume,stopLoss:d.stopLoss,takeProfit:d.takeProfit});
        if(Math.abs(fresh.entryPrice-d.entryPrice)>Number(fresh.point||0)*20)return send(res,409,{error:'Market price moved beyond the preview tolerance. Preview the order again.'});
        if(fresh.volume>limits.maxLotSize||fresh.estimatedRisk>overview.account.balance*limits.maxRiskPercent/100||fresh.riskReward<limits.minRiskReward)return send(res,403,{error:'Updated quote no longer meets your configured risk limits. Preview the order again.'});
        const today=tradingDayEAT(),realized=(overview.deals||[]).filter(t=>tradingDayEAT(new Date(t.time))===today).reduce((s,t)=>s+Number(t.profit||0)+Number(t.commission||0)+Number(t.swap||0),0),floating=(overview.positions||[]).reduce((s,p)=>s+Number(p.profit||0)+Number(p.swap||0),0);
        if(realized+floating-fresh.estimatedRisk<-limits.maxDailyLoss)return send(res,403,{error:'Updated quote would breach the daily loss limit.'});
        result=await auditedBridgeSend(saved.action,saved.data,'/order/send',{previewId:fresh.previewId});
      }else if(saved.action==='position')result=await auditedBridgeSend('position',saved.data,'/position/send',{previewId:saved.previewId});
      else result=await auditedBridgeSend(saved.action,saved.data,'/close/send',{previewId:saved.previewId});
      const outcomeUnknown=!result.confirmed&&result.stage!=='check';
      const error=result.confirmed?undefined:result.stage==='check'?'MT5 rejected the preflight check. No order was sent.':`MT5 did not confirm the request${outcomeUnknown?'; check open positions and account history before trying again':''}.`;
      orderPreviews.delete(tokenKey);
      return send(res,result.confirmed?200:502,{confirmed:Boolean(result.confirmed),outcomeUnknown,error,result});
    }
    if (url.pathname === '/api/mt5/sync' && req.method === 'POST') {
      const syncInput=await readJson(req,16_000),days=Math.max(1,Math.min(3650,Number(url.searchParams.get('days')||syncInput.days||3650)||3650)),setupNotes=String(syncInput.setupNotes||'').slice(0,3000);
      let r, snapshot;
      try { r=await fetch(`${bridgeUrl}/overview?days=${days}`,{signal:AbortSignal.timeout(15000)}); snapshot=await r.json(); }
      catch { return send(res,503,{error:'Read-only MT5 bridge is not running.'}); }
      if(!r.ok || !snapshot.connected) return send(res,503,{error:snapshot.error||'MT5 is disconnected.'});
      const accountKey=String(snapshot.account.login), now=new Date().toISOString();
      const insertDeal=db.prepare('INSERT INTO mt5_deals(account,ticket,position_id,payload,synced_at) VALUES(?,?,?,?,?) ON CONFLICT(account,ticket) DO UPDATE SET position_id=excluded.position_id,payload=excluded.payload,synced_at=excluded.synced_at');
      const positionDeals=db.prepare('SELECT payload FROM mt5_deals WHERE account=? AND position_id=?');
      const findRow=db.prepare("SELECT id FROM journal WHERE source='mt5' AND account=? AND position_id=?");
      const insertRow=db.prepare("INSERT INTO journal(instrument,direction,entry,exit,stop_loss,take_profit,volume,net_pnl,strategy,notes,opened_at,created_at,source,account,position_id,status,closed_at,setup_notes,trade_details) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
      const updateRow=db.prepare("UPDATE journal SET instrument=?,direction=?,entry=?,exit=?,stop_loss=COALESCE(?,stop_loss),take_profit=COALESCE(?,take_profit),volume=?,net_pnl=?,opened_at=?,status=?,closed_at=?,setup_notes=CASE WHEN ?<>'' THEN ? ELSE setup_notes END,trade_details=? WHERE id=?");
      let saved=0,positions=0;
      const active=new Map(snapshot.positions.map(p=>[String(p.ticket),p]));
      const grouped=new Map();
      db.exec('BEGIN IMMEDIATE');
      try {
        for(const d of snapshot.deals||[]){const pid=String(d.positionId||'');insertDeal.run(accountKey,String(d.ticket),pid,JSON.stringify(d),now);if(!pid||pid==='0')continue;let a=grouped.get(pid);if(!a){a=[];grouped.set(pid,a)}a.push(d)}
        for(const [pid] of grouped)grouped.set(pid,positionDeals.all(accountKey,pid).map(row=>JSON.parse(row.payload)));
        for(const [pid,list] of grouped){
          const ins=list.filter(d=>Number(d.entry)===0), outs=list.filter(d=>Number(d.entry)===1||Number(d.entry)===3);
          if(!ins.length)continue;
          const inVol=ins.reduce((s,d)=>s+Number(d.volume||0),0),outVol=outs.reduce((s,d)=>s+Number(d.volume||0),0),pos=active.get(pid);
          const isOpen=Boolean(pos); if(!isOpen && outVol+1e-8<inVol)continue;
          const avg=(rows,key)=>{const volume=rows.reduce((s,d)=>s+Number(d.volume||0),0);return volume?rows.reduce((s,d)=>s+Number(d[key]||0)*Number(d.volume||0),0)/volume:null};
          const first=[...ins].sort((a,b)=>Date.parse(a.time)-Date.parse(b.time))[0],direction=Number(first.type)===0?'BUY':'SELL';
          const entry=avg(ins,'price'),exit=isOpen?null:avg(outs,'price'),net=list.reduce((s,d)=>s+Number(d.profit||0)+Number(d.commission||0)+Number(d.swap||0),0)+(pos?Number(pos.profit||0)+Number(pos.swap||0):0);
          const opened=first.time,volume=isOpen?Number(pos.volume):inVol,stop=isOpen?Number(pos.stopLoss)||null:null,target=isOpen?Number(pos.takeProfit)||null:null,status=isOpen?'open':'closed',closedAt=isOpen?null:(outs.length?[...outs].sort((a,b)=>Date.parse(a.time)-Date.parse(b.time)).at(-1).time:null);
          const dealDetails=[...list].sort((a,b)=>Date.parse(a.time)-Date.parse(b.time)).map(d=>`${Number(d.entry)===0?'Open':Number(d.entry)===1?'Close':Number(d.entry)===3?'Partial close':'Deal'} #${d.ticket} · ${d.symbol||first.symbol} · ${Number(d.volume||0)} lots @ ${Number(d.price||0)} · ${d.time} · P&L ${Number(d.profit||0).toFixed(2)} · commission ${Number(d.commission||0).toFixed(2)} · swap ${Number(d.swap||0).toFixed(2)}${d.comment?` · ${String(d.comment).slice(0,120)}`:''}`).join('\n');
          const existing=findRow.get(accountKey,pid);
          if(existing) updateRow.run(first.symbol,direction,entry,exit,stop,target,volume,net,opened,status,closedAt,setupNotes,setupNotes,dealDetails,existing.id);
          else insertRow.run(first.symbol,direction,entry,exit,stop,target,volume,net,'MT5','',opened,now,'mt5',accountKey,pid,status,closedAt,setupNotes,dealDetails);
          saved++;if(isOpen)positions++;
        }
        db.exec('COMMIT');
      }catch(err){db.exec('ROLLBACK');throw err}
      return send(res,200,{account:accountKey,dealsReceived:(snapshot.deals||[]).length,positionsSynced:positions,positionsProcessed:saved,syncedAt:now});
    }
    if (url.pathname === '/api/risk' && req.method === 'GET') return send(res, 200, risk());
    if (url.pathname === '/api/risk' && req.method === 'PUT') {
      const input = await readJson(req);
      if (!validNumber(input.maxRiskPercent, 0.01) || input.maxRiskPercent > 100 || !validNumber(input.maxDailyLoss) || !validNumber(input.maxLotSize, 0.01) || !validNumber(input.maxOpenPositions, 1) || !Number.isInteger(input.maxOpenPositions) || !validNumber(input.minRiskReward) || typeof input.tradingLocked !== 'boolean') return send(res, 400, { error: 'Enter valid risk limits.' });
      saveSetting.run('risk', JSON.stringify({ ...input, maxOpenPositions: Math.floor(input.maxOpenPositions) }));
      return send(res, 200, risk());
    }
    if (url.pathname === '/api/journal' && req.method === 'GET') {
      const attachmentQuery=db.prepare('SELECT id,event_type,event_key,filename,event_time,details FROM journal_attachments WHERE journal_id=? ORDER BY event_time DESC,id DESC');
      const trades = db.prepare('SELECT * FROM journal ORDER BY created_at DESC LIMIT 100').all().map(t=>({...t,attachments:attachmentQuery.all(t.id).map(a=>({...a,details:JSON.parse(a.details||'{}')}))}));
      return send(res, 200, trades);
    }
    if (url.pathname === '/api/analytics' && req.method === 'GET') {
      const span = ({ '7d': 7, '30d': 30, '90d': 90 })[url.searchParams.get('period')] || null;
      const cutoff = span ? Date.now() - span * 86400000 : 0;
      const allRecords = db.prepare('SELECT * FROM journal ORDER BY COALESCE(closed_at,opened_at) ASC').all();
      const periodTime = t => Date.parse(t.closed_at || t.opened_at) || 0;
      const records = allRecords.filter(t => periodTime(t) >= cutoff);
      const complete = records.filter(t => t.status==='closed' && t.exit !== null && t.net_pnl !== null).sort((a,b)=>periodTime(a)-periodTime(b));
      const wins = complete.filter(t => t.net_pnl > 0), losses = complete.filter(t => t.net_pnl < 0);
      const grossProfit = wins.reduce((s,t) => s + t.net_pnl,0), grossLoss = Math.abs(losses.reduce((s,t) => s + t.net_pnl,0));
      let balance=0, peak=0, maxDrawdown=0; for (const t of complete) { balance += t.net_pnl; peak=Math.max(peak,balance); maxDrawdown=Math.max(maxDrawdown,peak-balance); }
      const byDay = new Map(); for (const t of complete) { const day=(t.closed_at||t.opened_at||'').slice(0,10); byDay.set(day,(byDay.get(day)||0)+t.net_pnl); }
      const resultGroups = keyOf => { const groups=new Map(); for(const t of complete){const key=keyOf(t)||'Unspecified';const g=groups.get(key)||{name:key,trades:0,wins:0,netPnl:0,grossProfit:0,grossLoss:0,rTotal:0,rTrades:0};g.trades++;g.netPnl+=t.net_pnl;if(t.net_pnl>0){g.wins++;g.grossProfit+=t.net_pnl}else if(t.net_pnl<0)g.grossLoss+=Math.abs(t.net_pnl);const risk=t.stop_loss==null?NaN:Math.abs(Number(t.entry)-Number(t.stop_loss)),exit=Number(t.exit);if(Number.isFinite(risk)&&risk>0&&Number.isFinite(exit)){const side=t.direction==='SELL'?-1:1;g.rTotal+=((exit-Number(t.entry))*side)/risk;g.rTrades++}groups.set(key,g)}return [...groups.values()].map(g=>({...g,winRate:g.trades?g.wins/g.trades*100:null,profitFactor:g.grossLoss?g.grossProfit/g.grossLoss:(g.grossProfit?null:0),avgR:g.rTrades?g.rTotal/g.rTrades:null})).sort((a,b)=>b.netPnl-a.netPnl)};
      let lossStreak=0,maxLossStreak=0,winStreak=0,maxWinStreak=0;for(const t of complete){if(t.net_pnl<0){lossStreak++;winStreak=0}else if(t.net_pnl>0){winStreak++;lossStreak=0}else{lossStreak=0;winStreak=0}maxLossStreak=Math.max(maxLossStreak,lossStreak);maxWinStreak=Math.max(maxWinStreak,winStreak)}
      const rValues=complete.map(t=>{const risk=t.stop_loss==null?NaN:Math.abs(Number(t.entry)-Number(t.stop_loss)),exit=Number(t.exit);return risk>0&&Number.isFinite(risk)&&Number.isFinite(exit)?((exit-Number(t.entry))*(t.direction==='SELL'?-1:1))/risk:null}).filter(Number.isFinite);
      const holds=complete.map(t=>(Date.parse(t.closed_at)-Date.parse(t.opened_at))/3600000).filter(Number.isFinite).filter(v=>v>=0);
      return send(res,200,{ period:span?`${span} days`:'All time', totalEntries:records.length, incompleteEntries:records.length-complete.length, trackedTrades:complete.length, wins:wins.length, losses:losses.length, breakeven:complete.length-wins.length-losses.length, winRate:complete.length?wins.length/complete.length*100:null, netPnl:complete.reduce((s,t)=>s+t.net_pnl,0), grossProfit, grossLoss, profitFactor:grossLoss?grossProfit/grossLoss:(grossProfit?null:0), averageWin:wins.length?grossProfit/wins.length:null, averageLoss:losses.length?-grossLoss/losses.length:null, expectancy:complete.length?complete.reduce((s,t)=>s+t.net_pnl,0)/complete.length:null, maxDrawdown, averageR:rValues.length?rValues.reduce((s,v)=>s+v,0)/rValues.length:null,rTrades:rValues.length,maxWinStreak,maxLossStreak,averageHoldHours:holds.length?holds.reduce((s,v)=>s+v,0)/holds.length:null,bestTrade:complete.length?Math.max(...complete.map(t=>t.net_pnl)):null,worstTrade:complete.length?Math.min(...complete.map(t=>t.net_pnl)):null,daily:[...byDay].sort(([a],[b])=>a.localeCompare(b)).map(([date,netPnl])=>({date,netPnl})), byInstrument:resultGroups(t=>t.instrument), strategies:resultGroups(t=>t.strategy||'Uncategorized') });
    }
    if (url.pathname === '/api/journal' && req.method === 'POST') {
      const t = await readJson(req);
      const instrument = String(t.instrument || '').trim().toUpperCase();
      const direction = String(t.direction || '').toUpperCase();
      if (!/^[A-Z0-9._-]{2,20}$/.test(instrument) || !['BUY','SELL'].includes(direction) || !validNumber(t.entry, Number.EPSILON) || !validNumber(t.volume, Number.EPSILON) || (t.exit !== null && t.exit !== undefined && !validNumber(t.exit, Number.EPSILON)) || (t.netPnl !== null && t.netPnl !== undefined && !Number.isFinite(t.netPnl))) return send(res, 400, { error: 'Check the instrument, direction, entry, volume, exit and P&L values.' });
      const riskCfg = risk();
      if (t.volume > riskCfg.maxLotSize) return send(res, 400, { error: `Volume exceeds your ${riskCfg.maxLotSize} lot limit.` });
      const now = new Date().toISOString();
      const result = db.prepare('INSERT INTO journal(instrument,direction,entry,exit,stop_loss,take_profit,volume,net_pnl,strategy,notes,opened_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(instrument, direction, t.entry, t.exit ?? null, t.stopLoss ?? null, t.takeProfit ?? null, t.volume, t.netPnl ?? null, String(t.strategy || '').slice(0,100), String(t.notes || '').slice(0,2000), t.openedAt || now, now);
      return send(res, 201, db.prepare('SELECT * FROM journal WHERE id=?').get(result.lastInsertRowid));
    }
    const shotMatch=url.pathname.match(/^\/api\/journal\/(\d+)\/screenshot$/);
    if(shotMatch&&req.method==='POST'){
      const id=Number(shotMatch[1]),row=db.prepare('SELECT id FROM journal WHERE id=?').get(id);if(!row)return send(res,404,{error:'Journal entry not found.'});
      const input=await readJson(req,12_000_000),match=String(input.image||'').match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);if(!match)return send(res,400,{error:'Attach a PNG chart screenshot.'});
      const bytes=Buffer.from(match[1],'base64');if(bytes.length>8_000_000||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')return send(res,400,{error:'Screenshot is invalid or too large.'});
      const eventType=['open','close','manual'].includes(input.eventType)?input.eventType:'manual',eventKey=String(input.eventKey||`${eventType}-${Date.now()}`).slice(0,160),eventTime=String(input.eventTime||new Date().toISOString()).slice(0,64),detailInput=input.details&&typeof input.details==='object'?{...input.details}:{},setupNotes=String(detailInput.setupNotes||'').slice(0,2500),details=JSON.stringify({...detailInput,setupNotes,tradeDetails:String(detailInput.tradeDetails||'').slice(0,1000)});
      const previous=db.prepare('SELECT filename FROM journal_attachments WHERE journal_id=? AND event_type=? AND event_key=?').get(id,eventType,eventKey);if(previous)return send(res,200,{id,screenshot:`/api/screenshots/${previous.filename}`,duplicate:true});
      const dir=path.join(root,'data','screenshots');fs.mkdirSync(dir,{recursive:true});const filename=`journal-${id}-${Date.now()}.png`;fs.writeFileSync(path.join(dir,filename),bytes);
      db.prepare('INSERT INTO journal_attachments(journal_id,event_type,event_key,filename,event_time,details) VALUES(?,?,?,?,?,?)').run(id,eventType,eventKey,filename,eventTime,details);
      db.prepare("UPDATE journal SET screenshot=?,setup_notes=CASE WHEN ?<>'' THEN ? ELSE setup_notes END WHERE id=?").run(filename,setupNotes,setupNotes,id);return send(res,200,{id,screenshot:`/api/screenshots/${filename}`,eventType,eventTime});
    }
    if(url.pathname.startsWith('/api/screenshots/')&&req.method==='GET'){
      const name=url.pathname.slice('/api/screenshots/'.length);if(!/^journal-\d+-\d+\.png$/.test(name))return send(res,404,{error:'Screenshot not found.'});
      const file=path.join(root,'data','screenshots',name);try{const bytes=fs.readFileSync(file);res.writeHead(200,{'content-type':'image/png','cache-control':'private, max-age=3600'});return res.end(bytes)}catch{return send(res,404,{error:'Screenshot not found.'})}
    }
    if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed.' });
    const requested = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
    const file = path.resolve(root, 'public', `.${requested}`);
    if (!file.startsWith(path.resolve(root, 'public') + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
    fs.readFile(file, (err, body) => { if (err) { res.writeHead(404); return res.end('Not found'); } res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }); res.end(body); });
  } catch (err) { console.error('Local request failed:',err); send(res, err instanceof SyntaxError ? 400 : (err.outcomeUnknown?502:500), { error: err instanceof SyntaxError ? 'Invalid JSON.' : String(err.message||'Local request failed.'),outcomeUnknown:Boolean(err.outcomeUnknown) }); }
});
const autoTradingTimer=setInterval(()=>{autoTradeCycle().catch(e=>{autoTrading.lastStatus='ARMED · SAFETY PAUSE';autoTrading.lastMessage=String(e.message||e)})},3000);
autoTradingTimer.unref();
server.listen(port, '127.0.0.1', () => console.log(`Mentaphior Solutions ready at http://127.0.0.1:${port}`));
