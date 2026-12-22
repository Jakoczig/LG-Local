(function(){
'use strict';
var URI='luna://org.localmode.tv.service/';
var $=function(id){return document.getElementById(id);};
var pending=false, current=null, bridges=[], resetPending=false;
function notice(message){$('notice').textContent=message||'';}
function request(method,payload,callback){
  if(typeof PalmServiceBridge==='undefined'){callback({returnValue:false,errorText:'This application requires webOS and its local service.'});return;}
  var bridge=new PalmServiceBridge(),done=false;
  bridges.push(bridge);
  var timer=setTimeout(function(){finish({returnValue:false,errorText:'Service request timed out. Refresh status.'});},20000);
  function finish(data){if(done)return;done=true;clearTimeout(timer);var i=bridges.indexOf(bridge);if(i>=0)bridges.splice(i,1);callback(data);}
  bridge.onservicecallback=function(raw){try{finish(JSON.parse(raw));}catch(e){finish({returnValue:false,errorText:'Invalid service response.'});}};
  try{bridge.call(URI+method,JSON.stringify(payload||{}));}catch(e){finish({returnValue:false,errorText:String(e)});}
}
function check(id,yes,special){var el=$(id);el.textContent=yes?(special?'Available':'Blocked'):(special?'Unavailable':'Not verified');el.className=yes?'ok':'caution';}
function time(seconds){var m=Math.floor(seconds/60),s=seconds%60;return m+':'+(s<10?'0':'')+s;}
function setButtons(){
  var isPrivacy=current&&current.mode==='privacy';
  var maintaining=current&&current.mode==='maintenance';
  $('privacy').disabled=pending||!current||(isPrivacy&&current.verified)||(current.mode==='online'&&current.supported===false);
  $('privacy').textContent=maintaining?'End maintenance':isPrivacy?'Repair protection':'Enable privacy';
  $('online').disabled=pending||!current||current.mode==='online';
  $('boot').disabled=pending||!current||(!current.bootPrivacy&&!current.verified);
  $('boot').textContent=current&&current.bootPrivacy?'On':'Off';
  Array.prototype.forEach.call(document.querySelectorAll('[data-minutes]'),function(el){el.disabled=pending||!(isPrivacy||maintaining);});
  $('add').disabled=pending||!current;$('reset').disabled=pending||!current;$('refresh').disabled=pending;
  Array.prototype.forEach.call(document.querySelectorAll('.host-row button'),function(el){el.disabled=pending||!current;});
}
function renderHosts(mappings){
  var box=$('hosts'),fingerprint=JSON.stringify(mappings),active=document.activeElement;
  if(box.dataset.fingerprint===fingerprint)return;
  var focusedHost=active&&active.getAttribute('data-host');
  box.dataset.fingerprint=fingerprint;box.textContent='';
  Object.keys(mappings).sort().forEach(function(host){
    var row=document.createElement('div'),detail=document.createElement('div'),title=document.createElement('strong'),ip=document.createElement('span'),remove=document.createElement('button');
    row.className='host-row';detail.className='host-data';title.textContent=host;ip.textContent=mappings[host];detail.appendChild(title);detail.appendChild(ip);
    remove.textContent='Remove';remove.setAttribute('data-host',host);
    remove.onclick=function(){act('hostRemove',{host:host},'Override removed.');};
    row.appendChild(detail);row.appendChild(remove);box.appendChild(row);
    if(focusedHost===host)remove.focus();
  });
  if(!Object.keys(mappings).length){var empty=document.createElement('p');empty.className='muted';empty.textContent='No local overrides.';box.appendChild(empty);}
  if(focusedHost&&!Object.prototype.hasOwnProperty.call(mappings,focusedHost))$('host').focus();
}
function renderLan(lan){
  var nets=lan.networks||[],rejected=lan.rejected||[];
  var parts=nets.map(function(n){return n.cidr+(n.auto?' ('+n.dev+')':' (exception)')+(n.ok?'':' – unreachable');});
  var text=parts.length?'Local network: '+parts.join(', '):'No supported local network detected.';
  if(rejected.length)text+=' Not allowed automatically: '+rejected.map(function(r){return r.cidr+' ('+r.reason+')';}).join(', ')+'.';
  $('lan-detail').textContent=text;
}
var DEGRADED={rollback:'Rollback incomplete',release:'Release incomplete',reactivation:'Privacy not restored',recovery:'Recovery incomplete'};
function render(data){
  current=data;var klass='neutral',title='Internet access available',note='Privacy mode is off.';
  if(data.mode==='privacy'){
    if(data.verified){klass='good';title='Privacy active';note=data.checks.lan?'WAN routing blocked · Local network reachable.':'WAN routing blocked · Local network route unavailable.';}
    else{klass='bad';title='Protection not verified';note='Check the warning below before relying on isolation.';}
  }else if(data.mode==='maintenance'){klass='warn';title='Maintenance · '+time(data.remaining);note='Privacy will automatically resume.';}
  var d=data.degraded;
  if(d){
    klass='bad';
    title=DEGRADED[d.kind]||'Problem detected';
    note=(d.ipv4Released?'IPv4 released':'IPv4 partly blocked')+' · '+(d.ipv6Restored?'IPv6 restored':'IPv6 still off')+' · auto-retry '+d.attempts;
  }
  $('state').className='state '+klass;$('state-title').textContent=title;$('state-note').textContent=note;
  var c=data.checks||{};
  check('ipv4',c.ipv4,false);check('ipv6',c.ipv6,false);check('dns',c.dns,false);check('lan',c.lan,true);
  renderLan(data.lan||{});
  renderHosts(data.hosts||{});
  var warn=[data.networkError,data.hostError].concat(data.hostWarnings||[]);
  if(d)warn.unshift(d.error+' If this persists, run recovery over SSH or restart the TV.');
  if((data.foreignRouting||[]).length)warn.unshift('Other routing rules may bypass protection: '+data.foreignRouting.join('; '));
  if((data.unownedRules||[]).length)warn.unshift('Leftover rules that look like Local Mode\'s were found but are not owned by it; restart the TV to clear them.');
  if(data.supported===false)warn.unshift('Unsupported on this TV: '+(data.unsupportedReasons||[]).join(' '));
  if(data.version&&data.serviceVersion&&data.version!==data.serviceVersion)warn.unshift('Controller '+data.version+' differs from app '+data.serviceVersion+'. Run setup.sh again to finish the upgrade.');
  warn=warn.filter(Boolean);
  if(warn.length)notice(warn.join(' · '));
  setButtons();
}
function act(method,payload,success){
  if(pending)return;
  pending=true;if(method!=='status'){resetPending=false;$('reset').textContent='Remove Local Mode changes';setButtons();}
  request(method,payload,function(data){
    pending=false;
    if(data.returnValue===true){render(data);if(success&&!data.networkError&&!data.hostError)notice(success);}
    else{notice(data.errorText||'Local Mode request failed.');
      if(method==='status'){current=null;$('state').className='state bad';$('state-title').textContent='Controller unavailable';$('state-note').textContent='Protection cannot be verified. Complete SSH setup or refresh.';['ipv4','ipv6','dns','lan'].forEach(function(id){$(id).textContent='Unknown';$(id).className='caution';});}
      if(method!=='status'){current=null;$('state').className='state bad';$('state-title').textContent='Action failed';$('state-note').textContent='Refresh status before relying on protection.';}
    }
    setButtons();
  });
}
$('privacy').onclick=function(){act('privacy',{},'Protection verified. Test local playback before enabling startup mode.');};
$('online').onclick=function(){act('online',{},'Internet restored. Private startup disabled.');};
$('boot').onclick=function(){act('boot',{enabled:!current.bootPrivacy},'Startup preference saved.');};
$('refresh').onclick=function(){notice('');act('status',{});};
$('add').onclick=function(){var host=$('host').value.trim().toLowerCase(),ip=$('address').value.trim();act('hostAdd',{host:host,ip:ip},'Local override saved.');};
$('reset').onclick=function(){if(!resetPending){resetPending=true;$('reset').textContent='Press again to confirm';notice('Removes Local Mode rules, startup hook and managed hostname overrides.');return;}act('reset',{},'Local Mode changes removed.');};
Array.prototype.forEach.call(document.querySelectorAll('[data-minutes]'),function(el){el.onclick=function(){act('maintenance',{minutes:Number(el.getAttribute('data-minutes'))},'Maintenance window started.');};});
document.addEventListener('keydown',function(ev){
  var key=ev.keyCode;
  if([37,38,39,40].indexOf(key)<0)return;
  var active=document.activeElement;
  // Left/right are for caret positioning when editing a text field.
  if(active&&active.tagName==='INPUT'&&(key===37||key===39))return;
  var els=Array.prototype.filter.call(document.querySelectorAll('button:not(:disabled),input'),function(x){return x.offsetWidth>0&&x.offsetHeight>0;});
  if(!active||els.indexOf(active)<0){if(els.length)els[0].focus();ev.preventDefault();return;}
  var a=active.getBoundingClientRect(),ax=(a.left+a.right)/2,ay=(a.top+a.bottom)/2,best=null,score=Infinity;
  els.forEach(function(el){if(el===active)return;var r=el.getBoundingClientRect(),dx=(r.left+r.right)/2-ax,dy=(r.top+r.bottom)/2-ay,p=(key===37?-dx:key===39?dx:key===38?-dy:dy),cross=(key===37||key===39?Math.abs(dy):Math.abs(dx));if(p>1&&p+cross*2.7<score){score=p+cross*2.7;best=el;}});
  if(best){best.focus();ev.preventDefault();}
});
try{if(window.PalmSystem&&typeof PalmSystem.stageReady==='function')PalmSystem.stageReady();}catch(e){}
act('status',{});
setInterval(function(){if(!pending)act('status',{});},5000);
setTimeout(function(){$('refresh').focus();},100);
})();
