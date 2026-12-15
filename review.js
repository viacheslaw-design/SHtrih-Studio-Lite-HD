/* Full-canvas, non-destructive AI review. All coordinates are frozen frame pixels. */
import {makeCanvas} from './core.js';
import {mountBrushCursor,isTextEntry} from './brush-cursor.js';
const clamp=(n,a,b)=>Math.min(b,Math.max(a,n));
const release=c=>{if(c)c.width=c.height=1;};
export function automaticFit(context,result){
  if(!context?.source)return 'contain';
  const ratio=result.width/result.height;
  const mismatch=r=>Math.abs(Math.log(ratio/(r.width/r.height)));
  const full=context.region||{width:context.w,height:context.h};
  // Only use the actual photo bounds in full-frame retouch, when its aspect is a clearly better match.
  if(context.mask&&!context.localRegion&&context.contentBounds&&mismatch(context.contentBounds)+.12<mismatch(full))return 'content';
  // Even a near-aspect local result may lose edge pixels under cover. Cropping
  // or stretching requires an explicit selection in the result's fit control.
  return 'contain';
}
export function fittedView(w,h,availableWidth,availableHeight){
  const zoom=clamp(Math.min(Math.max(1,availableWidth-40)/w,Math.max(1,availableHeight-40)/h),.02,4);
  return {zoom,x:(availableWidth-w*zoom)/2,y:(availableHeight-h*zoom)/2};
}
export function zoomedView(view,factor,x,y){const zoom=clamp(view.zoom*factor,.02,32),r=zoom/view.zoom;return {zoom,x:x-(x-view.x)*r,y:y-(y-view.y)*r};}
export function framePoint(view,x,y){return {x:(x-view.x)/view.zoom,y:(y-view.y)/view.zoom};}
export function splitAt(view,w,x){return clamp(100*(x-view.x)/(w*view.zoom),0,100);}
export function maskOverlay(mask,w,h){
  const c=makeCanvas(w,h),ctx=c.getContext('2d'),data=ctx.createImageData(w,h);
  for(let i=0;i<mask.length;i++){data.data[i*4]=255;data.data[i*4+1]=45;data.data[i*4+2]=65;data.data[i*4+3]=mask[i];}
  ctx.putImageData(data,0,0);return c;
}
export function strokeMask(ctx,a,b,size,erase=false){
  const d=clamp(Number(size)||64,1,512);ctx.save();ctx.globalCompositeOperation=erase?'destination-out':'source-over';ctx.globalAlpha=1;
  ctx.strokeStyle=ctx.fillStyle='#ff2d41';ctx.lineWidth=d;ctx.lineCap='round';ctx.beginPath();ctx.moveTo(a.x,a.y);ctx.lineTo(b.x,b.y);ctx.stroke();
  ctx.beginPath();ctx.arc(b.x,b.y,d/2,0,Math.PI*2);ctx.fill();ctx.restore();
}
export function drawComparison(ctx,{before,after,overlay=null,w,h,view,split=0,checker=null,divider=true}){
  const {x,y,zoom}=view,W=w*zoom,H=h*zoom;
  ctx.save();ctx.beginPath();ctx.rect(x,y,W,H);ctx.clip();
  const fill=()=>{ctx.clearRect(x,y,W,H);if(checker){ctx.fillStyle=ctx.createPattern(checker,'repeat');ctx.fillRect(x,y,W,H);}};
  fill();ctx.imageSmoothingEnabled=zoom!==1;ctx.imageSmoothingQuality='high';
  if(after)ctx.drawImage(after,x,y,W,H);else if(before)ctx.drawImage(before,x,y,W,H);
  const edge=x+W*clamp(split,0,100)/100;
  if(before&&after&&split>0){ctx.save();ctx.beginPath();ctx.rect(x,y,edge-x,H);ctx.clip();fill();ctx.drawImage(before,x,y,W,H);ctx.restore();}
  if(overlay){ctx.globalAlpha=.48;ctx.drawImage(overlay,x,y,W,H);ctx.globalAlpha=1;}
  if(before&&after&&divider&&split>0&&split<100){
    ctx.strokeStyle='#fff';ctx.lineWidth=1.5;ctx.beginPath();ctx.moveTo(edge,y);ctx.lineTo(edge,y+H);ctx.stroke();
    ctx.fillStyle='#e8eaf0';ctx.beginPath();ctx.arc(edge,y+H/2,12,0,Math.PI*2);ctx.fill();ctx.strokeStyle='#303540';ctx.lineWidth=1.5;
    ctx.beginPath();ctx.moveTo(edge-3,y+H/2-4);ctx.lineTo(edge-7,y+H/2);ctx.lineTo(edge-3,y+H/2+4);ctx.moveTo(edge+3,y+H/2-4);ctx.lineTo(edge+7,y+H/2);ctx.lineTo(edge+3,y+H/2+4);ctx.stroke();
  }
  ctx.restore();ctx.strokeStyle='#7a828e';ctx.lineWidth=1;ctx.strokeRect(x-.5,y-.5,W+1,H+1);
}
function node(tag,text='',attrs={}){const n=document.createElement(tag);n.textContent=text;for(const [k,v]of Object.entries(attrs))n.setAttribute(k,String(v));return n;}
function btn(text,id){return node('button',text,{type:'button',id});}
/** The surface never owns the AI frame or document raster, only its temporary mask and UI canvas. */
export function mountReview({host,onActiveChange=()=>{},onEditChange=()=>{},onToolChange=()=>{},onZoom=()=>{},onError=()=>{}}){
  const root=node('div','',{id:'aiMainReview',class:'ai-main-review'});root.hidden=true;
  const bar=node('div','',{class:'ai-review-toolbar'}),label=node('strong','Предпросмотр AI'),beforeBtn=btn('До','aiBefore'),afterBtn=btn('После','aiAfter'),compareBtn=btn('Сравнить','aiCompareMode'),panBtn=btn('Рука','aiReviewPan');
  const canvas=node('canvas','',{id:'aiCompare',tabindex:0,'aria-label':'AI сравнение на основном холсте. Колесо масштабирует; перетаскивание меняет разделитель.'});
  const surface=node('div','',{class:'ai-review-surface'});surface.append(canvas);
  const split=node('input','',{type:'range',min:0,max:100,value:0,id:'aiSplit','aria-label':'Граница До и После'}),splitBar=node('div','',{class:'ai-review-split'});
  splitBar.append(node('span','До'),split,node('span','После'));
  const loading=node('div','Построение предпросмотра…',{class:'ai-review-loading',role:'status'});loading.hidden=true;
  const editBar=node('div','',{class:'ai-review-editbar'});editBar.hidden=true;
  const brush=btn('Кисть','aiRefineBrush'),erase=btn('Ластик','aiRefineErase'),reset=btn('Вернуть маску','aiRefineReset'),clear=btn('Очистить маску','aiRefineClear'),done=btn('Готово','aiRefineSave'),cancel=btn('Отмена','aiRefineCancel');done.className='primary';
  const size=node('input','',{type:'number',min:1,max:512,value:64,id:'aiRefineSize','aria-label':'Размер кисти маски, px'}),sizeLabel=node('label','Размер, px ');sizeLabel.append(size);
  editBar.append(brush,erase,sizeLabel,reset,clear,cancel,done);bar.append(label,beforeBtn,afterBtn,compareBtn,panBtn);root.append(bar,surface,splitBar,editBar,loading);host.append(root);
  const checker=makeCanvas(20,20),cc=checker.getContext('2d');cc.fillStyle='#454b55';cc.fillRect(0,0,20,20);cc.fillStyle='#616773';cc.fillRect(0,0,10,10);cc.fillRect(10,10,10,10);
  let content=null,view=null,coverage=null,editing=null,active=false,splitValue=0,pan=false,clickZoom=false,space=false,pointer=null,pending=false;
  let cursor;
  const report=e=>onError(e);
  function dims(){return {w:content?.w||1,h:content?.h||1};}
  function draw(){cursor?.refresh();if(!active)return;const r=canvas.getBoundingClientRect(),dpr=Math.min(4,globalThis.devicePixelRatio||1),width=Math.max(1,Math.round(r.width*dpr)),height=Math.max(1,Math.round(r.height*dpr));
    if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height;}
    const ctx=canvas.getContext('2d');ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,r.width,r.height);if(!content||!view)return;
    drawComparison(ctx,{before:content.before,after:editing?.base||content.after,overlay:editing?.paint||coverage,...dims(),view,split:splitValue,checker,divider:!editing});
    onZoom(view.zoom);split.value=String(splitValue);beforeBtn.setAttribute('aria-pressed',String(splitValue===100));afterBtn.setAttribute('aria-pressed',String(splitValue===0));compareBtn.setAttribute('aria-pressed',String(splitValue>0&&splitValue<100));panBtn.setAttribute('aria-pressed',String(pan));
  }
  function fit(){if(!active||!content)return;const r=canvas.getBoundingClientRect(),{w,h}=dims();view=fittedView(w,h,r.width,r.height);draw();}
  function zoom(factor,x,y){if(!active||!view)return;const r=canvas.getBoundingClientRect();view=zoomedView(view,factor,x??r.width/2,y??r.height/2);draw();}
  function oneToOne(){if(view)zoom(1/view.zoom);}
  function setSplit(v){splitValue=clamp(Number(v)||0,0,100);draw();}
  function setPan(v,zoomMode=false){pan=Boolean(v);clickZoom=Boolean(zoomMode);canvas.style.cursor=pan?'grab':clickZoom?'zoom-in':editing?'crosshair':'ew-resize';onToolChange(pan?'hand':clickZoom?'zoom':editing?(editing.erase?'maskErase':'mask'):null);draw();}
  function setActive(value){if(active===value)return;active=value;root.hidden=!value;onActiveChange(value);if(value){setPan(false);fit();canvas.focus({preventScroll:true});}else {pointer=null;cursor?.clear();}}
  function replaceCoverage(mask,w,h){release(coverage);coverage=mask?maskOverlay(mask,w,h):null;}
  function present(next,{show=true,resetSplit=false}={}){
    const resize=!content||content.w!==next.w||content.h!==next.h;content=next;loading.textContent='Построение предпросмотра…';loading.hidden=Boolean(next.after);replaceCoverage(next.mask,next.w,next.h);
    beforeBtn.hidden=compareBtn.hidden=splitBar.hidden=!next.before;beforeBtn.disabled=compareBtn.disabled=afterBtn.disabled=!next.after;
    if(resetSplit)splitValue=0;if(show&&!active)setActive(true);else if(active){if(resize||!view)fit();else draw();}
  }
  function suspend(){if(!content)return;content={...content,after:null};loading.textContent='Построение предпросмотра…';loading.hidden=false;draw();}
  function fail(){loading.textContent='Предпросмотр не построен. Попробуйте повторить или скачайте оригинал.';loading.hidden=false;}
  function leaveEdit(){if(!editing)return;release(editing.paint);release(editing.base);editing=null;pointer=null;cursor?.clear();editBar.hidden=true;compareBtn.hidden=!content?.before;splitBar.hidden=!content?.before;label.textContent='Предпросмотр AI';setPan(false);onEditChange(false);setSplit(0);}
  function hide(){if(editing||pending)return false;setActive(false);return true;}
  function clearContent(){leaveEdit();setActive(false);content=null;view=null;replaceCoverage(null,1,1);canvas.width=canvas.height=1;pending=false;}
  function beginEdit({base,mask,onSave,onDone}){
    if(!content||editing||!active||pending){release(base);return false;}
    editing={base,paint:maskOverlay(mask,content.w,content.h),initial:mask,erase:false,onSave,onDone};editBar.hidden=false;compareBtn.hidden=splitBar.hidden=true;label.textContent='Уточнение маски · красным разрешена правка';setPan(false);onEditChange(true);setSplit(0);canvas.focus({preventScroll:true});return true;
  }
  function chooseBrush(value){if(!editing)return;editing.erase=value==='maskErase';brush.setAttribute('aria-pressed',String(!editing.erase));erase.setAttribute('aria-pressed',String(editing.erase));setPan(false);}
  function resetMask(empty=false){if(!editing||pending)return;const ctx=editing.paint.getContext('2d');ctx.clearRect(0,0,content.w,content.h);if(!empty){const original=maskOverlay(editing.initial,content.w,content.h);ctx.drawImage(original,0,0);release(original);}draw();}
  async function saveMask(){if(!editing||pending||pointer)return;pending=true;done.disabled=true;cancel.disabled=true;cursor?.refresh();
    try{const ed=editing,{w,h}=dims(),mask=new Uint8Array(w*h),ctx=ed.paint.getContext('2d');for(let y=0;y<h;y+=128){const d=ctx.getImageData(0,y,w,Math.min(128,h-y)).data;for(let i=0;i<d.length/4;i++)mask[y*w+i]=d[i*4+3];}
      if(await ed.onSave(mask)){leaveEdit();await ed.onDone();}
    }catch(e){report(e);}finally{pending=false;done.disabled=cancel.disabled=false;cursor?.refresh();if(!editing)onEditChange(false);}
  }
  function point(e){const r=canvas.getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top};}
  function down(e){e.stopPropagation();if(!content||!view||pending||pointer||![0,1].includes(e.button)||document.querySelector?.('dialog[open]'))return;e.preventDefault();canvas.focus({preventScroll:true});const p=point(e);canvas.setPointerCapture(e.pointerId);
    if(pan||space||e.button===1||!editing&&!content.before&&!clickZoom){pointer={id:e.pointerId,kind:'pan',p,view:{...view}};canvas.style.cursor='grabbing';cursor?.refresh();return;}
    if(clickZoom){zoom(e.altKey?.8:1.25,p.x,p.y);if(canvas.hasPointerCapture?.(e.pointerId))canvas.releasePointerCapture(e.pointerId);return;}
    if(editing){if(splitValue===100)setSplit(0);const q=framePoint(view,p.x,p.y);pointer={id:e.pointerId,kind:'mask',last:q};strokeMask(editing.paint.getContext('2d'),q,q,size.value,editing.erase);draw();}
    else if(content.before&&content.after){pointer={id:e.pointerId,kind:'split'};setSplit(splitAt(view,content.w,p.x));}
  }
  function move(e){e.stopPropagation();if(e.pointerId!==pointer?.id)return;const p=point(e);if(pointer.kind==='pan'){view={...pointer.view,x:pointer.view.x+p.x-pointer.p.x,y:pointer.view.y+p.y-pointer.p.y};draw();}
    else if(pointer.kind==='split')setSplit(splitAt(view,content.w,p.x));else if(editing){const q=framePoint(view,p.x,p.y);strokeMask(editing.paint.getContext('2d'),pointer.last,q,size.value,editing.erase);pointer.last=q;draw();}}
  function end(e){e.stopPropagation();if(e.pointerId!==pointer?.id)return;pointer=null;canvas.style.cursor=pan||space?'grab':clickZoom?'zoom-in':editing?'crosshair':'ew-resize';cursor?.refresh();}
  canvas.addEventListener('pointerdown',down);canvas.addEventListener('pointermove',move);for(const e of ['pointerup','pointercancel','lostpointercapture'])canvas.addEventListener(e,end);
  root.addEventListener('pointerdown',e=>e.stopPropagation());root.addEventListener('pointermove',e=>e.stopPropagation());root.addEventListener('pointerup',e=>e.stopPropagation());root.addEventListener('wheel',e=>{e.stopPropagation();if(e.target!==canvas)return;e.preventDefault();if(!pointer){const p=point(e);zoom(Math.exp(-clamp(e.deltaY,-120,120)*.0015),p.x,p.y);}},{passive:false});
  beforeBtn.onclick=()=>{setPan(false);setSplit(100);};afterBtn.onclick=()=>{setPan(false);setSplit(0);};compareBtn.onclick=()=>{setPan(false);setSplit(50);};split.oninput=()=>setSplit(split.value);panBtn.onclick=()=>setPan(!pan);
  brush.onclick=()=>chooseBrush('mask');erase.onclick=()=>chooseBrush('maskErase');reset.onclick=()=>resetMask();clear.onclick=()=>resetMask(true);done.onclick=saveMask;cancel.onclick=()=>{if(!pending)leaveEdit();};
  cursor=mountBrushCursor({surface:canvas,host:surface,id:'aiRefineCursor',coalesced:false,getState:()=>({enabled:active&&!!editing&&!pending&&!pan&&!clickZoom&&!space&&pointer?.kind!=='pan',size:clamp(Number(size.value)||64,1,512),zoom:view?.zoom||1,pressureSensitive:false})});
  size.addEventListener('input',()=>cursor.refresh());size.addEventListener('change',()=>cursor.refresh());
  new ResizeObserver(()=>{if(active){if(!view)fit();else draw();}}).observe(canvas);
  return {get active(){return active;},get editing(){return !!editing||pending;},get canRefine(){return Boolean(content?.canRefine);},present,suspend,fail,hide,clear:clearContent,beginEdit,fit,zoom,oneToOne,chooseTool(tool){if(tool==='mask'||tool==='maskErase'){if(editing)chooseBrush(tool);return;}if(tool==='hand')setPan(true);else if(tool==='zoom')setPan(false,true);},keyDown(e){if(!active||e.defaultPrevented||isTextEntry(e.target)||document.querySelector?.('dialog[open]'))return;if(e.code==='Space'&&!e.target?.matches('button')){e.preventDefault();space=true;canvas.style.cursor='grab';cursor.refresh();}if(e.key==='Escape'&&!pending){if(editing)leaveEdit();else hide();e.preventDefault();}},keyUp(e){if(e.code==='Space'){space=false;canvas.style.cursor=pan?'grab':clickZoom?'zoom-in':editing?'crosshair':'ew-resize';cursor.refresh();}},blur(){space=false;pointer=null;cursor.clear();},dispose(){clearContent();cursor.dispose();release(checker);}};
}
