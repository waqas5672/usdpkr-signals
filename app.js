// app.js - client-side signal engine for PWA
// Parses CSV, computes EMA/RSi, generates signals and backtest
async function parseCSV(text){
  const lines = text.trim().split(/\r?\n/);
  const header = lines[0].split(',').map(h=>h.trim().toLowerCase());
  const rows = [];
  for(let i=1;i<lines.length;i++){
    const cols = lines[i].split(',');
    if(cols.length < 5) continue;
    const obj = {};
    for(let j=0;j<header.length;j++) obj[header[j]] = cols[j];
    rows.push(obj);
  }
  return rows.map(r=>({ts:new Date(r.timestamp),open:parseFloat(r.open),high:parseFloat(r.high),low:parseFloat(r.low),close:parseFloat(r.close),volume:parseFloat(r.volume||0)})).sort((a,b)=>a.ts-b.ts);
}

function emaArray(values, span){
  const k = 2/(span+1);
  const out = [];
  let e = null;
  for(let i=0;i<values.length;i++){
    const x = values[i];
    if(e===null) e = x;
    else e = x*k + e*(1-k);
    out.push(e);
  }
  return out;
}

function rsiArray(closes, length){
  const deltas = [];
  for(let i=1;i<closes.length;i++) deltas.push(closes[i]-closes[i-1]);
  const rsis = new Array(closes.length).fill(null);
  for(let i=length;i<closes.length;i++){
    let gains=0, losses=0;
    for(let j=i-length+1;j<=i;j++){
      const d = closes[j]-closes[j-1];
      if(d>0) gains+=d; else losses+=Math.abs(d);
    }
    const avgG = gains/length, avgL = losses/length;
    if(avgL===0) rsis[i]=100; else {
      const rs = avgG/avgL; rsis[i]=100 - 100/(1+rs);
    }
  }
  return rsis;
}

function withinSession(date, startStr, endStr){
  const [sh,sm]=startStr.split(':').map(Number);
  const [eh,em]=endStr.split(':').map(Number);
  const t = date.getHours()*60+date.getMinutes();
  const s = sh*60+sm; const e=eh*60+em;
  if(s<=e) return t>=s && t<=e;
  return t>=s || t<=e;
}

async function sendTelegram(token, chatId, text){
  try{
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    await fetch(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({chat_id:chatId,text})});
  }catch(e){ console.warn('Telegram failed', e); }
}

document.addEventListener('DOMContentLoaded', ()=>{
  const fileInput = document.getElementById('fileInput');
  const runBtn = document.getElementById('runBtn');
  const signalsTable = document.querySelector('#signalsTable tbody');
  const metricsText = document.getElementById('metricsText');
  const ping = document.getElementById('ping');
  const playSoundCheckbox = document.getElementById('playSound');
  const notifyCheckbox = document.getElementById('notify');

  function notifyUser(title, body){
    if(notifyCheckbox.checked && "Notification" in window && Notification.permission==='granted'){
      new Notification(title, {body, icon:'icon-192.png'});
    }
    if(playSoundCheckbox.checked) ping.play().catch(()=>{});
  }

  runBtn.addEventListener('click', async ()=>{
    const file = fileInput.files[0];
    if(!file){ alert('Please choose candles.csv first'); return; }
    const txt = await file.text();
    const rows = await parseCSV(txt);
    if(rows.length<50){ alert('Not enough data (need >=50 rows)'); return; }

    // read config values
    const emaFast = parseInt(document.getElementById('emaFast').value||'5');
    const emaSlow = parseInt(document.getElementById('emaSlow').value||'15');
    const rsiLen = parseInt(document.getElementById('rsiLen').value||'7');
    const expiryMin = parseInt(document.getElementById('expiry').value||'5');
    const sessStart = document.getElementById('sessStart').value||'09:00';
    const sessEnd = document.getElementById('sessEnd').value||'17:00';
    const tgToken = document.getElementById('tgToken').value.trim();
    const tgChat = document.getElementById('tgChat').value.trim();

    const closes = rows.map(r=>r.close);
    const emaF = emaArray(closes, emaFast);
    const emaS = emaArray(closes, emaSlow);
    const rsis = rsiArray(closes, rsiLen);

    const signals = [];
    const signalsDisplay = [];
    // generate signals
    for(let i=1;i<rows.length;i++){
      if(!withinSession(rows[i].ts, sessStart, sessEnd)) continue;
      const ef = emaF[i], es = emaS[i], r = rsis[i];
      if(ef==null || es==null || r==null) continue;
      const prevEf = emaF[i-1], prevEs = emaS[i-1];
      const crossedUp = prevEf<=prevEs && ef>es;
      const crossedDn = prevEf>=prevEs && ef<es;
      if(crossedUp && r<60){ 
        const conf = Math.min(1, Math.abs(ef-es)/rows[i].close*200).toFixed(3);
        signals.push({ts:rows[i].ts, type:'CALL', price:rows[i].close, conf, index:i});
        signalsDisplay.push([rows[i].ts.toISOString(), 'CALL', rows[i].close, conf]);
      }
      if(crossedDn && r>40){
        const conf = Math.min(1, Math.abs(ef-es)/rows[i].close*200).toFixed(3);
        signals.push({ts:rows[i].ts, type:'PUT', price:rows[i].close, conf, index:i});
        signalsDisplay.push([rows[i].ts.toISOString(), 'PUT', rows[i].close, conf]);
      }
    }

    // populate table and alert user for latest signals
    signalsTable.innerHTML='';
    signalsDisplay.slice(-200).reverse().forEach(s=>{
      const tr = document.createElement('tr');
      tr.innerHTML=`<td>${s[0]}</td><td>${s[1]}</td><td>${s[2]}</td><td>${s[3]}</td><td>${expiryMin}m</td>`;
      signalsTable.appendChild(tr);
    });
    if(signals.length>0){
      const latest = signals[signals.length-1];
      notifyUser(`Signal: ${latest.type}`, `${latest.type} @ ${latest.price} conf=${latest.conf} expires ${expiryMin}m`);
      if(tgToken && tgChat) sendTelegram(tgToken, tgChat, `[SIGNAL] ${latest.type} @ ${latest.price} | conf=${latest.conf} | expires=${expiryMin}m | ${latest.ts.toISOString()}`);
    }

    // backtest simple binary
    let balance = 1000;
    const risk = 0.01, payout=0.8;
    let wins=0, tot=0, maxBal=balance, maxDD=0;
    for(const s of signals){
      const entryIdx = s.index;
      const expIdx = Math.min(rows.length-1, entryIdx + expiryMin);
      const expPrice = rows[expIdx].close;
      const stake = balance * risk;
      const win = (s.type==='CALL' && expPrice> s.price) || (s.type==='PUT' && expPrice < s.price);
      const pl = win ? stake*payout : -stake;
      balance += pl;
      tot+=1; if(win) wins+=1;
      maxBal = Math.max(maxBal, balance);
      const dd = (maxBal-balance)/maxBal; maxDD = Math.max(maxDD, dd);
    }
    const winRate = tot? (wins/tot*100).toFixed(2) : '0.00';
    metricsText.textContent = `Signals: ${tot}\nWins: ${wins}\nWinrate: ${winRate}%\nFinal balance: ${balance.toFixed(2)}\nNet profit: ${(balance-1000).toFixed(2)}\nMax drawdown: ${(maxDD*100).toFixed(2)}%`;

  });

  // Request notification permission on load if user wants
  if("Notification" in window){
    if(Notification.permission!=='granted') Notification.requestPermission().then(()=>{});
  }
});
