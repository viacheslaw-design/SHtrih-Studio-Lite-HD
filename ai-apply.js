import {cloneDocument,createLayer,DEFAULT_ADJUST,validateDocument} from './core.js';

/** Canvas-sized AI frames never overwrite a full source raster. This is a
 * preserved alternative layer, not a patch in source-raster coordinates. */
export function preserveAIApplication(document,{canvas,original,context,replace,masked,name},revision) {
  validateDocument(document);
  if(document.layers.length>=8)throw new Error('Все 8 слоёв заняты: для AI-копии и сохранения полного исходника нужен свободный слой. Скачайте оригинал AI; сохраните проект и освободите слот самостоятельно.');
  if(replace&&(context.revision!==revision||context.targetId!==document.activeId))throw new Error('Цель или ревизия изменились. Замена запрещена.');
  const next=cloneDocument(document),target=next.layers.find(l=>l.id===context.targetId);
  if(replace&&(!target||target.locked||!target.visible))throw new Error('Цель должна быть видима и разблокирована.');
  const l=createLayer(canvas.width,canvas.height,(name||(target?target.name+' — AI-копия':'Результат Chat01')).slice(0,100));
  l.raster=canvas;l.original=original||null;l.x=next.width/2;l.y=next.height/2;
  l.scale=Math.min(1,next.width/canvas.width,next.height/canvas.height);l.adjust={...DEFAULT_ADJUST};
  if(replace){
    if(masked&&(canvas.width!==document.width||canvas.height!==document.height))throw new Error('Строгий кадр должен совпадать с холстом.');
    l.opacity=target.opacity;l.blend=target.blend;l.aiSend=target.aiSend;
    if(masked&&context.mask)l.mask=context.mask;
    // Preserve compositing position and apply opacity/blend once, not twice.
    target.visible=false;const index=next.layers.findIndex(x=>x.id===target.id);next.layers.splice(index+1,0,l);
  }else next.layers.push(l);
  next.activeId=l.id;validateDocument(next);if(l.mask)l.mask=new Uint8Array(l.mask);return next;
}
