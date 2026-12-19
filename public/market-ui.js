const marketSearch=document.querySelector('#market-nav-search');
if(marketSearch){
  marketSearch.addEventListener('keydown',event=>{
    if(event.key!=='Enter')return;
    const query=marketSearch.value.trim().toLocaleLowerCase();
    if(!query)return;
    const links=[...document.querySelectorAll('.sidebar nav .nav-item')];
    const match=links.find(link=>link.textContent.trim().toLocaleLowerCase().includes(query));
    if(match){match.click();marketSearch.blur();return}
    const sections=[...document.querySelectorAll('.content > section, .content > .dashboard-grid section, .content > .lower-grid section, .content > .live-tools section')];
    const section=sections.find(node=>node.querySelector('h2')?.textContent.toLocaleLowerCase().includes(query));
    if(section){section.scrollIntoView({behavior:'smooth',block:'start'});section.querySelector('h2')?.focus({preventScroll:true})}
  });
}
