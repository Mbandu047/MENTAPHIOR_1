(() => {
  const $ = (id) => document.getElementById(id);
  const fileInput = $('options-file');
  const symbolInput = $('options-underlying');
  const marketSelect = $('options-market-type');
  const expirySelect = $('options-expiration');
  const signSelect = $('options-sign');
  const sourceNote = $('options-source-note');
  const summary = $('options-summary');
  const chainView = $('options-chain-view');
  const status = $('options-feed-status');
  if (!fileInput || !summary || !chainView) return;

  let rows = [];
  let fileName = '';
  let snapshotTime = '';
  const fmt = (n, digits = 2) => Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits }) : '—';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));

  function parseCsv(text) {
    const out = []; let row = [], cell = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') quoted = false;
        else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); if (row.some(v => v.trim())) out.push(row);
        row = []; cell = '';
      } else cell += c;
    }
    row.push(cell); if (row.some(v => v.trim())) out.push(row);
    if (out.length < 2) throw new Error('The CSV needs a header row and at least one option row.');
    const clean = s => s.trim().replace(/^\uFEFF/, '').toLowerCase().replace(/[\s-]+/g, '_');
    const headers = out.shift().map(clean);
    const aliases = { expiry:'expiration', expiration_date:'expiration', type:'option_type', right:'option_type', oi:'open_interest', iv:'implied_volatility', multiplier:'contract_multiplier', spot:'underlying_price', timestamp:'snapshot_time' };
    const normalized = headers.map(h => aliases[h] || h);
    const required = ['symbol','expiration','strike','option_type','open_interest','gamma','underlying_price','contract_multiplier'];
    const missing = required.filter(h => !normalized.includes(h));
    if (missing.length) throw new Error(`Missing required columns: ${missing.join(', ')}.`);
    const number = v => { if (v == null || String(v).trim() === '') return null; const n = Number(String(v).replace(/[%,$]/g, '')); return Number.isFinite(n) ? n : null; };
    return out.map(values => {
      const obj = {}; normalized.forEach((h, i) => obj[h] = values[i] ?? '');
      const type = String(obj.option_type).trim().toUpperCase();
      const rawIv = number(obj.implied_volatility);
      return { symbol:String(obj.symbol).trim().toUpperCase(), expiration:String(obj.expiration).trim(), strike:number(obj.strike), type: type.startsWith('C') ? 'C' : type.startsWith('P') ? 'P' : '', oi:number(obj.open_interest), iv:rawIv == null ? null : (Math.abs(rawIv) <= 2 ? rawIv * 100 : rawIv), delta:number(obj.delta), gamma:number(obj.gamma), theta:number(obj.theta), vega:number(obj.vega), rho:number(obj.rho), spot:number(obj.underlying_price), multiplier:number(obj.contract_multiplier), time:String(obj.snapshot_time || '').trim() };
    }).filter(r => r.symbol && r.strike != null && r.type && r.oi != null && r.gamma != null);
  }

  function detectMarket(symbol) {
    if (marketSelect.value !== 'auto') return marketSelect.value;
    return /^[A-Z]{6}$/.test(symbol) ? 'fx' : 'listed';
  }
  function setStatus(label, connected = false) {
    status.textContent = label;
    status.classList.toggle('is-connected', connected);
  }
  function renderEmpty(message, detail = '') {
    summary.innerHTML = `<div class="options-empty"><strong>${esc(message)}</strong><span>${esc(detail)}</span></div>`;
    chainView.innerHTML = '';
  }
  function render() {
    const symbol = symbolInput.value.trim().toUpperCase();
    const matchingSymbols = [...new Set(rows.map(r => r.symbol))];
    if (!rows.length) return;
    if (!matchingSymbols.includes(symbol)) {
      renderEmpty(`No imported rows for ${symbol || 'this underlying'}.`, `Available in this file: ${matchingSymbols.join(', ') || 'none'}.`);
      return;
    }
    const expiries = [...new Set(rows.filter(r => r.symbol === symbol).map(r => r.expiration))].sort();
    const selectedExpiry = expirySelect.value;
    expirySelect.innerHTML = '<option value="all">All expirations</option>' + expiries.map(e => `<option value="${esc(e)}">${esc(e)}</option>`).join('');
    if (expiries.includes(selectedExpiry)) expirySelect.value = selectedExpiry;
    const chosenExpiry = expirySelect.value;
    const selected = rows.filter(r => r.symbol === symbol && (chosenExpiry === 'all' || r.expiration === chosenExpiry));
    if (!selected.length) return renderEmpty('No rows match this expiration.', 'Choose another expiration or import a different snapshot.');
    const side = signSelect.value;
    const callSign = side === 'allneg' ? -1 : 1;
    const putSign = side === 'callpos' ? -1 : side === 'allneg' ? -1 : 1;
    const spotValues = selected.map(r => r.spot).filter(Number.isFinite);
    const spot = spotValues.length ? spotValues[spotValues.length - 1] : null;
    const strikes = new Map();
    let netGex = 0, callGex = 0, putGex = 0, delta = 0, vega = 0, theta = 0, rho = 0, totalOi = 0;
    const multiplierComplete = selected.every(r => r.multiplier != null);
    for (const r of selected) {
      const mult = r.multiplier;
      // Standardized estimate: gamma × OI × multiplier × spot² × 1%, signed by the selected convention.
      const gex = spot == null || mult == null ? null : r.gamma * r.oi * mult * spot * spot * 0.01 * (r.type === 'C' ? callSign : putSign);
      let s = strikes.get(r.strike);
      if (!s) { s = { strike:r.strike, callOi:0, putOi:0, gex:0, ivWeighted:0, ivOi:0 }; strikes.set(r.strike, s); }
      if (r.type === 'C') s.callOi += r.oi; else s.putOi += r.oi;
      if (gex != null) { s.gex += gex; netGex += gex; if (r.type === 'C') callGex += gex; else putGex += gex; }
      if (r.iv != null) { s.ivWeighted += r.iv * r.oi; s.ivOi += r.oi; }
      const greekSign = r.type === 'C' ? callSign : putSign;
      if (mult != null && r.delta != null) delta += r.delta * r.oi * mult * greekSign;
      if (mult != null && r.vega != null) vega += r.vega * r.oi * mult * greekSign;
      if (mult != null && r.theta != null) theta += r.theta * r.oi * mult * greekSign;
      if (mult != null && r.rho != null) rho += r.rho * r.oi * mult * greekSign;
      totalOi += r.oi;
    }
    const items = [...strikes.values()].sort((a,b) => a.strike - b.strike);
    const maxGex = Math.max(1, ...items.map(x => Math.abs(x.gex)));
    const signLabel = signSelect.options[signSelect.selectedIndex].text;
    const gexText = spot == null ? 'Spot missing' : selected.some(r => r.multiplier == null) ? 'Multiplier missing' : `${fmt(netGex, 0)} estimated units`;
    summary.innerHTML = `<div class="options-metrics">
      <div class="options-metric"><span>Net gamma exposure</span><strong>${esc(gexText)}</strong><small>${esc(signLabel)}</small></div>
      <div class="options-metric"><span>Call GEX</span><strong>${spot == null || selected.some(r => r.multiplier == null) ? '—' : fmt(callGex,0)}</strong><small>From imported chain</small></div>
      <div class="options-metric"><span>Put GEX</span><strong>${spot == null || selected.some(r => r.multiplier == null) ? '—' : fmt(putGex,0)}</strong><small>From imported chain</small></div>
      <div class="options-metric"><span>Open interest</span><strong>${fmt(totalOi,0)}</strong><small>${selected.length} contracts rows</small></div>
      <div class="options-metric"><span>Position delta*</span><strong>${multiplierComplete ? fmt(delta,2) : '—'}</strong><small>OI weighted estimate</small></div>
      <div class="options-metric"><span>Vega / Theta / Rho*</span><strong>${multiplierComplete ? `${fmt(vega,2)} / ${fmt(theta,2)} / ${fmt(rho,2)}` : '—'}</strong><small>OI weighted estimate</small></div>
    </div><div class="options-meta"><span>${esc(symbol)} · ${esc(chosenExpiry === 'all' ? `${expiries.length} expirations` : chosenExpiry)}</span><span>Underlying spot: ${spot == null ? 'not supplied' : fmt(spot, detectMarket(symbol) === 'fx' ? 5 : 2)}</span><span>Snapshot: ${esc(snapshotTime || 'time not supplied')}</span></div>`;
    chainView.innerHTML = `<div class="options-table-wrap"><table class="options-table"><thead><tr><th>Strike</th><th>Call OI</th><th>Put OI</th><th>Net GEX</th><th>Exposure</th><th>OI weighted IV</th></tr></thead><tbody>${items.map(x => {
      const pct = Math.min(100, Math.abs(x.gex) / maxGex * 100);
      const ivPct = x.ivOi ? x.ivWeighted / x.ivOi : null;
      return `<tr><td>${fmt(x.strike, detectMarket(symbol) === 'fx' ? 5 : 2)}</td><td>${fmt(x.callOi,0)}</td><td>${fmt(x.putOi,0)}</td><td class="${x.gex >= 0 ? 'positive' : 'negative'}">${spot == null || !multiplierComplete ? '—' : fmt(x.gex,0)}</td><td><span class="options-gex-track"><i class="${x.gex >= 0 ? 'positive' : 'negative'}" style="width:${pct}%"></i></span></td><td>${ivPct == null ? '—' : `${fmt(ivPct,2)}%`}</td></tr>`;
    }).join('')}</tbody></table></div><p class="options-footnote">*These are open-interest-weighted calculations using the imported per-contract Greeks. Confirm provider units and contract multipliers before relying on them.</p>`;
    sourceNote.textContent = `${fileName || 'Imported CSV'} · ${detectMarket(symbol) === 'fx' ? 'FX options' : 'listed options'} · ${rows.length} rows imported. This is a snapshot, not a live options feed.`;
    setStatus('SNAPSHOT IMPORTED · NOT LIVE', true);
  }

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0]; if (!file) return;
    try {
      const parsed = parseCsv(await file.text());
      if (!parsed.length) throw new Error('No valid option rows found. Check the required columns and option type values.');
      rows = parsed; fileName = file.name;
      const times = rows.map(r => r.time).filter(Boolean);
      snapshotTime = times.length ? times[0] : `Imported ${new Date().toLocaleString()}`;
      const symbols = [...new Set(rows.map(r => r.symbol))];
      if (symbols.length === 1) symbolInput.value = symbols[0];
      render();
    } catch (err) { setStatus('IMPORT NEEDS ATTENTION'); renderEmpty('Could not read this options CSV.', err.message || 'Check the file format and try again.'); }
  });
  [symbolInput, marketSelect, expirySelect, signSelect].forEach(el => el.addEventListener('change', render));
  symbolInput.addEventListener('input', render);
  $('options-template')?.addEventListener('click', () => {
    const csv = 'symbol,expiration,strike,option_type,open_interest,implied_volatility,delta,gamma,theta,vega,rho,underlying_price,contract_multiplier,snapshot_time\n';
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], {type:'text/csv'})); a.download = 'options-chain-template.csv'; a.click(); URL.revokeObjectURL(a.href);
  });
})();
