/* Meridian Gray preloader: wordmark + blue strip. Plays once per visit; skipped for reduced motion. */
(function(){
  var d=document,r=d.documentElement,K='mgPL',S=1;
  try{if(matchMedia('(max-width:860px)').matches)S=.5}catch(e){} /* phones: same animation, half the time */
  try{if(sessionStorage.getItem(K))return;if(matchMedia('(prefers-reduced-motion: reduce)').matches)return;sessionStorage.setItem(K,'1')}catch(e){return}
  var css='html.mgpl-on,html.mgpl-on body{overflow:hidden!important}'+
  'html.mgpl-cover::after{content:"";position:fixed;inset:0;background:#fff;z-index:2147483646}'+
  '#mgpl{position:fixed;inset:0;z-index:2147483647;background:#fff;display:grid;place-items:center;font-family:"Plus Jakarta Sans",system-ui,-apple-system,sans-serif;transition:transform .8s cubic-bezier(.76,0,.24,1);pointer-events:none}'+
  '#mgpl .w{text-align:center;padding:0 20px}'+
  '#mgpl .w b{display:block;font-size:clamp(40px,8vw,120px);font-weight:800;letter-spacing:-.055em;color:#111;line-height:1.08;padding:.06em .04em .14em;clip-path:inset(-30% 100% -40% 0);animation:mgplW '+.8*S+'s cubic-bezier(.76,0,.24,1) '+.1*S+'s forwards;white-space:nowrap}'+
  '#mgpl .w b span{color:#8A8F9C}#mgpl .w b i{font-style:normal;color:#244BDB}'+
  '#mgpl .w small{display:block;margin-top:14px;font-size:clamp(9px,1vw,13px);letter-spacing:.5em;text-transform:uppercase;color:#5B606B;opacity:0;animation:mgplU '+.5*S+'s ease '+.7*S+'s forwards}'+
  '#mgpl .s{position:absolute;left:0;bottom:0;height:clamp(64px,9vh,96px);width:100%;background:#244BDB;transform-origin:left;transform:scaleX(0);animation:mgplS '+1.3*S+'s cubic-bezier(.65,0,.35,1) '+.15*S+'s forwards;display:flex;justify-content:space-between;align-items:center;padding:0 max(4vw,20px);box-sizing:border-box;color:#fff;font-size:12px;letter-spacing:.14em;text-transform:uppercase;font-weight:600}'+
  '#mgpl .s em{font-style:normal;font-size:clamp(22px,2.4vw,34px);letter-spacing:-.03em;font-weight:700;text-transform:none}'+
  '#mgpl.go{transform:translateY(-100%)}'+
  '@keyframes mgplW{to{clip-path:inset(-30% -5% -40% 0)}}@keyframes mgplU{to{opacity:1}}@keyframes mgplS{to{transform:scaleX(1)}}';
  var st=d.createElement('style');st.id='mgpl-css';st.textContent=css;(d.head||r).appendChild(st);
  r.classList.add('mgpl-on','mgpl-cover');
  var done=false;
  function end(p){if(done)return;done=true;p.classList.add('go');setTimeout(function(){if(p.parentNode)p.parentNode.removeChild(p);r.classList.remove('mgpl-on')},850)}
  function run(){
    var p=d.createElement('div');p.id='mgpl';p.setAttribute('aria-hidden','true');
    p.innerHTML='<div class="w"><b>Meridian <span>Gray</span><i>.</i></b><small>Connected by Technology</small></div><div class="s"><span>Loading</span><em>0%</em></div>';
    d.body.appendChild(p);r.classList.remove('mgpl-cover');
    var n=p.querySelector('.s em'),t0=performance.now();
    (function tick(t){var k=Math.min(1,((t||performance.now())-t0)/(1450*S));n.textContent=Math.round(100*(1-Math.pow(1-k,2)))+'%';if(k<1)requestAnimationFrame(tick)})();
    setTimeout(function(){end(p)},1650*S);
  }
  if(d.readyState==='loading')d.addEventListener('DOMContentLoaded',run);else run();
  setTimeout(function(){r.classList.remove('mgpl-cover','mgpl-on')},6000);
})();
