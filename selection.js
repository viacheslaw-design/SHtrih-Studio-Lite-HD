/* Selection geometry in document pixels. No UI overlays enter exported rasters. */
import {makeCanvas, renderComposite, cloneDocument, createLayer, validateDocument, yieldTask, LIMITS, assertMaskTransformSafe} from './core.js';

// Canvas fill/clip and hit testing use the same nonzero winding rule.
export const SELECTION_FILL_RULE = 'nonzero';

const pointsOf = s => s.type === 'rect' ? [{x:s.x,y:s.y},{x:s.x+s.width,y:s.y},{x:s.x+s.width,y:s.y+s.height},{x:s.x,y:s.y+s.height}] : s.points;
export function selectionPath(ctx,s,matrix=null){
  pointsOf(s).forEach((p,i)=>{const q=matrix?matrix.transformPoint({x:p.x,y:p.y,z:0,w:1}):p;i?ctx.lineTo(q.x,q.y):ctx.moveTo(q.x,q.y);});ctx.closePath();
}
export function selectionBounds(s,w,h){
  if(!s||!['rect','lasso'].includes(s.type))return null;
  const p=pointsOf(s);if(!p||p.length<3||p.length>20000)return null;
  let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
  for(const q of p){if(!Number.isFinite(q.x)||!Number.isFinite(q.y))return null;minX=Math.min(minX,q.x);minY=Math.min(minY,q.y);maxX=Math.max(maxX,q.x);maxY=Math.max(maxY,q.y);}
  // A single click or a straight line is not an area. Do not reject a
  // self-crossing lasso solely on the basis of signed polygon area.
  if(maxX<=minX||maxY<=minY)return null;
  if(s.type==='lasso'){
    const a=p[0],b=p.find(q=>Math.hypot(q.x-a.x,q.y-a.y)>1e-8);
    if(!b||!p.some(q=>Math.abs((b.x-a.x)*(q.y-a.y)-(b.y-a.y)*(q.x-a.x))>1e-8))return null;
  }
  const x=Math.max(0,Math.floor(minX)),y=Math.max(0,Math.floor(minY));
  const width=Math.min(w,Math.ceil(maxX))-x,height=Math.min(h,Math.ceil(maxY))-y;
  return width>0&&height>0?{x,y,width,height}:null;
}
// Clearing an invalid contour prevents a hidden clip from surviving a canvas change.
export function normalizeSelection(s,w,h,{reset=false}={}){
  return !reset&&selectionBounds(s,w,h)?s:null;
}
function exactBounds(s){
  if(!s||!['rect','lasso'].includes(s.type))return null;
  const p=pointsOf(s);if(!p||p.length<3)return null;
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  for(const q of p){if(!Number.isFinite(q.x)||!Number.isFinite(q.y))return null;left=Math.min(left,q.x);top=Math.min(top,q.y);right=Math.max(right,q.x);bottom=Math.max(bottom,q.y);}
  return right>left&&bottom>top?{left,top,right,bottom,width:right-left,height:bottom-top}:null;
}

const handleOrder=['nw','n','ne','e','se','s','sw','w'];
export function selectionHandles(s){
  const b=exactBounds(s);if(!b)return [];
  const mx=(b.left+b.right)/2,my=(b.top+b.bottom)/2;
  return [
    {id:'nw',x:b.left,y:b.top},{id:'n',x:mx,y:b.top},{id:'ne',x:b.right,y:b.top},
    {id:'e',x:b.right,y:my},{id:'se',x:b.right,y:b.bottom},{id:'s',x:mx,y:b.bottom},
    {id:'sw',x:b.left,y:b.bottom},{id:'w',x:b.left,y:my}
  ];
}
export function hitSelectionHandle(s,p,tolerance=8){
  let best=null,bestDistance=tolerance;
  for(const h of selectionHandles(s)){const d=Math.hypot(p.x-h.x,p.y-h.y);if(d<=bestDistance){best=h.id;bestDistance=d;}}
  return best;
}
export function pointInSelection(s,p){
  if(!s||!p||!Number.isFinite(p.x)||!Number.isFinite(p.y))return false;
  if(s.type==='rect')return p.x>=s.x&&p.y>=s.y&&p.x<=s.x+s.width&&p.y<=s.y+s.height;
  if(s.type!=='lasso'||!Array.isArray(s.points)||s.points.length<3)return false;
  let winding=0;const pts=s.points;
  for(let i=0,j=pts.length-1;i<pts.length;j=i++){
    const a=pts[j],b=pts[i],dx=b.x-a.x,dy=b.y-a.y;
    const cross=(p.x-a.x)*dy-(p.y-a.y)*dx;
    if(Math.abs(cross)<1e-7&&p.x>=Math.min(a.x,b.x)-1e-7&&p.x<=Math.max(a.x,b.x)+1e-7&&p.y>=Math.min(a.y,b.y)-1e-7&&p.y<=Math.max(a.y,b.y)+1e-7)return true;
    // Signed crossings match Canvas's nonzero rule, including repeated loops.
    const side=dx*(p.y-a.y)-dy*(p.x-a.x);
    if(a.y<=p.y&&b.y>p.y&&side>0)winding++;
    else if(a.y>p.y&&b.y<=p.y&&side<0)winding--;
  }
  return winding!==0;
}
function mapSelection(s,box){
  const old=exactBounds(s);if(!old)return s;
  const sx=(box.right-box.left)/old.width,sy=(box.bottom-box.top)/old.height;
  const map=p=>({x:Math.max(box.left,Math.min(box.right,box.left+(p.x-old.left)*sx)),y:Math.max(box.top,Math.min(box.bottom,box.top+(p.y-old.top)*sy))});
  if(s.type==='rect')return {type:'rect',x:box.left,y:box.top,width:box.right-box.left,height:box.bottom-box.top};
  return {type:'lasso',points:s.points.map(map)};
}
export function moveSelection(s,from,to,w,h){
  const b=exactBounds(s);if(!b)return s;
  const dx=Math.max(-b.left,Math.min(w-b.right,to.x-from.x));
  const dy=Math.max(-b.top,Math.min(h-b.bottom,to.y-from.y));
  if(s.type==='rect')return {...s,x:s.x+dx,y:s.y+dy};
  return {type:'lasso',points:s.points.map(p=>({x:p.x+dx,y:p.y+dy}))};
}
export function resizeSelection(s,handle,p,w,h){
  const b=exactBounds(s);if(!b||!handleOrder.includes(handle))return s;
  if(!Number.isFinite(w)||!Number.isFinite(h)||w<1||h<1||!Number.isFinite(p.x)||!Number.isFinite(p.y))return s;
  // Normalize BOTH anchors first. A subpixel box at the right/bottom edge must
  // move its opposite anchor inward before the minimum 1px extent is enforced.
  const axis=(start,end,limit)=>{
    const size=Math.min(limit,Math.max(1,end-start));
    const low=Math.max(0,Math.min(limit-size,start));
    return [low,low+size];
  };
  let [left,right]=axis(b.left,b.right,w),[top,bottom]=axis(b.top,b.bottom,h);
  const q={x:Math.max(0,Math.min(w,p.x)),y:Math.max(0,Math.min(h,p.y))};
  if(handle.includes('w'))left=Math.max(0,Math.min(q.x,right-1));
  if(handle.includes('e'))right=Math.min(w,Math.max(q.x,left+1));
  if(handle.includes('n'))top=Math.max(0,Math.min(q.y,bottom-1));
  if(handle.includes('s'))bottom=Math.min(h,Math.max(q.y,top+1));
  return mapSelection(s,{left,top,right,bottom});
}

export function updateGesture(s,start,p,w,h,{spacing=0,final=false}={}){
  const q={x:Math.max(0,Math.min(w,p.x)),y:Math.max(0,Math.min(h,p.y))};
  if(s.type==='rect')return {type:'rect',x:Math.min(q.x,start.x),y:Math.min(q.y,start.y),width:Math.abs(q.x-start.x),height:Math.abs(q.y-start.y)};
  const last=s.points.at(-1);if(last.x===q.x&&last.y===q.y)return s;
  if(final||Math.hypot(q.x-last.x,q.y-last.y)>spacing){if(s.points.length<20000)s.points.push(q);else if(final)s.points[s.points.length-1]=q;}
  return s;
}
const abort=signal=>{if(signal?.aborted)throw new DOMException('Операция отменена.','AbortError');};
const release=c=>{if(c){c.width=1;c.height=1;}};
export async function renderSelection(doc,sel,{signal}={}){
  const b=selectionBounds(sel,doc.width,doc.height);if(!b)throw new Error('Сначала создайте выделение с площадью.');
  if(!doc.layers.some(l=>l.visible&&l.raster&&l.opacity>0))throw new Error('Нет видимых пикселей для вырезания.');
  abort(signal);let source,canvas;
  try{
    source=await renderComposite(doc);abort(signal);
    canvas=makeCanvas(b.width,b.height);const ctx=canvas.getContext('2d');
    // One unscaled copy with the same path used by selection/brush/mask.
    // Clip antialiasing is supplied by Canvas; exterior pixels stay transparent.
    ctx.save();ctx.translate(-b.x,-b.y);ctx.beginPath();selectionPath(ctx,sel);ctx.clip(SELECTION_FILL_RULE);ctx.translate(b.x,b.y);
    ctx.imageSmoothingEnabled=false;ctx.drawImage(source,b.x,b.y,b.width,b.height,0,0,b.width,b.height);ctx.restore();
    release(source);source=null;
    let nonempty=false;for(let y=0;y<b.height&&!nonempty;y+=128){abort(signal);const data=ctx.getImageData(0,y,b.width,Math.min(128,b.height-y)).data;for(let i=3;i<data.length;i+=4)if(data[i]){nonempty=true;break;}if(!nonempty)await yieldTask();}
    if(!nonempty)throw new Error('Внутри контура нет видимых пикселей. Выделите часть изображения.');
    abort(signal);return {canvas,bounds:b};
  }catch(e){release(canvas);throw e;}finally{release(source);}
}
export async function makeCutoutDocument(doc,sel,{signal}={}){
  validateDocument(doc);
  if(doc.layers.length>=LIMITS.layers)throw new Error('Все 8 слоёв заняты. Скачайте PNG выделения или освободите один слой.');
  const {canvas,bounds:b}=await renderSelection(doc,sel,{signal});
  try{
    const next=cloneDocument(doc);next.width=b.width;next.height=b.height;
    for(const l of next.layers){
      abort(signal);l.visible=false;l.x-=b.x;l.y-=b.y;
      if(l.mask){const original=l.mask,out=new Uint8Array(b.width*b.height);for(let y=0;y<b.height;y++){const start=(b.y+y)*doc.width+b.x;out.set(original.subarray(start,start+b.width),y*b.width);if(y%128===0){await yieldTask();abort(signal);}}l.mask=out;}
    }
    const layer=createLayer(b.width,b.height,'Вырезано по контуру');layer.raster=canvas;next.layers.push(layer);next.activeId=layer.id;
    validateDocument(next);abort(signal);return next;
  }catch(e){release(canvas);throw e;}
}

/** Editor command: do not crop an original mask that v1 cannot preserve. */
export async function makeCutoutDocumentSafe(doc,sel,options={}){
  validateDocument(doc);
  const b=selectionBounds(sel,doc.width,doc.height);
  if(!b)throw new Error('Сначала создайте выделение с площадью.');
  const shift={a:1,b:0,c:0,d:1,e:-b.x,f:-b.y};
  // Preflight all masks before composition allocates a temporary full frame.
  for(const l of doc.layers)if(l.mask)assertMaskTransformSafe(l.mask,doc.width,doc.height,shift,b.width,b.height);
  return makeCutoutDocument(doc,sel,options);
}
