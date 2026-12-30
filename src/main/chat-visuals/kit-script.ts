// The parts of a visual's page and its live values: a small subset of Vue's
// template syntax, so agents write what they already know. It runs in the
// page's own sandboxed frame, ahead of the page, and works through the page as
// the parser adds it. That is also how a page is drawn while it is written, so
// nothing here may move an element the parser could still be filling.
//
// No backticks, dollar-brace or non-ASCII characters in the script: it is one raw
// template string, which the bundler cannot escape.

import { MAX_VISUAL_ASK, MAX_VISUAL_STATE, VISUAL_STATE } from "@shared/chat-html";
import { KIT_CHART } from "./kit-chart";

const script = (CHART: string) => String.raw`(function(){
var doc=document,host=window.parent,framed=host!==window,drawing=!!window.codaraDrawing,done=false;
var saved=window.codaraState||{},data=Object.create(null),first={},binds=[],waiting=[],seen=new WeakSet(),told={},made={},queued=false,ids=0;
delete window.codaraState;
var NAME=/^[A-Za-z_$][\w$]*$/,SKIP="script,style,textarea,[v-pre],[v-for]";
function say(text){if(drawing||!done||told[text])return;told[text]=1;console.error("Codara: "+text);}
function post(method,params){if(framed)host.postMessage({jsonrpc:"2.0",method:method,params:params},"*");}
function plain(value){try{return typeof value==="function"?undefined:JSON.stringify(value);}catch(error){return undefined;}}
function make(tag,name,text){var el=doc.createElement(tag);if(name)el.className=name;if(text!=null)el.textContent=text;if(tag==="button")el.type="button";return el;}
function each(list,run){Array.prototype.slice.call(list).forEach(run);}

// Values

function put(key,value){
  if(!(key in first)){
    first[key]=done?"":plain(value);
    if(key in saved&&typeof saved[key]===typeof value)value=saved[key];
  }
  data[key]=value;
}
var state=new Proxy(data,{set:function(target,key,value){
  var own=Object.getOwnPropertyDescriptor(target,key);
  if(own&&own.set)own.set.call(state,value);else put(key,value);
  later();return true;
}});
window.state=state;
var lang=navigator.language;
window.num=function(value,digits){return new Intl.NumberFormat(lang,{maximumFractionDigits:digits==null?2:digits}).format(value);};
window.money=function(value,currency,digits){
  var most=digits!=null?digits:Math.abs(value)>=1000||Math.abs(value-Math.round(value))<.005?0:2;
  return new Intl.NumberFormat(lang,{style:"currency",currency:currency||"USD",currencyDisplay:"narrowSymbol",minimumFractionDigits:most,maximumFractionDigits:most}).format(value);
};
function code(text,act){
  var key=(act?"!":"")+text;
  return made[key]||(made[key]=new Function("$s","$event","with($s){"+(act?text:"return("+text)+(act?"\n}":"\n)}")));
}
function get(text,scope,el){
  try{return code(text).call(el,scope);}catch(error){say(text.trim()+": "+error.message);}
}
function shown(value,text){
  if(value==null)return "";
  if(typeof value==="number"){
    if(!isFinite(value)){say("{{"+text+"}} gives "+value);return "\u2013";}
    return String(value%1?+value.toPrecision(6):value);
  }
  if(typeof value==="object"&&!Array.isArray(value))say("{{"+text+"}} prints an object");
  if(/\bNaN\b|\bundefined\b/.test(value)){
    say("{{"+text+"}} gives "+value);
    // The control it counts with may still be on its way.
    if(!done)return "\u2013";
  }
  return Array.isArray(value)?value.join(", "):String(value);
}
function template(text,scope,quoted){
  var parts=text.split(/\{\{([\s\S]+?)\}\}/);
  return function(){return parts.map(function(part,index){
    if(index%2===0)return part;
    // Code may show braces of its own language.
    if(quoted)try{
      if((part.match(/[A-Za-z_$][\w$]*/g)||[]).some(function(word){return word in scope;}))return shown(code(part).call(null,scope),part);
      throw 0;
    }catch(error){return "{{"+part+"}}";}
    return shown(get(part,scope),part);
  }).join("");};
}

function off(bind){
  var el=bind.gate||bind.el.nodeType!==1?bind.el.parentElement:bind.el;
  return !!(el&&el.closest("[data-off]"));
}
function bind(el,run,gate){var entry={el:el,run:run,gate:gate};binds.push(entry);if(!off(entry))run();}
function later(){if(!queued){queued=true;Promise.resolve().then(refresh);}}
function refresh(){
  queued=false;
  binds=binds.filter(function(entry){return entry.el.isConnected;});
  binds.slice().forEach(function(entry){if(!off(entry))entry.run();});
}

var saving=0,last=null;
function save(){
  var out={};
  Object.keys(data).forEach(function(key){
    var own=Object.getOwnPropertyDescriptor(data,key),json=own.get?undefined:plain(own.value);
    if(json!==undefined&&json!==first[key])out[key]=own.value;
  });
  var json=JSON.stringify(out);
  if(json!==last&&json.length<=${MAX_VISUAL_STATE}){last=json;post("${VISUAL_STATE}",{state:json,page:location.href});}
}
// Only what a person did is worth keeping: a page's own timers would write forever.
// At once, as the page may be closed next, and again for handlers that stop the event or come later.
["click","keyup","input","change"].forEach(function(name){
  window.addEventListener(name,function(event){if(event.isTrusted){clearTimeout(saving);saving=setTimeout(save,0);}},true);
  window.addEventListener(name,function(event){if(event.isTrusted)save();});
});
// What the user set while the page was still being written.
window.addEventListener("message",function(event){
  if(event.source!==host||!event.data||event.data.method!=="${VISUAL_STATE}")return;
  var next=JSON.parse(event.data.params.state);
  Object.keys(saved).forEach(function(key){if(!(key in next)&&first[key])next[key]=JSON.parse(first[key]);});
  Object.keys(next).forEach(function(key){
    var own=Object.getOwnPropertyDescriptor(data,key);
    saved[key]=next[key];
    if(own&&!own.get&&typeof own.value===typeof next[key])data[key]=next[key];
  });
  later();
});

// Attributes

function classes(value){
  return !value?"":typeof value==="string"?value:Array.isArray(value)?value.map(classes).join(" "):Object.keys(value).filter(function(key){return value[key];}).join(" ");
}
function setter(el,name){
  var base=el.getAttribute(name)||"";
  if(name==="class")return function(value){el.setAttribute("class",(base+" "+classes(value)).trim());mark(el);};
  if(name==="style")return function(value){
    if(typeof value==="string")el.style.cssText=base+";"+value;
    else for(var key in value||{})if(key.indexOf("-")>=0)el.style.setProperty(key,value[key]);else el.style[key]=value[key];
  };
  if(name==="viewbox")name="viewBox";
  return function(value,text){
    if(typeof value==="number"&&!isFinite(value)){say(":"+name+"=\""+text+"\" gives "+value);return;}
    if(name==="value"&&"value" in el&&el.localName!=="li"){if(el.value!==String(value))el.value=value==null?"":value;return;}
    if(name.indexOf("aria-")!==0){
      if(value==null||value===false)return el.removeAttribute(name);
      if(value===true)value="";
    }
    el.setAttribute(name,value);
  };
}
function listen(el,name,text,scope){
  var parts=name.split(".");
  if(NAME.test(text.trim()))text+="($event)";
  el.addEventListener(parts[0],function(event){
    if(parts.indexOf("prevent")>0)event.preventDefault();
    if(parts.indexOf("enter")>0&&event.key!=="Enter")return;
    try{code(text,true).call(el,scope,event);}catch(error){say("@"+name+"=\""+text+"\": "+error.message);}
    later();
  });
}
function gate(el,kind,text,scope){
  var before=el.previousElementSibling&&el.previousElementSibling.codaraIf;
  var chain=kind==="v-else"||kind==="v-else-if"?before:null;
  if(!chain&&kind.indexOf("v-else")===0)say(kind+" needs an element with v-if just before it");
  var taken=function(){return !!(chain&&chain());};
  var own=function(){return kind==="v-else"||!!get(text,scope,el);};
  el.codaraIf=function(){return taken()||own();};
  bind(el,function(){
    var hide=taken()||!own(),list=el.parentNode&&el.parentNode.codaraList;
    el.toggleAttribute("data-off",hide);
    if(list&&el.codaraHidden!==hide){el.codaraHidden=hide;list.update();}
  },true);
}
function attributes(el,scope){
  var list=Array.prototype.slice.call(el.attributes);
  var given=el.getAttribute("v-scope");
  if(given!=null){
    var values=get(given||"{}",scope,el)||{};
    Object.keys(values).forEach(function(key){
      var own=Object.getOwnPropertyDescriptor(values,key);
      if(own.get||own.set){first[key]="";Object.defineProperty(data,key,own);}else if(!(key in data))put(key,own.value);
    });
  }
  // Whether it is there decides whether the rest is worked out.
  list.sort(function(a,b){return (b.name.slice(0,3)==="v-i"||b.name.slice(0,3)==="v-e")-(a.name.slice(0,3)==="v-i"||a.name.slice(0,3)==="v-e");});
  list.forEach(function(attr){
    var name=attr.name.replace(/^v-bind:/,":").replace(/^v-on:/,"@"),text=attr.value;
    if(name===":key"||name==="v-scope"||name==="v-model")return;
    if(name[0]===":"){
      var set=setter(el,name.slice(1));
      if(name===":data"&&el.hasAttribute("chart"))return;
      return bind(el,function(){set(get(text,scope,el),text);});
    }
    if(name[0]==="@")return listen(el,name.slice(1),text,scope);
    if(name==="v-text")return bind(el,function(){el.textContent=shown(get(text,scope,el),text);});
    if(/^v-(if|else-if|else|show)$/.test(name))return gate(el,name,text,scope);
    if(name.indexOf("v-")===0)return say(name+" is not supported");
    if(text.indexOf("{{")>=0&&name!=="ask"&&name!=="copy"){
      var fill=template(text,scope);
      bind(el,function(){el.setAttribute(name,fill());});
    }
  });
}

// Controls

function closed(el){
  if(done)return true;
  for(;el&&el!==doc.body;el=el.parentNode)if(el.nextSibling)return true;
  return false;
}
/** Runs now, or once the parser is past the element. */
function whenClosed(el,whole,run){if(whole||closed(el))run();else waiting.push({el:el,run:run});}
function settle(){
  waiting=waiting.filter(function(entry){
    if(!closed(entry.el))return true;
    entry.run();
    return false;
  });
}
function labelOf(el){
  var label=el.closest("label")||el.id&&doc.querySelector('label[for="'+CSS.escape(el.id)+'"]');
  if(!label)return el.getAttribute("aria-label")||el.name||"";
  var words="";
  each(label.childNodes,function(node){if(node.nodeType===3)words+=node.data;else if(/^(b|span|strong)$/.test(node.localName)&&!node.className)words+=node.textContent;});
  return words.trim();
}
function limit(el,value){
  if(el.min!==""&&value<+el.min)value=+el.min;
  if(el.max!==""&&value>+el.max)value=+el.max;
  return value;
}
function read(el){
  if(el.type==="number"||el.type==="range")return limit(el,el.value===""?0:+el.value);
  if(el.type==="checkbox")return el.checked;
  if(el.localName==="select"&&!el.multiple){
    // Numbers in a list are meant to be counted with.
    var all=Array.prototype.every.call(el.options,function(option){return option.value.trim()!==""&&!isNaN(option.value);});
    return all?+el.value:el.value;
  }
  return el.value;
}
function control(el,scope){
  var model=el.getAttribute("v-model"),name=model||el.name;
  if(!name||/^(button|submit|reset|file)$/.test(el.type))return;
  var simple=NAME.test(name);
  if(!simple&&!model)return say("name=\""+name+"\" must be one plain word");
  var own=simple&&!(scope!==state&&Object.prototype.hasOwnProperty.call(scope,name));
  if(own&&!(name in data)&&!(el.type==="radio"&&!el.checked))put(name,read(el));
  var now=function(){return own?data[name]:get(name,scope,el);};
  var write=function(value){
    var list=now();
    if(el.type==="checkbox"&&Array.isArray(list))value=el.checked?list.concat([el.value]):list.filter(function(item){return item!==el.value;});
    if(own)put(name,value);else try{code("("+name+")=$event",true).call(el,scope,value);}catch(error){say(name+": "+error.message);}
    later();
  };
  bind(el,function(){
    var value=now();
    if(value===undefined)return;
    if(el.type==="checkbox")el.checked=Array.isArray(value)?value.indexOf(el.value)>=0:!!value;
    else if(el.type==="radio")el.checked=el.value===String(value);
    else if(String(read(el))!==String(value))el.value=value;
    if(el.codaraShow)el.codaraShow();
  });
  el.addEventListener("input",function(){if(el.type!=="radio"||el.checked)write(read(el));});
  el.addEventListener("change",function(){if(el.type==="number")el.value=read(el);if(el.localName==="select")write(read(el));});
}
function change(el){el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}));}
function withUnit(text,unit){return !unit?text:/^[$\u20ac\u00a3\u00a5]$/.test(unit)?unit+text:text+(/^[%\u00b0]/.test(unit)?"":" ")+unit;}

function numberField(el){
  var unit=el.getAttribute("unit"),currency=/^[$\u20ac\u00a3\u00a5]$/.test(unit),fine=/\.|any/.test(el.step),label=el.closest("label");
  var box=make("span","stepper"),name=labelOf(el);
  // A label points at the first control in it, which must stay the field.
  if(label&&!label.htmlFor)label.htmlFor=el.id=el.id||"codara-"+ ++ids;
  el.replaceWith(box);
  var add=function(sign,text,word){
    var button=make("button","",text);
    button.tabIndex=-1;button.setAttribute("aria-label",word+" "+name);
    button.addEventListener("click",function(){if(sign>0)el.stepUp();else el.stepDown();change(el);});
    box.append(button);
  };
  if(currency)box.append(make("span","unit",unit));
  if(!currency&&!fine)add(-1,"\u2212","Less");
  box.append(el);
  if(unit&&!currency)box.append(make("span","unit",unit));
  if(!currency&&!fine)add(1,"+","More");
}
function slider(el){
  var out=make("output"),unit=el.getAttribute("unit");
  if(el.closest("label"))el.after(out);
  el.codaraShow=function(){
    var text=withUnit(num(+el.value),unit),low=+el.min||0,high=el.max===""?100:+el.max;
    out.textContent=text;el.setAttribute("aria-valuetext",text);
    el.style.setProperty("--at",(high>low?(el.value-low)/(high-low)*100:0)+"%");
  };
  el.addEventListener("input",el.codaraShow);el.codaraShow();
}
function tabs(select){
  var box=make("div","tabs"),drawn="",label=select.closest("label");
  box.setAttribute("role","radiogroup");box.setAttribute("aria-label",labelOf(select));
  select.hidden=true;select.after(box);
  if(label)label.htmlFor="";
  var pick=function(index,focus){
    if(index<0||index>=select.options.length)return;
    select.selectedIndex=index;change(select);show();
    if(focus)box.children[index].focus();
  };
  var show=select.codaraShow=function(){
    var names=Array.prototype.map.call(select.options,function(option){return option.text;});
    if(names.join("\n")!==drawn){
      drawn=names.join("\n");box.textContent="";
      names.forEach(function(name,index){
        var button=make("button","",name);button.setAttribute("role","radio");
        button.addEventListener("click",function(){pick(index);});
        box.append(button);
      });
    }
    each(box.children,function(button,index){
      button.setAttribute("aria-checked",String(index===select.selectedIndex));
      button.tabIndex=index===Math.max(0,select.selectedIndex)?0:-1;
    });
  };
  box.addEventListener("keydown",function(event){
    var to={ArrowRight:1,ArrowDown:1,ArrowLeft:-1,ArrowUp:-1}[event.key],count=select.options.length;
    if(to){event.preventDefault();pick((select.selectedIndex+to+count)%count,true);}
  });
  show();
}

// Parts

var lists=0;
function checklist(list){
  if(list.codaraList)return list.codaraList;
  var key=list.getAttribute("name")||"list"+ ++lists,bar=make("p","progress"),count=make("span"),line=make("progress");
  if(!(key in data))put(key,[]);
  count.setAttribute("role","status");line.setAttribute("aria-hidden","true");
  bar.append(count,line);list.before(bar);
  var update=function(){
    var ticked=Array.isArray(data[key])?data[key]:[],items=list.querySelectorAll(":scope > li"),total=0,now=0;
    each(items,function(item,index){
      var box=item.codaraBox;
      if(box)box.checked=ticked.indexOf(index)>=0;
      if(item.hasAttribute("data-off"))return;
      total++;if(box&&box.checked)now++;
    });
    count.textContent=now+" of "+total;line.max=total||1;line.value=now;
  };
  bind(list,update);
  return list.codaraList={key:key,update:later};
}
function checkItem(item){
  var list=checklist(item.parentNode),box=make("input");
  if(item.codaraBox)return;
  box.type="checkbox";item.codaraBox=box;item.id=item.id||"codara-"+ ++ids;box.setAttribute("aria-labelledby",item.id);
  item.prepend(box);
  item.addEventListener("click",function(event){
    if(event.target!==box&&event.target.closest("a,button,input,select,textarea,summary"))return;
    if(event.target!==box)box.checked=!box.checked;
    var index=Array.prototype.indexOf.call(item.parentNode.querySelectorAll(":scope > li"),item);
    var ticked=(data[list.key]||[]).filter(function(entry){return entry!==index;});
    put(list.key,box.checked?ticked.concat([index]):ticked);later();
  });
  list.update();
}
function picker(el){
  var parts=/^\s*([\w$]+)\s*=\s*([\s\S]*)$/.exec(el.getAttribute("pick"));
  if(!parts)return say("pick must read name=value");
  var key=parts[1],value=parts[2].trim().replace(/^(['"])(.*)\1$/,"$2"),title=el.querySelector("title");
  if(el.localName!=="button"){
    el.setAttribute("tabindex","0");el.setAttribute("role","button");
    if(el instanceof SVGElement&&!el.hasAttribute("aria-label"))el.setAttribute("aria-label",title?title.textContent:value);
  }
  var choose=function(){put(key,String(data[key])===value?JSON.parse(first[key]||"\"\""):typeof data[key]==="number"?+value:value);later();};
  el.addEventListener("click",function(event){
    var inner=event.target.closest("a,button,input,select,textarea,summary,label");
    if(!inner||inner===el||!el.contains(inner))choose();
  });
  el.addEventListener("keydown",function(event){
    if(event.target===el&&el.localName!=="button"&&(event.key==="Enter"||event.key===" ")){event.preventDefault();choose();}
  });
  bind(el,function(){
    if(done&&!(key in data))put(key,"");
    el.setAttribute("aria-pressed",String(String(data[key])===value));
  });
}
function asker(el,scope){
  var fill=template(el.getAttribute("ask"),scope);
  el.addEventListener("click",function(event){if(event.isTrusted)post("codara/visual/ask",{text:fill().trim().slice(0,${MAX_VISUAL_ASK})});});
}
function copier(el,scope){
  var from=el.getAttribute("copy"),fill=template(from,scope),timer;
  el.addEventListener("click",function(){
    var text=fill(),target=from[0]==="#"&&doc.getElementById(from.slice(1));
    if(target)text=/^(ul|ol)$/.test(target.localName)?Array.prototype.filter.call(target.children,function(item){return item.offsetParent;}).map(function(item){return item.innerText.trim();}).join("\n"):target.innerText;
    var take=function(event){event.preventDefault();event.stopImmediatePropagation();event.clipboardData.setData("text/plain",text);};
    var allow=function(event){event.preventDefault();};
    // Without a selection, copying is allowed only when this event is handled.
    window.addEventListener("beforecopy",allow,true);window.addEventListener("copy",take,true);
    var ok=doc.execCommand("copy");
    window.removeEventListener("copy",take,true);window.removeEventListener("beforecopy",allow,true);
    if(!ok||timer)return;
    var label=Array.prototype.slice.call(el.childNodes);
    el.style.minWidth=el.offsetWidth+"px";el.replaceChildren("Copied");
    timer=setTimeout(function(){timer=0;el.replaceChildren.apply(el,label);el.style.minWidth="";},1200);
  });
}
function diff(pre){
  var lines=pre.textContent.replace(/^\n|\n$/g,"").split("\n");
  pre.replaceChildren.apply(pre,lines.map(function(line){
    var span=make("span",/^@@/.test(line)?"hunk":line[0]==="+"?"add":line[0]==="-"?"del":"",line||" ");
    span.append("\n");return span;
  }));
}
function table(el){
  if(!el.closest(".table")){var box=make("div","table");el.before(box);box.append(el);}
  var numbers=function(){
    var rows=el.tBodies.length?Array.prototype.concat.apply([],Array.prototype.map.call(el.tBodies,function(body){return Array.prototype.filter.call(body.rows,function(row){return row.querySelector("td");});})):[];
    var width=rows[0]?rows[0].cells.length:0;
    for(var column=1;column<width;column++){
      var cells=rows.map(function(row){return row.cells[column];}).filter(Boolean);
      var all=cells.every(function(cell){return /^[^\p{L}\d]*\d[\d.,\s]*[^\d]{0,4}$|^[\u2013-]?$/u.test(cell.textContent.trim());});
      each(el.rows,function(row){if(row.cells.length===width)row.cells[column].classList.toggle("num",all);});
    }
  };
  if(!el.querySelector("[colspan],[rowspan]"))bind(el,numbers);
}

function loop(el,scope){
  var text=el.getAttribute("v-for"),parts=/^\s*(\(?)([\s\S]+?)\)?\s+(?:in|of)\s+([\s\S]+)$/.exec(text);
  // One name or a pattern such as [name, price], then perhaps the name of the index.
  var left=parts&&/^\s*([[{][\s\S]*[\]}]|[\w$]+)\s*(?:,\s*([\w$]+)\s*)?$/.exec(parts[2]);
  if(!left)return say("v-for=\""+text+"\" cannot be read");
  var names=left[1].match(/[A-Za-z_$][\w$]*(?!\s*:|[\w$])/g),take=new Function("$v","var "+left[1]+"=$v;return["+names+"]");
  var mark=doc.createComment(""),rows=[],many=el.localName==="template";
  el.replaceWith(mark);el.removeAttribute("v-for");
  var set=function(target,key,value){Object.defineProperty(target,key,{value:value,writable:true,configurable:true,enumerable:true});};
  bind(mark,function(){
    var list=get(parts[3],scope)||[];
    if(typeof list==="number")list=Array.from({length:Math.max(0,Math.min(2000,list))},function(_,index){return index+1;});
    var keys=Array.isArray(list)?null:Object.keys(list);
    if(keys)list=keys.map(function(key){return list[key];});
    while(rows.length>list.length)rows.pop().nodes.forEach(function(node){node.remove();});
    list.forEach(function(value,index){
      var row=rows[index],fresh=!row;
      if(fresh)row=rows[index]={scope:Object.create(scope),nodes:many?Array.prototype.slice.call(el.content.cloneNode(true).childNodes):[el.cloneNode(true)]};
      var values=take(value);
      names.forEach(function(name,at){set(row.scope,name,values[at]);});
      if(left[2])set(row.scope,left[2],keys?keys[index]:index);
      if(fresh){mark.before.apply(mark,row.nodes);row.nodes.forEach(function(node){visit(node,row.scope,true);});}
    });
  });
}

/** For parts named by a class, which :class can also give. */
function mark(el){
  if(el.localName==="li"&&el.parentNode&&el.parentNode.classList&&el.parentNode.classList.contains("checklist"))checkItem(el);
}
function visit(node,scope,whole){
  if(seen.has(node))return;
  if(node.nodeType===3){
    // The parser adds later words to the text before it, which may already have been filled in.
    if(!done&&!node.nextSibling)node.after(doc.createComment(""));
    if(node.data.indexOf("{{")<0)return;
    seen.add(node);
    var fill=template(node.data,scope,!!node.parentNode.closest("pre"));
    return bind(node,function(){var text=fill();if(node.data!==text)node.data=text;});
  }
  if(node.nodeType!==1)return;
  seen.add(node);
  if(node.hasAttribute("v-for"))return whenClosed(node,whole,function(){loop(node,scope);});
  if(node.matches("pre.diff"))whenClosed(node,whole,function(){diff(node);});
  attributes(node,scope);
  if(node.matches(SKIP)&&node.localName!=="textarea")return;
  var tag=node.localName,next;
  mark(node);
  if(tag==="ul"||tag==="ol"){if(node.classList.contains("checklist"))checklist(node);}
  else if(tag==="input"||tag==="textarea"){
    if(node.type==="number")numberField(node);
    if(node.type==="range")slider(node);
    control(node,scope);
  }
  if(node.hasAttribute("pick"))whenClosed(node,whole,function(){picker(node);});
  if(node.hasAttribute("ask"))asker(node,scope);
  if(node.hasAttribute("copy"))copier(node,scope);
  if(node.hasAttribute("chart"))chart(node,scope);
  for(var child=node.firstChild;child;child=next){next=child.nextSibling;visit(child,scope,whole);}
  // After their children, whose loops add rows and options.
  if(tag==="table")whenClosed(node,whole,function(){table(node);});
  // It shrinks with the pane until its smallest words are 9px, and scrolls from there.
  if(tag==="svg"&&node.viewBox.baseVal&&node.viewBox.baseVal.width>320)whenClosed(node,whole,function(){
    var words=node.querySelectorAll("text"),wide=node.viewBox.baseVal.width;
    if(!words.length)return;
    var size=Math.min.apply(null,Array.prototype.map.call(words,function(word){return parseFloat(getComputedStyle(word).fontSize)||12;}));
    var box=make("div","wide");node.style.setProperty("--least",Math.round(wide*Math.min(1,9/size))+"px");node.before(box);box.append(node);
  });
  if(tag==="select")whenClosed(node,whole,function(){if(node.classList.contains("tabs"))tabs(node);control(node,scope);});
}

${CHART}
new MutationObserver(function(records){
  records.forEach(function(record){each(record.addedNodes,function(node){
    var parent=node.parentElement;
    if(node.isConnected&&parent&&doc.body&&doc.body.contains(parent)&&!parent.closest(SKIP))visit(node,state);
  });});
  settle();
}).observe(doc,{childList:true,subtree:true});
function finish(){
  if(doc.body)each(doc.body.childNodes,function(node){visit(node,state);});
  done=true;settle();
  Object.keys(saved).forEach(function(key){if(!(key in first)){first[key]="";data[key]=saved[key];}});
  refresh();
}
if(!drawing)doc.addEventListener("DOMContentLoaded",finish);
/** Tries every control once, so what breaks shows in the console before anyone sees the page. */
window.codaraTry=function(){
  each(doc.querySelectorAll("input[type=number],input[type=range]"),function(el){
    var was=el.value;
    [el.min,el.max,was].forEach(function(value){if(value!==""){el.value=value;change(el);refresh();}});
  });
  each(doc.querySelectorAll("select"),function(el){
    var was=el.selectedIndex;
    for(var index=0;index<Math.min(12,el.options.length);index++){el.selectedIndex=index;change(el);refresh();}
    el.selectedIndex=was;change(el);refresh();
  });
  each(doc.querySelectorAll("button:not([copy]),[pick],.checklist input"),function(el){if(el.isConnected&&!el.disabled)el.dispatchEvent(new MouseEvent("click",{bubbles:true,cancelable:true}));refresh();});
};
})();`;

export const kitScript = (charts: boolean): string => script(charts ? KIT_CHART : "function chart(){}");
