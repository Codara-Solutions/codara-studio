// The kit's charts: a part of the script in kit-script.ts, left out of pages without one.
// They are drawn as Studio's chart cards are (ChartCard.tsx).

export const KIT_CHART = String.raw`var ruler;
function wide(text){
  if(!ruler){ruler=make("canvas").getContext("2d");ruler.font="11px "+getComputedStyle(doc.body).fontFamily;}
  return ruler.measureText(text).width;
}
function ticks(values,zero,count){
  var low=Math.min.apply(null,values),high=Math.max.apply(null,values);
  if(zero){low=Math.min(0,low);high=Math.max(0,high);}
  if(low===high)high+=Math.abs(low)||1;
  var rough=(high-low)/count,power=Math.pow(10,Math.floor(Math.log10(rough)));
  var step=[1,2,2.5,5,10].map(function(factor){return factor*power;}).find(function(value){return value>=rough*.999;})||10*power;
  var out=[];
  for(var at=Math.floor(low/step+1e-9);at<=Math.ceil(high/step-1e-9);at++)out.push(+(at*step).toPrecision(12));
  return out;
}
function draw(tag,given,text){
  var el=doc.createElementNS("http://www.w3.org/2000/svg",tag);
  for(var key in given)el.setAttribute(key,given[key]);
  if(text!=null)el.textContent=text;
  return el;
}
function chart(el,scope){
  var kind=el.getAttribute("chart"),unit=el.getAttribute("unit")||"",text=el.getAttribute(":data")||el.getAttribute("data");
  if(!/^(bar|stack|line|area)$/.test(kind))return say("chart must be bar, stack, line or area");
  if(!text)return say("a chart needs data=\"{x:[...],Name:[...]}\"");
  var plot=make("div","plot"),legend=make("div","legend"),tip=make("div","readout"),active=-1,now=null,drawn="",place=null,width=0;
  el.classList.add("chart");el.append(legend,plot);tip.hidden=true;
  plot.tabIndex=0;plot.setAttribute("role","group");tip.setAttribute("role","status");
  var color=function(index){return "var(--chart-"+(index%6+1)+")";};
  var exact=function(value){return withUnit(num(value,Math.abs(value)<10?2:1),unit);};
  var key=function(series,index,value){
    var line=make("span"),dot=make("i");dot.style.background=color(index);
    line.append(dot);if(value!=null)line.append(make("b","",value));line.append(series.name);return line;
  };
  var render=function(){
    if(!now||!width)return;
    var x=now.x,series=now.series,n=x.length,all=[],stack=kind==="stack",bars=kind==="bar"||stack;
    if(stack)x.forEach(function(_,i){all.push(series.reduce(function(sum,one){return sum+(+one.values[i]||0);},0));});
    else series.forEach(function(one){all=all.concat(one.values.filter(function(value){return value!=null;}));});
    all=all.map(Number);
    if(!n||!all.length||!all.every(isFinite)){if(n)say("the chart's data has a value that is not a number: "+text);plot.replaceChildren(draw("svg",{width:width,height:60}));return;}
    legend.replaceChildren.apply(legend,series.map(function(one,i){return key(one,i);}));legend.hidden=series.length<2;
    var longest=Math.max.apply(null,x.map(wide)),groups=stack?1:series.length,svg,mark;
    var values=ticks(all,kind!=="line",4),big=values.some(function(value){return Math.abs(value)>=10000;});
    var names=values.map(function(value){return withUnit(new Intl.NumberFormat(lang,big?{notation:"compact",maximumFractionDigits:1}:{maximumFractionDigits:6}).format(value),/^[$\u20ac\u00a3\u00a5%]$/.test(unit)?unit:"");}),named=unit&&names[0].indexOf(unit)<0;
    var left=Math.max.apply(null,names.map(wide))+10,low=values[0],high=values[values.length-1],band=(width-left-4)/n;
    // Years and dates run from left to right, also when only some of them can be named.
    var ordered=n>6&&x.filter(function(name){return /\d/.test(name);}).length>=n-1;
    if(bars&&(ordered?band*.72/groups<3:longest+8>band||band*.72/groups<6)){
      // Names that do not fit under their columns read better as rows.
      var bar=groups>3?8:12,group=groups*(bar+2)+12,room=Math.min(longest,width*.38)+10,tail=groups===1?Math.max.apply(null,all.map(function(value){return wide(exact(value));}))+10:8;
      low=Math.min(0,Math.min.apply(null,all));high=Math.max(0,Math.max.apply(null,all));if(low===high)high=1;
      var px=function(value){return room+(value-low)/(high-low)*(width-room-tail);};
      svg=draw("svg",{width:width,height:group*n+2});mark=draw("rect",{"class":"band",x:0,width:width,height:group,rx:4,visibility:"hidden"});svg.append(mark);
      svg.append(draw("line",{"class":"base",x1:px(0),x2:px(0),y1:0,y2:group*n}));
      x.forEach(function(name,i){
        var cut=name;while(cut.length>1&&wide(cut+"\u2026")>room-10&&wide(name)>room-10)cut=cut.slice(0,-1);
        svg.append(draw("text",{"class":"name",x:room-10,y:group*(i+.5),dy:".35em","text-anchor":"end"},cut===name?name:cut.trim()+"\u2026"));
        var sum=0;
        series.forEach(function(one,j){
          var value=+one.values[i]||0,y=group*i+7+(stack?0:j*(bar+2)),from=stack?sum:0;sum=from+value;
          svg.append(draw("rect",{x:Math.min(px(from),px(from+value)),y:y,width:Math.max(0,Math.abs(px(from+value)-px(from))-(stack?1:0)),height:bar,rx:stack?1:3,fill:color(j)}));
        });
        if(groups===1)svg.append(draw("text",{"class":"name",x:px(Math.max(0,all[i]))+6,y:group*(i+.5),dy:".35em"},exact(all[i])));
      });
      place=function(i){return {x:width*.45,y:group*(i+1)+4,at:function(){mark.setAttribute("y",group*i);}};};
      plot.at=function(_,y){return y<0||y>=group*n?-1:Math.floor(y/group);};
    }else{
      var top=named?26:12,bottom=206,y=function(value){return bottom-(value-low)/(high-low)*(bottom-top);};
      var step=bars?band:n>1?(width-left-12)/(n-1):0,at=function(i){return bars?left+band*(i+.5):n>1?left+4+i*step:(left+width)/2;};
      svg=draw("svg",{width:width,height:232});if(named)svg.append(draw("text",{x:0,y:10},unit));
      mark=bars?draw("rect",{"class":"band",width:band,y:top-4,height:bottom-top+4,rx:4,visibility:"hidden"}):draw("line",{"class":"base",y1:top,y2:bottom,visibility:"hidden"});
      if(bars)svg.append(mark);
      values.forEach(function(value,i){
        svg.append(draw("line",{"class":value===0?"base":"",x1:left,x2:width,y1:y(value),y2:y(value)}),draw("text",{x:left-8,y:y(value),dy:".35em","text-anchor":"end"},names[i]));
      });
      var every=Math.max(1,Math.ceil((longest+12)/Math.max(1,step)));
      x.forEach(function(name,i){
        var half=wide(name)/2;
        if((n-1-i)%every===0&&(i===n-1||at(i)+half+8<width-wide(x[n-1])))svg.append(draw("text",{"class":bars?"name":"",x:Math.max(half,Math.min(width-half,at(i))),y:226,"text-anchor":"middle"},name));
      });
      if(!bars)svg.append(mark);
      var dots=[],sums=x.map(function(){return 0;}),thick=Math.min(stack?36:26,(band*.72-2*(groups-1))/groups);
      series.forEach(function(one,j){
        if(bars)return one.values.forEach(function(value,i){
          value=+value||0;var from=stack?sums[i]:0;sums[i]=from+value;
          svg.append(draw("rect",{x:at(i)-(thick*groups+2*(groups-1))/2+(stack?0:j*(thick+2)),y:Math.min(y(from),y(from+value)),width:thick,height:Math.max(0,Math.abs(y(from+value)-y(from))-(stack?1:0)),rx:stack?1:3,fill:color(j)}));
          if(groups===1&&(!stack||j===series.length-1)&&wide(exact(sums[i]))+6<band)svg.append(draw("text",{"class":"name",x:at(i),y:y(Math.max(0,stack?sums[i]:value))-6,"text-anchor":"middle"},exact(stack?sums[i]:value)));
        });
        var path="",area="",run=[];
        var end=function(){if(run.length&&kind==="area")area+="M"+at(run[0])+" "+y(Math.max(low,0))+run.map(function(i){return "L"+at(i)+" "+y(+one.values[i]);}).join("")+"L"+at(run[run.length-1])+" "+y(Math.max(low,0))+"Z";run=[];};
        one.values.forEach(function(value,i){if(value==null)return end();path+=(run.length?"L":"M")+at(i)+" "+y(+value);run.push(i);});end();
        if(area)svg.append(draw("path",{d:area,fill:color(j),opacity:.12}));
        svg.append(draw("path",{d:path,fill:"none",stroke:color(j),"stroke-width":2,"stroke-linejoin":"round","stroke-linecap":"round"}));
        var dot=draw("circle",{r:4,fill:color(j)});dots.push(function(i){var value=one.values[i];dot.setAttribute("visibility",value==null?"hidden":"visible");if(value!=null){dot.setAttribute("cx",at(i));dot.setAttribute("cy",y(+value));}});dots[j](n-1);
        svg.append(dot);
      });
      place=function(i){return {x:at(i),y:top,at:function(){dots.forEach(function(move){move(i);});mark.setAttribute("x",at(i)-band/2);mark.setAttribute("x1",at(i));mark.setAttribute("x2",at(i));}};};
      plot.at=function(px){return px<left-step/2?-1:Math.max(0,Math.min(n-1,bars?Math.floor((px-left)/band):step?Math.round((px-left-4)/step):0));};
    }
    svg.setAttribute("aria-hidden","true");
    plot.move=function(i){
      active=i;tip.hidden=i<0;mark.setAttribute("visibility",i<0?"hidden":"visible");
      if(i<0){if(dots)dots.forEach(function(move){move(n-1);});return;}
      var spot=place(i);spot.at();
      tip.replaceChildren.apply(tip,[make("span","",x[i])].concat(series.map(function(one,j){return key(one,j,one.values[i]==null?"No data":exact(+one.values[i]));})));
      tip.style.top=spot.y+"px";tip.style.left=spot.x>width/2?"auto":spot.x+12+"px";tip.style.right=spot.x>width/2?width-spot.x+12+"px":"auto";
    };
    plot.replaceChildren(svg,tip);
    plot.setAttribute("aria-label",(el.getAttribute("aria-label")||{bar:"Bar chart",stack:"Stacked bar chart",line:"Line chart",area:"Area chart"}[kind])+": "+series.map(function(one){return one.name;}).join(", ")+". Use the arrow keys to read values.");
    plot.move(active<n?active:-1);
  };
  var point=function(event){var box=plot.getBoundingClientRect();if(plot.at)plot.move(plot.at(event.clientX-box.left,event.clientY-box.top));};
  plot.addEventListener("pointermove",point);plot.addEventListener("pointerdown",point);
  ["pointerleave","blur"].forEach(function(name){plot.addEventListener(name,function(){if(plot.move)plot.move(-1);});});
  plot.addEventListener("keydown",function(event){
    var n=now?now.x.length:0,to={ArrowRight:active+1,ArrowLeft:active<0?n-1:active-1,Home:0,End:n-1}[event.key];
    if(to!==undefined&&plot.move){event.preventDefault();plot.move(Math.max(0,Math.min(n-1,to)));}
  });
  new ResizeObserver(function(){var next=Math.floor(el.clientWidth);if(next!==width){width=next;render();}}).observe(el);
  bind(el,function(){
    var given=get(text,scope,el);
    if(!given)return;
    var x=(given.x||[]).map(String),series=Object.keys(given).filter(function(name){return name!=="x"&&Array.isArray(given[name]);}).map(function(name){return {name:name,values:given[name].slice(0,x.length)};});
    if(!series.length)return say("the chart's data needs x and at least one list of numbers: "+text);
    var json=JSON.stringify([x,series]);
    if(json===drawn)return;
    drawn=json;now={x:x,series:series};width=width||Math.floor(el.clientWidth);render();
  });
}`;
