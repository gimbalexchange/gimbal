// The page markup and styling, copied unchanged from the owner's shortflare admin.js.
export const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Launch</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400..800&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0}body{font-family:Inter,system-ui,sans-serif;background:#F7F3EC;color:#15151A;padding:28px 18px 60px}
.w{max-width:760px;margin:0 auto}h1{font-size:30px;letter-spacing:-.03em;font-weight:800;margin-bottom:18px}
.card{background:#FFFDF9;border:1px solid #E6E0D6;border-radius:18px;padding:22px;margin-bottom:16px}
label{display:block;font-size:13px;font-weight:600;color:#6E6A64;margin-bottom:6px}
input{width:100%;font:500 16px Inter,sans-serif;padding:12px 14px;border:1px solid #E6E0D6;border-radius:10px;background:#fff}
button{font:700 15px Inter,sans-serif;padding:12px 18px;border-radius:10px;border:1px solid #E6E0D6;background:#fff;color:#15151A;cursor:pointer}
button.red{background:#E5202B;border-color:#E5202B;color:#fff}button:disabled{opacity:.45;cursor:default}
.btns{display:flex;gap:10px;flex-wrap:wrap;margin-top:14px}.kv{display:grid;grid-template-columns:130px 1fr;gap:8px 14px;font-size:14.5px}
.kv span:nth-child(odd){color:#6E6A64;font-weight:600}.kv span:nth-child(even){word-break:break-all;font-weight:600}
.kv a{color:#E5202B}pre{white-space:pre-wrap;word-break:break-word;font:13px/1.55 ui-monospace,Menlo,monospace;background:#15151A;color:#fff;border-radius:12px;padding:16px;min-height:60px}
.err{color:#E5202B;font-weight:700;margin-top:10px;font-size:14.5px}.row2{display:grid;grid-template-columns:1fr auto;gap:10px;align-items:end}.hide{display:none}
</style></head><body><div class="w"><h1>Launch</h1>
<div class="card"><div class="row2"><div><label>Passcode</label><input id="pass" type="password" autocomplete="off"></div><button id="unlock" class="red">Unlock</button></div><div class="err" id="err"></div></div>
<div id="in" class="hide">
<div class="card"><div class="kv" id="kv"></div></div>
<div class="card"><div class="btns" style="margin-top:0"><button data-a="dryrun">Dry run</button><button data-a="activate" id="on">Put CA on site</button><button data-a="deactivate" id="off">Take CA off site</button><button data-a="reset" id="new">Start a new launch</button></div>
<div class="row2" style="margin-top:16px"><div><label>Type LAUNCH to launch</label><input id="confirm" autocomplete="off"></div><button data-a="launch" class="red" id="go">Launch</button></div></div>
<div class="card"><label>Fees</label><div class="btns" style="margin-top:0"><button data-a="fees" id="fchk">Check fees</button><button data-a="topups-off" id="toff">Pause Bitcoin top ups</button><button data-a="topups-on" id="ton">Resume Bitcoin top ups</button></div>
<div class="row2" style="margin-top:16px"><div><label>Type CLAIM to claim all fees into the dev wallet</label><input id="cconfirm" autocomplete="off"></div><button data-a="claim" class="red" id="cgo">Claim</button></div></div>
<div class="card"><label>Old Galena data in the database</label><div class="btns" style="margin-top:0"><button data-a="galena-check">Check Galena data</button></div>
<div class="row2" style="margin-top:16px"><div><label>Type DELETE GALENA to delete it for good (wallet keys are kept)</label><input id="gconfirm" autocomplete="off"></div><button data-a="galena-delete" class="red">Delete</button></div></div>
<div class="card"><label>What happened</label><pre id="log"></pre></div>
</div></div>
<script>
var pass='';var $=function(i){return document.getElementById(i)};
function show(s){var L=s.launch,rows=[['Coin',s.token.name+' ($'+s.token.symbol+'), dev buy '+s.token.devBuy+'%'],['Description',s.token.description],['Dev wallet',s.wallet],['Balance',s.balance],
['CA',L?L.mint:'made by the first dry run'],['Launch',L?(L.status==='done'?'launched':(L.dryOk?'dry run passed, ready':'not launched')):'not started'],['On the site',s.activeCa?'yes, loop running':'no, loop is not touching the wallet']];
rows.push(['Bitcoin top ups',s.topups==='paused'?'paused, the app is not swapping SOL to BTC':'on, the app swaps SOL to BTC when the Bitcoin wallet runs low']);
if(s.afterLaunch)rows.push(['After launch',s.afterLaunch.setup+' Solana side setup, '+s.afterLaunch.perDay+' per day for Bitcoin stamps']);
if(L&&L.signature)rows.push(['Launch tx','<a target="_blank" rel="noopener" href="https://solscan.io/tx/'+L.signature+'">'+L.signature.slice(0,10)+'…</a>']);
if(L&&L.status==='done')rows.push(['Raydium','<a target="_blank" rel="noopener" href="https://raydium.io/launchpad/token/?mint='+L.mint+'">open the coin page</a>']);
$('kv').innerHTML=rows.map(function(r){return '<span>'+r[0]+'</span><span>'+r[1]+'</span>'}).join('');
var done=L&&L.status==='done',active=s.activeCa&&L&&s.activeCa===L.mint;
$('go').disabled=!(L&&L.dryOk&&!done);$('on').disabled=!(done&&!active);$('off').disabled=!s.activeCa;$('new').disabled=!(L&&!active);
document.querySelector('[data-a=dryrun]').disabled=!!done;$('fchk').disabled=!done;$('cgo').disabled=!done;$('toff').disabled=s.topups==='paused';$('ton').disabled=s.topups!=='paused';}
function call(action,extra){var b=Object.assign({pass:pass,action:action},extra||{});document.querySelectorAll('button').forEach(function(x){x.dataset.was=x.disabled;x.disabled=true});
if(action!=='status')$('log').textContent='working…';
return fetch(location.pathname+'/do',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(function(r){return r.json().then(function(j){return [r.status,j]})}).then(function(x){
document.querySelectorAll('button').forEach(function(y){y.disabled=false});var j=x[1];
if(x[0]===401||x[0]===429){$('err').textContent=j.error;$('in').classList.add('hide');return}
$('err').textContent='';$('in').classList.remove('hide');if(j.status)show(j.status);
if(action!=='status'||j.error)$('log').textContent=(j.lines||[]).join('\\n')+(j.error?'\\n\\nSTOPPED: '+j.error:'');
}).catch(function(e){document.querySelectorAll('button').forEach(function(y){y.disabled=false});$('log').textContent='request failed: '+e})}
$('unlock').onclick=function(){pass=$('pass').value;call('status')};$('pass').onkeydown=function(e){if(e.key==='Enter')$('unlock').click()};
document.querySelectorAll('[data-a]').forEach(function(b){b.onclick=function(){var a=b.dataset.a;call(a,a==='launch'?{confirm:$('confirm').value}:a==='claim'?{confirm:$('cconfirm').value}:a==='galena-delete'?{confirm:$('gconfirm').value}:{}).then(function(){if(a==='launch')$('confirm').value='';if(a==='claim')$('cconfirm').value='';if(a==='galena-delete')$('gconfirm').value=''})}});
</script></body></html>`;
