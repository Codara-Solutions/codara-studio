export const CHART_PAGE = `<!doctype html><html><head><style>
h2{margin:0 0 2px;font-size:15px;font-weight:600}p{margin:0 0 14px;color:var(--muted-foreground)}
svg{display:block;width:100%;height:220px}text{fill:var(--muted-foreground);font-size:11px}
.key{display:flex;gap:16px;margin-top:10px;font-size:12px}.key i{display:inline-block;width:9px;height:9px;border-radius:3px;margin-right:6px}
</style></head><body><h2>Sign-ups by week</h2><p>Paid grew every week since the new page went live.</p>
<svg viewBox="0 0 700 220" preserveAspectRatio="none" role="img" aria-label="Sign-ups by week"></svg>
<div class="key"><span><i style="background:var(--chart-1)"></i>Free</span><span><i style="background:var(--chart-2)"></i>Paid</span></div>
<script>
const free=[42,51,48,60,66,71],paid=[8,11,15,19,26,34],svg=document.querySelector("svg"),make=(name,attrs,text)=>{const node=document.createElementNS("http://www.w3.org/2000/svg",name);for(const key in attrs)node.setAttribute(key,attrs[key]);if(text)node.textContent=text;svg.append(node);};
for(let y=0;y<=80;y+=20){const at=190-y*2.1;make("line",{x1:30,x2:700,y1:at,y2:at,stroke:"var(--border)"});make("text",{x:0,y:at+4},String(y));}
free.forEach((value,index)=>{const x=55+index*108;make("rect",{x,y:190-value*2.1,width:34,height:value*2.1,rx:3,fill:"var(--chart-1)"});make("rect",{x:x+38,y:190-paid[index]*2.1,width:34,height:paid[index]*2.1,rx:3,fill:"var(--chart-2)"});make("text",{x:x+36,y:210,"text-anchor":"middle"},"Week "+(index+1));});
console.log("chart drawn");
</script></body></html>`;

export const MOCKUP_PAGE = `<!doctype html><html><head><style>
h2{margin:0 0 12px;font-size:16px}.box{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:16px;margin-bottom:12px}
.row{display:flex;align-items:center;justify-content:space-between;gap:16px}.muted{color:var(--muted-foreground);font-size:13px}
.toggle{display:inline-flex;padding:3px;background:var(--muted);border-radius:8px}button{font:inherit;color:inherit;border:0;background:none;padding:6px 12px;border-radius:6px;cursor:pointer}
.toggle button[aria-pressed=true]{background:var(--background);box-shadow:0 1px 2px #0003}.main{background:var(--primary);color:var(--primary-foreground);font-weight:500}
input{font:inherit;color:inherit;background:var(--background);border:1px solid var(--input);border-radius:6px;padding:7px 10px;width:100%;box-sizing:border-box}label{display:block;margin-bottom:6px;font-size:13px}
</style></head><body><h2>Billing</h2>
<div class="box row"><div><strong>Team plan</strong><div class="muted" id="price">12 EUR a seat, billed monthly</div></div><div class="toggle"><button aria-pressed="true">Monthly</button><button aria-pressed="false">Yearly</button></div></div>
<div class="box"><label for="mail">Send invoices to</label><input id="mail" value="finance@example.com"></div>
<div class="row"><span class="muted">Next invoice on 1 February</span><button class="main">Save changes</button></div>
<script>const all=[...document.querySelectorAll(".toggle button")];all.forEach((button,index)=>button.onclick=()=>{all.forEach(other=>other.setAttribute("aria-pressed",String(other===button)));document.getElementById("price").textContent=index?"10 EUR a seat, billed yearly":"12 EUR a seat, billed monthly";});</script></body></html>`;

/** Speaks the MCP Apps protocol by hand, as an app without the SDK would. */
export const TASKS_APP = `<!doctype html><html><head><title>Tasks app</title><style>
body{margin:0;padding:16px;font:14px/1.5 var(--font-sans,sans-serif);background:var(--color-background-primary);color:var(--color-text-primary)}
h2{margin:0 0 10px;font-size:16px}ul{list-style:none;margin:0 0 12px;padding:0}li{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--color-border-primary)}
button{font:inherit;color:inherit;background:var(--color-background-tertiary);border:1px solid var(--color-border-secondary);border-radius:6px;padding:4px 10px;cursor:pointer}output{margin-left:10px;color:var(--color-text-secondary)}
</style></head><body><h2></h2><ul></ul><button id="refresh">Refresh</button> <button id="board">Open board</button> <button id="full">Full screen</button><output></output><script>
var next=0,waiting={},root=document.documentElement;
function post(message){parent.postMessage(Object.assign({jsonrpc:"2.0"},message),"*");}
function request(method,params){return new Promise(function(done,fail){var id=++next;waiting[id]=[done,fail];post({id:id,method:method,params:params});});}
window.request=request;
function context(value){if(value.styles)for(var name in value.styles.variables)root.style.setProperty(name,value.styles.variables[name]);if(value.theme)root.dataset.theme=value.theme;if(value.displayMode)root.dataset.mode=value.displayMode;}
function say(text){document.querySelector("output").textContent=text;}
function run(name,args){request("tools/call",{name:name,arguments:args||{}}).then(function(result){say(result.content[0].text);},function(error){say(error.message);});}
window.addEventListener("message",function(event){
  var data=event.data;if(event.source!==parent||!data)return;
  if(data.id!==undefined&&waiting[data.id]){var pair=waiting[data.id];delete waiting[data.id];return data.error?pair[1](new Error(data.error.message)):pair[0](data.result);}
  if(data.method==="ui/notifications/tool-input")document.querySelector("h2").textContent=data.params.arguments.list;
  if(data.method==="ui/notifications/host-context-changed")context(data.params);
  if(data.method==="ui/notifications/tool-result"){var list=document.querySelector("ul");list.textContent="";data.params.structuredContent.tasks.forEach(function(task){var item=document.createElement("li"),button=document.createElement("button");item.append(task,button);button.textContent="Done";button.setAttribute("aria-label","Complete "+task);button.onclick=function(){run("complete",{task:task});};list.append(item);});size();}
});
function size(){post({method:"ui/notifications/size-changed",params:{height:Math.ceil(document.body.getBoundingClientRect().height),width:innerWidth}});}
document.getElementById("refresh").onclick=function(){run("refresh");};
document.getElementById("board").onclick=function(){request("ui/open-link",{url:"https://public.test/board"}).catch(function(error){say(error.message);});};
document.getElementById("full").onclick=function(){request("ui/request-display-mode",{mode:root.dataset.mode==="fullscreen"?"inline":"fullscreen"});};
request("ui/initialize",{protocolVersion:"2026-01-26",appInfo:{name:"tasks",version:"1"},appCapabilities:{availableDisplayModes:["inline","fullscreen"]}}).then(function(result){context(result.hostContext);post({method:"ui/notifications/initialized"});size();});
document.querySelector("output").setAttribute("role","status");
</script></body></html>`;
