(() => {
  const status = document.querySelector('#journal-automation-status');
  const safe = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const timestamp = value => value ? new Date(value).toLocaleString(undefined, { timeZone: localStorage.getItem('mentaphior-timezone') || 'Africa/Nairobi' }) : 'Time unavailable';
  const setupNotes = () => {
    const symbol = document.querySelector('#chart-symbol')?.value.trim().toUpperCase() || 'Unknown';
    const timeframe = document.querySelector('#chart-timeframe')?.value || 'Unknown';
    const a = window.latestAnalysis;
    const checks = a ? [`Bias ${a.marketBias}`, `${a.score}/100 setup quality`, ...Object.entries(a.confirmationTimeframes || {}).map(([tf, x]) => `${tf} ${x.trend}`), `${(a.levels || []).length} auto-detected close levels`, `${(a.zones || []).length} H4 zones`] : ['Automatic analysis unavailable'];
    const signal = document.querySelector('#signal-summary')?.innerText?.trim().replace(/\s+/g, ' ').slice(0, 500) || 'No signal summary available';
    return [`Chart context: ${symbol} ${timeframe}`, `Automatic confluences: ${checks.join('; ')}`, `Analysis panel: ${signal}`].join('\n');
  };
  window.captureJournalSetupNotes = setupNotes;

  function setStatus(text, state = 'live') {
    if (!status) return;
    status.textContent = text;
    status.dataset.state = state;
  }

  async function renderJournalDetails() {
    const items = await getJson('/api/journal');
    const rows = [...document.querySelectorAll('#journal-list .journal-item')];
    items.forEach((trade, index) => {
      const row = rows[index];
      if (!row) return;
      row.querySelector('.journal-auto-details')?.remove();
      row.querySelectorAll('a').forEach(link => { if (link.querySelector('.journal-shot')) link.remove(); });
      const section = document.createElement('div');
      section.className = 'journal-auto-details';
      const attachments = trade.attachments || [];
      const images = attachments.map(item => `<figure class="journal-event-image"><a href="/api/screenshots/${encodeURIComponent(item.filename)}" target="_blank" rel="noreferrer"><img src="/api/screenshots/${encodeURIComponent(item.filename)}" alt="${safe(item.event_type)} chart snapshot"></a><figcaption>${safe(item.event_type === 'open' ? 'Opened' : item.event_type === 'close' ? (item.details?.eventLabel || 'Closed') : 'Chart')} · ${safe(timestamp(item.event_time))}</figcaption></figure>`).join('');
      const setup = trade.setup_notes ? `<details><summary>Setup notes</summary><pre>${safe(trade.setup_notes)}</pre></details>` : '';
      const deals = trade.trade_details ? `<details><summary>MT5 deal details</summary><pre>${safe(trade.trade_details)}</pre></details>` : '';
      section.innerHTML = `${setup}${deals}${images ? `<div class="journal-event-images">${images}</div>` : ''}`;
      if (section.innerHTML) row.querySelector('div')?.append(section);
    });
  }

  const originalLoadJournal = window.loadJournal;
  if (typeof originalLoadJournal === 'function') {
    window.loadJournal = async (...args) => {
      const result = await originalLoadJournal(...args);
      try { await renderJournalDetails(); } catch {}
      return result;
    };
  }

  let previous = null;
  let polling = false;
  const positionId = position => String(position.ticket);
  const dealId = deal => String(deal.ticket);
  const dealInfo = deal => ({ticket:deal.ticket, order:deal.order, positionId:deal.positionId, symbol:deal.symbol, entry:deal.entry, type:deal.type, volume:deal.volume, price:deal.price, time:deal.time, profit:deal.profit, commission:deal.commission, swap:deal.swap, comment:deal.comment});

  async function captureEvent(event, rows) {
    const row = rows.find(item => item.source === 'mt5' && String(item.position_id) === String(event.positionId));
    if (!row) throw new Error(`Journal row for MT5 position ${event.positionId} was not found.`);
    const chartSymbol = document.querySelector('#chart-symbol');
    chartSymbol.value = event.symbol;
    await loadChart();
    await new Promise(resolve => requestAnimationFrame(() => resolve()));
    const notes = setupNotes();
    const context = {
      eventLabel: event.label,
      symbol: event.symbol,
      timeframe: document.querySelector('#chart-timeframe').value,
      setupNotes: notes,
      mt5Deal: event.deal ? dealInfo(event.deal) : null,
      detectedAt: new Date().toISOString(),
      captureNote: 'Chart image captured when the local workspace detected this MT5 event.'
    };
    await saveChartScreenshot(row.id, {
      eventType: event.type,
      eventKey: event.eventKey,
      eventTime: event.time,
      symbol: event.symbol,
      details: context
    });
  }

  async function pollActivity() {
    if (polling) return;
    polling = true;
    try {
      const snapshot = await getJson('/api/mt5/activity');
      const positions = snapshot.positions || [], deals = snapshot.deals || [];
      const current = {
        positions: new Map(positions.map(position => [positionId(position), position])),
        deals: new Map(deals.map(deal => [dealId(deal), deal]))
      };
      if (!previous) {
        previous = current;
        setStatus(`Auto-capture on · MT5 activity connected · checked ${new Date().toLocaleTimeString()}`);
        return;
      }
      const events = [];
      for (const [id, position] of current.positions) {
        if (previous.positions.has(id)) continue;
        const opening = deals.filter(deal => String(deal.positionId) === id && Number(deal.entry) === 0).sort((a,b) => Date.parse(a.time)-Date.parse(b.time))[0];
        events.push({type:'open', eventKey:`open-${id}`, positionId:id, symbol:position.symbol, time:opening?.time || position.openedAt, deal:opening, label:'Trade opened'});
      }
      for (const deal of deals) {
        const id=String(deal.positionId||'');
        if (!previous.deals.has(dealId(deal)) && Number(deal.entry)===0 && id && !events.some(event=>event.eventKey===`open-${id}`))
          events.push({type:'open',eventKey:`open-${id}`,positionId:id,symbol:deal.symbol,time:deal.time,deal,label:'Trade opened'});
      }
      for (const deal of deals) {
        if (previous.deals.has(dealId(deal)) || ![1,3].includes(Number(deal.entry)) || !deal.positionId) continue;
        const stillOpen = current.positions.has(String(deal.positionId));
        events.push({type:'close', eventKey:stillOpen?`partial-${deal.ticket}`:`close-${deal.positionId}`, positionId:String(deal.positionId), symbol:deal.symbol, time:deal.time, deal, label:stillOpen?'Partial close':'Trade closed'});
      }
      if (!events.length) {
        previous = current;
        setStatus(`Auto-capture on · listening for MT5 opens and closes · checked ${new Date().toLocaleTimeString()}`);
        return;
      }
      setStatus(`MT5 trade event detected · saving journal details and chart…`, 'working');
      await getJson('/api/mt5/sync?days=1', {
        method:'POST', headers:{'content-type':'application/json'},
        body:JSON.stringify({days:1,setupNotes:setupNotes()})
      });
      await Promise.all([loadJournal(), loadAnalytics()]);
      const rows = await getJson('/api/journal');
      let captured = 0;
      const errors = [];
      for (const event of events) {
        try { await captureEvent(event, rows); captured++; }
        catch (error) { errors.push(`${event.symbol}: ${error.message}`); }
      }
      await loadJournal();
      if (errors.length) setStatus(`${captured} chart snapshot(s) saved; ${errors.join(' · ')}`, 'error');
      else {
        previous = current;
        setStatus(`${captured} MT5 event(s) recorded with chart snapshot · ${new Date().toLocaleTimeString()}`);
      }
    } catch (error) {
      setStatus(`Auto-capture waiting for MT5 · ${error.message}`, 'error');
    } finally {
      polling = false;
    }
  }

  pollActivity();
  setInterval(pollActivity, 1500);
})();
