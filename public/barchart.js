(() => {
  const contractInput = document.getElementById('barchart-symbol');
  const optionInput = document.getElementById('barchart-option-symbol');
  const host = document.getElementById('barchart-link-groups');
  if (!contractInput || !optionInput || !host) return;

  const groups = [
    ['Quotes', [
      ['Price Overview', s => `/futures/quotes/${s}/overview`],
      ['Performance Report', s => `/futures/quotes/${s}/performance`]
    ]],
    ['Charts', [
      ['Interactive Chart', s => `/futures/quotes/${s}/interactive-chart`],
      ['Snapshot Chart', s => `/futures/quotes/${s}/technical-chart`]
    ]],
    ['Technicals', [
      ['Trading Guide', s => `/futures/quotes/${s}/trading-guide`],
      ['Barchart Opinion', s => `/futures/quotes/${s}/opinion`],
      ['Trading Strategies', s => `/futures/quotes/${s}/trading-strategies`],
      ['Technical Analysis', s => `/futures/quotes/${s}/technical-analysis`],
      ["Trader's Cheat Sheet", s => `/futures/quotes/${s}/cheat-sheet`],
      ['Seasonal Returns', s => `/futures/quotes/${s}/seasonality-chart`],
      ['Price History', s => `/futures/quotes/${s}/price-history/historical`],
      ['Historical Data', s => `/futures/quotes/${s}/historical-download`]
    ]],
    ['Options', [
      ['Options Prices', (s, o) => `/futures/quotes/${s}/options/${o}?`],
      ['Volatility & Greeks', (s, o) => `/futures/quotes/${s}/volatility-greeks/${o}?`]
    ]],
    ['Spreads', [
      ['Futures Spreads', s => `/futures/quotes/${s}/futures-spreads`],
      ['Synthetic Spreads', s => `/futures/quotes/${s}/synthetic-spreads`]
    ]],
    ['Commodity Info', [
      ['News & Headlines', s => `/futures/quotes/${s}/news`],
      ['Comparison', s => `/futures/quotes/${s}/comparison`],
      ['Contract Specifications', s => `/futures/quotes/${s}/profile`],
      ['Futures Prices', s => `/futures/quotes/${s}/futures-prices`],
      ['Historical Prices', s => `/futures/quotes/${s}/historical-prices`]
    ]]
  ];
  const clean = input => input.value.toUpperCase().trim().replace(/[^A-Z0-9]/g, '');
  const render = () => {
    const symbol = clean(contractInput) || 'GCG27';
    const option = clean(optionInput) || 'IG3Z26';
    host.innerHTML = groups.map(([title, links]) => `<section class="barchart-link-group"><h3>${title}</h3><div>${links.map(([label, path]) => `<a href="https://www.barchart.com${path(symbol, option)}" target="_blank" rel="noopener noreferrer">${label}<span aria-hidden="true">↗</span></a>`).join('')}</div></section>`).join('');
  };
  contractInput.addEventListener('input', render);
  optionInput.addEventListener('input', render);
  render();
})();
