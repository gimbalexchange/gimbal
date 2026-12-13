// The private launch page (one file, no outside scripts). Everything it shows comes from POST <path>/do.
export const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Launch</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400..700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0}body{font-family:Inter,system-ui,sans-serif;background:#eef0f3;color:#16181c;padding:32px 18px 60px}
.w{max-width:780px;margin:0 auto}h1{font-size:30px;letter-spacing:-.03em;font-weight:600;margin-bottom:18px}
.card{background:#fff;border:1px solid rgba(22,24,28,.1);border-radius:16px;padding:22px;margin-bottom:14px}
label{display:block;font-size:13px;font-weight:500;color:#5b6069;margin-bottom:6px}
input{width:100%;font:500 15px Inter,sans-serif;padding:11px 13px;border:1px solid rgba(22,24,28,.14);border-radius:10px;background:#fff}
button{font:600 14.5px Inter,sans-serif;padding:11px 16px;border-radius:10px;border:1px solid rgba(22,24,28,.14);background:linear-gradient(180deg,#fff,#eef0f3);color:#16181c;cursor:pointer}
button.go{background:#16181c;border-color:#16181c;color:#fff}button:disabled{opacity:.45;cursor:default}
.btns{display:flex;gap:10px;flex-wrap:wrap}.kv{display:grid;grid-template-columns:150px 1fr;gap:8px 14px;font-size:14px}
.kv span:nth-child(odd){color:#5b6069}.kv span:nth-child(even){word-break:break-all;font-weight:500}
pre{white-space:pre-wrap;word-break:break-word;font:12.5px/1.55 ui-monospace,Menlo,monospace;background:#16181c;color:#f1f2f4;border-radius:12px;padding:16px;min-height:60px}
.err{color:#b42318;font-weight:600;margin-top:10px;font-size:14px}.row{display:grid;grid-template-columns:1fr auto;gap:10px;align-items:end;margin-top:14px}.hide{display:none}
</style></head><body><div class="w"><h1>Launch</h1>
<div class="card"><div class="row" style="margin-top:0"><div><label>Passcode</label><input id="pass" type="password" autocomplete="off"></div><button id="unlock" class="go">Unlock</button></div><div class="err" id="err"></div></div>
<div id="in" class="hide">
<div class="card"><div class="kv" id="kv"></div></div>
<div class="card"><label>Token image (PNG, JPEG, WEBP or GIF, up to 100 KB), used by the first dry run</label><input id="img" type="file" accept="image/png,image/jpeg,image/webp,image/gif">
<div class="btns" style="margin-top:14px"><button data-a="dryrun" id="dry">Dry run</button><button data-a="activate" id="on">Put CA on site</button><button data-a="deactivate" id="off">Take CA off site</button><button data-a="reset" id="new">Start a new launch</button></div>
<div class="row"><div><label>Type LAUNCH to launch</label><input id="confirm" autocomplete="off"></div><button data-a="launch" class="go" id="go">Launch</button></div></div>
<div class="card"><label>Fees</label><div class="btns"><button data-a="fees" id="fchk">Check fees</button><button data-a="engine-pause" id="ep">Pause the engine</button><button data-a="engine-resume" id="er">Resume the engine</button></div>
<div class="row"><div><label>Type CLAIM to claim every fee into the fee wallet now</label><input id="cconfirm" autocomplete="off"></div><button data-a="claim" class="go" id="cgo">Claim</button></div>
<div class="row"><div><label>Type EXPORT to show the fee wallet private key</label><input id="xconfirm" autocomplete="off"></div><button data-a="export" class="go" id="xgo">Export key</button></div></div>
<div class="card"><label>What happened</label><pre id="log"></pre></div>
</div></div>
<script>
var pass='',image=null;var $=function(i){return document.getElementById(i)};
var esc=function(s){return String(s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})};
var link=function(a,kind){return '<a target="_blank" rel="noopener" href="'+esc(s0.explorer+'/'+kind+'/'+a+s0.cluster)+'">'+esc(a)+'</a>'};var s0={explorer:'https://solscan.io',cluster:''};
function show(s){s0={explorer:'https://solscan.io',cluster:s.explorerSuffix||''};var L=s.launch,f=s.flow,e=s.engine,rows=[['Token',esc(s.token.name+' ($'+s.token.symbol+'), first buy '+s.token.devBuy+'%')],
['Fee wallet',link(s.feeWallet,'account')+'<br>'+esc(s.feeBalance)],['Engine wallet',link(s.engineWallet,'account')+'<br>'+esc(s.engineBalance)],
['CA',L?link(L.mint,'token'):'made by the first dry run'],['Launch',L?(L.status==='done'?'launched':(L.dryOk?'dry run passed, ready':'not launched')):'not started'],
['On the site',s.activeCa?'yes':'no']];
if(s.launchNeed&&!(L&&L.status==='done'))rows.push(['Launch needs',esc(s.launchNeed)+' in the fee wallet']);
if(L&&L.signature)rows.push(['Launch tx',link(L.signature,'tx')]);
if(f){rows.push(['Moved to engine',esc(f.moved+' of '+f.cap)]);rows.push(['Kept for you','the first '+esc(f.keepUsd)+' USD of SOL in the fee wallet']);rows.push(['Auto claiming',f.stopped?'stopped for good, the cap is reached; claim yourself':'on']);}
if(e)rows.push(['Engine',esc((e.paused?'paused, ':'')+(e.started?'trading on '+(e.venue==='cpmm'?'the CPMM pool':'the curve'):'filling up, trades from 5 SOL'))]);
$('kv').innerHTML=rows.map(function(r){return '<span>'+r[0]+'</span><span>'+r[1]+'</span>'}).join('');
var done=L&&L.status==='done',active=s.activeCa&&L&&s.activeCa===L.mint;
$('go').disabled=!(L&&L.dryOk&&!done);$('on').disabled=!(done&&!active);$('off').disabled=!s.activeCa;$('new').disabled=!(L&&!active);
$('dry').disabled=!!done;$('fchk').disabled=!done;$('cgo').disabled=!done;$('ep').disabled=!e||e.paused;$('er').disabled=!e||!e.paused;}
function call(action,extra){var b=Object.assign({pass:pass,action:action},extra||{});document.querySelectorAll('button').forEach(function(x){x.disabled=true});
if(action!=='status')$('log').textContent='working';
return fetch(location.pathname+'/do',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(function(r){return r.json().then(function(j){return [r.status,j]})}).then(function(x){
document.querySelectorAll('button').forEach(function(y){y.disabled=false});var j=x[1];
if(x[0]===401||x[0]===429){$('err').textContent=j.error;$('in').classList.add('hide');return}
$('err').textContent='';$('in').classList.remove('hide');if(j.status)show(j.status);
if(action!=='status'||j.error)$('log').textContent=(j.lines||[]).join('\\n')+(j.error?'\\n\\nSTOPPED: '+j.error:'');
}).catch(function(e){document.querySelectorAll('button').forEach(function(y){y.disabled=false});$('log').textContent='request failed: '+e})}
$('img').onchange=function(){var f=this.files[0];if(!f)return;var r=new FileReader();r.onload=function(){image=r.result};r.readAsDataURL(f)};
$('unlock').onclick=function(){pass=$('pass').value;call('status')};$('pass').onkeydown=function(e){if(e.key==='Enter')$('unlock').click()};
document.querySelectorAll('[data-a]').forEach(function(b){b.onclick=function(){var a=b.dataset.a;var x=a==='launch'?{confirm:$('confirm').value}:a==='claim'?{confirm:$('cconfirm').value}:a==='export'?{confirm:$('xconfirm').value}:a==='dryrun'&&image?{image:image}:{};
call(a,x).then(function(){$('confirm').value='';$('cconfirm').value='';$('xconfirm').value=''})}});
</script></body></html>`;
