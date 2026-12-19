(() => {
  const box = document.querySelector('#analytics-content');
  const period = document.querySelector('#analytics-period');
  if (!box || !period) return;

  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const money = value => value == null || !Number.isFinite(Number(value)) ? '—' : Number(value).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});
  const pct = value => value == null || !Number.isFinite(Number(value)) ? '—' : `${Number(value).toFixed(1)}%`;
  const factor = value => value == null ? '∞' : Number(value).toFixed(2);

  function table(title, rows) {
    if (!rows?.length) return `<section class="perf-breakdown"><h3>${title}</h3><p class="analytics-note">No completed trades in this group.</p></section>`;
    return `<section class="perf-breakdown"><h3>${title}</h3><div class="perf-table-scroll"><table class="perf-table"><thead><tr><th>Name</th><th>Trades</th><th>Win %</th><th>Net P&amp;L</th><th>PF</th><th>Avg R*</th></tr></thead><tbody>${rows.map(row=>`<tr><td>${esc(row.name)}</td><td>${row.trades}</td><td>${pct(row.winRate)}</td><td class="${row.netPnl>=0?'perf-positive':'perf-negative'}">${money(row.netPnl)}</td><td>${factor(row.profitFactor)}</td><td>${row.avgR==null?'—':`${Number(row.avgR).toFixed(2)}R`}</td></tr>`).join('')}</tbody></table></div></section>`;
  }

  async function render() {
    box.innerHTML = '<div class="analytics-empty"><strong>Updating performance…</strong><span>Using completed journal trades.</span></div>';
    try {
      const report = await fetch(`/api/analytics?period=${encodeURIComponent(period.value)}`,{cache:'no-store'}).then(async response=>{const data=await response.json();if(!response.ok)throw Error(data.error||'Could not load performance data.');return data});
      if (!report.trackedTrades) {
        box.innerHTML = `<div class="analytics-empty"><strong>No completed trades in this period</strong><span>${report.incompleteEntries?`${report.incompleteEntries} journal entr${report.incompleteEntries===1?'y is':'ies are'} incomplete and excluded.`:'Add completed journal trades with an exit and recorded P&amp;L to build your performance history.'}</span></div>`;
        return;
      }
      const daily=(report.daily||[]).slice(-21),max=Math.max(1,...daily.map(day=>Math.abs(day.netPnl))),incomplete=report.incompleteEntries||0;
      const smallSample=report.trackedTrades<30?`Early sample · ${report.trackedTrades} completed trades; results are descriptive, not proof of a stable edge.`:'Results describe this journal sample and are not a guarantee of future performance.';
      const kpis=[['CLOSED TRADES',report.trackedTrades],['WIN RATE',pct(report.winRate)],['NET P&amp;L',money(report.netPnl)],['PROFIT FACTOR',factor(report.profitFactor)],['EXPECTANCY / TRADE',money(report.expectancy)],['MAX P&amp;L DRAWDOWN',money(report.maxDrawdown)]];
      box.innerHTML=`<div class="perf-kpis">${kpis.map(([label,value])=>`<article class="perf-kpi"><span>${label}</span><strong>${value}</strong></article>`).join('')}</div>
        <div class="perf-context"><span>${esc(smallSample)}</span><span>${incomplete} incomplete excluded</span><span>${report.rTrades||0} trades have a usable stop for R analysis</span></div>
        <div class="perf-main-grid"><section class="perf-chart-panel"><div class="perf-panel-title"><h3>Realized daily P&amp;L</h3><span>Last ${daily.length} days with closed trades</span></div><div class="perf-daily-chart">${daily.map(day=>`<div class="perf-day" title="${esc(day.date)} · ${money(day.netPnl)}"><i class="${day.netPnl<0?'loss':''}" style="height:${Math.max(3,Math.abs(day.netPnl)/max*86)}%"></i><small>${esc(day.date.slice(5))}</small></div>`).join('')||'<span class="analytics-note">No daily results.</span>'}</div><div class="perf-stats-line"><span>Avg win <b>${money(report.averageWin)}</b></span><span>Avg loss <b>${money(report.averageLoss)}</b></span><span>Avg price R* <b>${report.averageR==null?'—':`${Number(report.averageR).toFixed(2)}R`}</b></span><span>Win / loss streak max <b>${report.maxWinStreak||0} / ${report.maxLossStreak||0}</b></span></div></section>
        <section class="perf-extremes"><h3>Trade range</h3><div><span>Best closed trade</span><b class="perf-positive">${money(report.bestTrade)}</b></div><div><span>Worst closed trade</span><b class="perf-negative">${money(report.worstTrade)}</b></div><div><span>Avg hold time</span><b>${report.averageHoldHours==null?'—':`${Number(report.averageHoldHours).toFixed(1)} h`}</b></div><div><span>Gross profit / loss</span><b>${money(report.grossProfit)} / ${money(report.grossLoss)}</b></div></section></div>
        <div class="perf-breakdowns">${table('By instrument',report.byInstrument)}${table('By strategy',report.strategies)}</div>
        <p class="perf-footnote">* Avg R is calculated from entry, exit, direction, and the recorded stop distance; it is a price-movement multiple before costs, not account-risk R. Net P&amp;L and drawdown use journal-recorded values. Only closed trades with both exit price and P&amp;L are included. Results are historical, not a forecast.</p>`;
    } catch (error) {
      box.innerHTML = `<div class="analytics-empty"><strong>Performance data unavailable</strong><span>${esc(error.message)}</span></div>`;
    }
  }

  // Replace the basic renderer so refresh, period changes, and journal syncs
  // all use the same detailed performance view.
  window.loadAnalytics = render;
  render();
})();
