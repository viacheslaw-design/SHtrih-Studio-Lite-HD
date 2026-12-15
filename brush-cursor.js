/* Screen-only brush outline. SVG is clipped to the work surface, never to a
 * document raster; even a 16384 CSS px outline has only a viewport-sized UI.
 * This module owns no drawing, selection, history, focus or pointer capture. */
const SVG_NS='http://www.w3.org/2000/svg';

/** Shared with documentPoint: a contacting pen uses the production clamp. */
export function pointerPressure(event,contact=true){
  if(event?.pointerType!=='pen'||!contact)return 1;
  return Number.isFinite(event.pressure)?Math.max(0,Math.min(1,event.pressure)):.5;
}

export function isTextEntry(target){
  if(!target)return false;
  if(target.matches?.('input,textarea,select,[role="textbox"]')||target.isContentEditable)return true;
  const editable=target.closest?.('[contenteditable],[role="textbox"]');
  return Boolean(editable&&(editable.matches?.('[role="textbox"]')||editable.getAttribute('contenteditable')!=='false'));
}

/** All returned distances are CSS pixels. No DPR or layer transform belongs here. */
export function brushCursorGeometry(point,rect,{size,zoom,pressure=1}){
  const x=point?.clientX-rect.left,y=point?.clientY-rect.top,diameter=size*zoom*pressure;
  if(![x,y,diameter,rect.width,rect.height].every(Number.isFinite)||diameter<0)return null;
  return {x,y,diameter,inside:rect.width>0&&rect.height>0&&x>=0&&y>=0&&x<rect.width&&y<rect.height};
}

export function mountBrushCursor({surface,host=surface,getState,id,coalesced=true}){
  const owner=surface.ownerDocument||globalThis.document,win=owner.defaultView||globalThis.window;
  const svg=owner.createElementNS(SVG_NS,'svg');
  svg.setAttribute('id',id);svg.setAttribute('class','brush-cursor');
  svg.setAttribute('aria-hidden','true');svg.setAttribute('focusable','false');
  const shape=(tag,name)=>{const n=owner.createElementNS(SVG_NS,tag);n.setAttribute('class',name);svg.append(n);return n;};
  const rings=[shape('circle','brush-cursor-ring-dark'),shape('circle','brush-cursor-ring-light')];
  const crosses=[shape('path','brush-cursor-cross-dark'),shape('path','brush-cursor-cross-light')];
  svg.style.display='none';host.append(svg);
  let last=null,contact=false,pointerId=null,outside=true,visible=false,disposed=false;
  const listeners=[];
  function listen(node,type,fn,options){if(!node?.addEventListener)return;node.addEventListener(type,fn,options);listeners.push([node,type,fn,options]);}
  function show(value){visible=value;svg.style.display=value?'block':'none';surface.classList.toggle('has-brush-cursor',value);}
  function clear(){last=null;contact=false;pointerId=null;outside=true;show(false);}
  function refresh(){
    if(disposed)return;
    const state=getState();
    if(owner.hidden||owner.querySelector?.('dialog[open]')){clear();return;}
    if(!last||outside||last.pointerType==='touch'||!state.enabled){show(false);return;}
    const rect=surface.getBoundingClientRect();
    const p=brushCursorGeometry(last,rect,{size:state.size,zoom:state.zoom,pressure:state.pressureSensitive===false?1:pointerPressure(last,contact)});
    if(!p?.inside){show(false);return;}
    const origin=host.getBoundingClientRect();
    svg.style.left=`${rect.left-origin.left+(host.scrollLeft||0)}px`;svg.style.top=`${rect.top-origin.top+(host.scrollTop||0)}px`;
    svg.style.width=`${rect.width}px`;svg.style.height=`${rect.height}px`;
    // Both strokes share the exact nominal circle. A sub-4px/zero diameter
    // shows only the small central cross, never an enlarged brush outline.
    for(const ring of rings){ring.setAttribute('cx',String(p.x));ring.setAttribute('cy',String(p.y));ring.setAttribute('r',String(p.diameter/2));ring.style.display=p.diameter>=4?'':'none';}
    const path=`M ${p.x-3} ${p.y} H ${p.x+3} M ${p.x} ${p.y-3} V ${p.y+3}`;
    for(const cross of crosses)cross.setAttribute('d',path);
    show(true);
  }
  function update(event,kind){
    if(event.isPrimary===false)return;
    if(contact&&pointerId!==null&&event.pointerId!==pointerId)return;
    if(kind==='cancel'){clear();return;}
    if(kind==='lost'){
      // A normal pointerup already returned to hover. Unexpected capture loss
      // abandons this position until another real hover/down/move arrives.
      if(contact)clear();else refresh();return;
    }
    if(kind==='leave'){outside=true;show(false);return;}
    let sample=event;
    if(kind==='move'&&coalesced){const points=event.getCoalescedEvents?.();if(points?.length)sample=points[points.length-1];}
    if(!Number.isFinite(sample.clientX)||!Number.isFinite(sample.clientY))return;
    last={clientX:sample.clientX,clientY:sample.clientY,pointerType:sample.pointerType||event.pointerType||'mouse',pressure:sample.pressure};outside=false;
    if(kind==='down'&&event.button===0){contact=true;pointerId=event.pointerId;}
    if(kind==='up'){contact=false;pointerId=null;if(last.pointerType==='touch'){clear();return;}}
    if(kind==='move'&&pointerId===null)contact=Boolean(event.buttons&1);
    refresh();
  }
  for(const [type,kind] of [['pointerenter','enter'],['pointermove','move'],['pointerdown','down'],['pointerup','up'],['pointercancel','cancel'],['lostpointercapture','lost'],['pointerleave','leave']])listen(surface,type,e=>update(e,kind));
  listen(win,'blur',clear);listen(win,'resize',refresh);
  listen(owner,'visibilitychange',()=>{if(owner.hidden)clear();else refresh();});
  listen(owner,'focusin',refresh);listen(owner,'scroll',refresh,true);
  const Resize=win?.ResizeObserver||globalThis.ResizeObserver,resize=Resize?new Resize(refresh):null;resize?.observe(surface);
  // Native and dynamically created AI dialogs both change the open attribute.
  const Mutation=win?.MutationObserver||globalThis.MutationObserver;
  const modalObserver=Mutation?new Mutation(refresh):null;
  modalObserver?.observe(owner.body,{subtree:true,childList:true,attributes:true,attributeFilter:['open']});
  return {refresh,clear,get visible(){return visible;},get position(){return last?{...last}:null;},dispose(){if(disposed)return;clear();disposed=true;resize?.disconnect();modalObserver?.disconnect();for(const [node,type,fn,options]of listeners)node.removeEventListener?.(type,fn,options);svg.remove();}};
}
