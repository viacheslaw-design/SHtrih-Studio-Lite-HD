/* Reframe to the full source raster, or explicitly crop its transparent margins. */
import {cloneDocument, matrixFor, transformMask, validateDocument, assertMaskTransformSafe, transformMaskSafe,
  checkDimensions, makeCanvas, LIMITS, yieldTask} from './core.js';

function photoTarget(doc,targetId){
  if(!doc||!Array.isArray(doc.layers))throw new Error('Нет открытого проекта.');
  const target=doc.layers.find(l=>l.id===targetId);
  if(!target?.raster)throw new Error('В выбранном слое нет фотографии.');
  if(target.locked)throw new Error('Слой заблокирован. Снимите замок перед подгонкой холста.');
  if(!target.visible)throw new Error('Выбранный слой скрыт. Покажите фотографию перед подгонкой холста.');
  return target;
}

export function photoCanvasInfo(doc,targetId){
  const target=photoTarget(doc,targetId);
  const width=target.width,height=target.height,dx=(width-doc.width)/2,dy=(height-doc.height)/2;
  const maskCount=doc.layers.filter(l=>l.mask).length;
  if(width*height*maskCount>33554432)throw new Error('Новый размер превысит общий бюджет масок. Сначала очистите ненужные маски.');
  if((dx!==0||dy!==0)&&doc.layers.some(l=>l.id!==targetId&&l.locked))throw new Error('Другие слои заблокированы. Снимите замки, чтобы центрировать их вместе с новым холстом.');
  return {targetId,width,height,oldWidth:doc.width,oldHeight:doc.height,dx,dy};
}

export async function fitCanvasToPhotoDocument(doc,targetId,{protectMasks=false}={}){
  const transform=protectMasks?transformMaskSafe:transformMask;
  const info=photoCanvasInfo(doc,targetId),next=cloneDocument(doc),shift=new DOMMatrix().translate(info.dx,info.dy);
  for(const layer of next.layers){
    if(layer.id===targetId){
      const before={...layer};
      layer.x=info.width/2;layer.y=info.height/2;layer.scale=1;layer.rotation=0;layer.flipX=false;layer.flipY=false;
      if(layer.mask){
        const delta=matrixFor(layer).multiply(matrixFor(before).inverse());
        layer.mask=await transform(layer.mask,info.oldWidth,info.oldHeight,delta,info.width,info.height);
      }
    }else{
      layer.x+=info.dx;layer.y+=info.dy;
      if(layer.mask)layer.mask=await transform(layer.mask,info.oldWidth,info.oldHeight,shift,info.width,info.height);
    }
  }
  next.width=info.width;next.height=info.height;validateDocument(next);return next;
}

/** Editor command: reject lossy mask geometry before allocating new mask arrays. */
export async function fitCanvasToPhotoDocumentSafe(doc,targetId){
  const info=photoCanvasInfo(doc,targetId),shift={a:1,b:0,c:0,d:1,e:info.dx,f:info.dy};
  for(const layer of doc.layers){
    if(!layer.mask)continue;
    let delta=shift;
    if(layer.id===targetId){
      const placed={...layer,x:info.width/2,y:info.height/2,scale:1,rotation:0,flipX:false,flipY:false};
      delta=matrixFor(placed).multiply(matrixFor(layer).inverse());
    }
    assertMaskTransformSafe(layer.mask,doc.width,doc.height,delta,info.width,info.height);
  }
  return fitCanvasToPhotoDocument(doc,targetId,{protectMasks:true});
}

function stalePhoto(){
  const error=new Error('Проект или выбранный слой изменились во время подготовки. Обрезка отменена без изменения документа.');
  error.code='PHOTO_CROP_STALE';return error;
}
function assertCurrent({signal,isCurrent}={}){
  signal?.throwIfAborted();
  if(isCurrent&&!isCurrent())throw stalePhoto();
}
function chunkRows(rows=128){
  if(!Number.isInteger(rows)||rows<1||rows>128)throw new Error('Размер порции чтения альфа-канала должен быть от 1 до 128 строк.');
  return rows;
}
function readPixels(ctx,x,y,width,height){
  try{return ctx.getImageData(x,y,width,height);}
  catch(cause){
    if(cause instanceof RangeError||/allocat|out of memory|memory limit/i.test(String(cause?.message||'')))throw cause;
    throw new Error('Не удалось прочитать альфа-канал фотографии. Обрезка не выполнена; исходный растр сохранён.',{cause});
  }
}

/**
 * Bounds of the stored raster's alpha, independent of colors, masks, layer
 * opacity and adjustments. Every alpha > 0 counts, including an alpha of 1.
 * Only one <=128-row ImageData strip is live; no full-frame RGBA copy is made.
 * null denotes an entirely transparent raster. Callers decide how to display it.
 */
export async function alphaBounds(raster,options={}){
  assertCurrent(options);
  if(!raster||typeof raster.getContext!=='function')throw new Error('В выбранном слое нет доступного растра.');
  const {width,height}=raster;checkDimensions(width,height);
  const rows=chunkRows(options.rowsPerChunk),ctx=raster.getContext('2d',{willReadFrequently:true});
  if(!ctx)throw new Error('Не удалось прочитать альфа-канал: Canvas 2D недоступен.');
  let left=width,right=-1,top=height,bottom=-1;
  for(let row=0;row<height;row+=rows){
    assertCurrent(options);
    if(raster.width!==width||raster.height!==height)throw stalePhoto();
    const count=Math.min(rows,height-row);
    // The strip leaves scope before yielding, rather than retaining the prior
    // buffer while the next getImageData call allocates another strip.
    {
      const data=readPixels(ctx,0,row,width,count).data;
      for(let y=0;y<count;y++){
        let first=-1,last=-1;
        for(let x=0,i=y*width*4+3;x<width;x++,i+=4)if(data[i]>0){if(first<0)first=x;last=x;}
        if(first>=0){left=Math.min(left,first);right=Math.max(right,last);top=Math.min(top,row+y);bottom=row+y;}
      }
    }
    if(row+count<height){await yieldTask();assertCurrent(options);}
  }
  assertCurrent(options);
  if(raster.width!==width||raster.height!==height)throw stalePhoto();
  return right<0?null:{x:left,y:top,width:right-left+1,height:bottom-top+1};
}

// The editor additionally supplies a revision/document identity check. These
// local checks protect standalone callers and active-layer changes during awaits.
function photoSnapshotCheck(doc,targetId,options){
  const {width,height,activeId,layers}=doc,states=layers.map(layer=>({...layer}));
  return ()=>{
    assertCurrent(options);
    if(activeId!==targetId||doc.activeId!==activeId||doc.width!==width||doc.height!==height||doc.layers!==layers||
      layers.length!==states.length||states.some((state,index)=>Object.keys(state).some(key=>layers[index]?.[key]!==state[key])))throw stalePhoto();
  };
}

/**
 * Preflight for the separate visible-area command. No output raster or mask is
 * allocated here. Geometry is a pure translation of document coordinates;
 * transformed sources are deliberately refused, never silently reset.
 */
export async function visiblePhotoCanvasInfo(doc,targetId,options={}){
  assertCurrent(options);
  const target=photoTarget(doc,targetId),resources=validateDocument(doc);
  const current=photoSnapshotCheck(doc,targetId,options);current();
  if(target.scale!==1||target.rotation!==0||target.flipX||target.flipY){
    const error=new Error('Убрать прозрачные поля без пересэмплирования можно при масштабе 100%, повороте 0° и без отражения. Верните эти параметры вручную и повторите; текущая геометрия не изменена.');
    error.code='PHOTO_CROP_TRANSFORM';throw error;
  }
  const bounds=await alphaBounds(target.raster,{...options,isCurrent:()=>{current();return true;}});current();
  if(!bounds){
    const error=new Error('Выбранный растр полностью прозрачен: пикселей с альфа > 0 нет. Размер холста и слои не изменены.');
    error.code='PHOTO_EMPTY_ALPHA';throw error;
  }
  const {width,height}=bounds;checkDimensions(width,height);
  const dx=-(target.x-target.width/2+bounds.x),dy=-(target.y-target.height/2+bounds.y);
  const hasTransparentMargins=bounds.x!==0||bounds.y!==0||width!==target.width||height!==target.height;
  const noOp=!hasTransparentMargins&&width===doc.width&&height===doc.height&&dx===0&&dy===0;
  // Sharpening samples neighboring pixels and clamps at the raster boundary.
  // Cropping would change that boundary and silently alter the adjusted image,
  // even though the stored RGBA rectangle itself could be copied exactly.
  if(hasTransparentMargins&&target.adjust.sharpness!==0){
    const error=new Error('Коррекция «Резкость» зависит от границ растра: обрезка изменит её результат на краях. Вручную установите «Резкость» 0 и повторите. Исходные пиксели, настройки и холст не изменены.');
    error.code='PHOTO_CROP_SHARPNESS';throw error;
  }
  const maskCount=doc.layers.filter(layer=>layer.mask).length,newPixels=width*height;
  if(newPixels*maskCount>LIMITS.maskPixels)throw new Error('Новый размер превысит общий бюджет масок. Сначала очистите ненужные маски.');
  if(resources.rasterPixels-target.width*target.height+newPixels>LIMITS.totalRasterPixels)throw new Error('Новый размер превысит общий бюджет растров.');
  if((dx!==0||dy!==0)&&doc.layers.some(layer=>layer.id!==targetId&&layer.locked))throw new Error('Другие слои заблокированы. Снимите замки: обрезка требует сдвинуть их вместе с холстом.');
  const shift={a:1,b:0,c:0,d:1,e:dx,f:dy};
  for(const layer of doc.layers){
    if(layer.id!==targetId&&(!Number.isFinite(layer.x+dx)||!Number.isFinite(layer.y+dy)||Math.abs(layer.x+dx)>1e7||Math.abs(layer.y+dy)>1e7))throw new Error('Сдвиг выведет координаты другого слоя за допустимые пределы. Обрезка не выполнена.');
    if(layer.mask)assertMaskTransformSafe(layer.mask,doc.width,doc.height,shift,width,height);
  }
  current();
  return {targetId,width,height,oldWidth:doc.width,oldHeight:doc.height,rasterWidth:target.width,rasterHeight:target.height,
    bounds,dx,dy,hasTransparentMargins,noOp,
    estimatedBytes:noOp?0:(hasTransparentMargins?newPixels*4:0)+newPixels*maskCount};
}

/**
 * Prepare an immutable candidate. All G02, locked-layer and resource checks
 * precede allocation. The editor owns publication/history/revision and must
 * release the candidate raster if its final commit is cancelled.
 */
export async function cropCanvasToVisiblePhotoDocumentSafe(doc,targetId,options={}){
  assertCurrent(options);
  photoTarget(doc,targetId);
  const current=photoSnapshotCheck(doc,targetId,options);current();
  const info=await visiblePhotoCanvasInfo(doc,targetId,{...options,isCurrent:()=>{current();return true;}});current();
  if(info.noOp)return doc;
  const next=cloneDocument(doc),target=next.layers.find(layer=>layer.id===targetId),source=target.raster;
  const rows=chunkRows(options.rowsPerChunk),shift={a:1,b:0,c:0,d:1,e:info.dx,f:info.dy};
  let owned=null;
  try{
    // Make cancellation available immediately before the only raster allocation.
    await yieldTask();current();
    if(info.hasTransparentMargins){
      owned=makeCanvas(info.width,info.height);
      const sourceContext=source.getContext('2d',{willReadFrequently:true}),output=owned.getContext('2d');
      for(let row=0;row<info.height;row+=rows){
        current();const count=Math.min(rows,info.height-row);
        // Integer readback/putImageData preserves the existing Canvas RGBA
        // values. drawImage would involve filtering or compositing semantics.
        output.putImageData(readPixels(sourceContext,info.bounds.x,info.bounds.y+row,info.width,count),0,row);
        if(row+count<info.height){await yieldTask();current();}
      }
      target.raster=owned;target.width=info.width;target.height=info.height;
      // The original Blob is provenance, no longer the current raster encoding.
      target.blobMatchesRaster=false;
    }
    target.x=info.width/2;target.y=info.height/2;
    for(const layer of next.layers){
      current();
      if(layer.id!==targetId){layer.x+=info.dx;layer.y+=info.dy;}
      if(layer.mask){layer.mask=await transformMaskSafe(layer.mask,doc.width,doc.height,shift,info.width,info.height);current();}
    }
    next.width=info.width;next.height=info.height;
    validateDocument(next);current();return next;
  }catch(error){
    if(owned){owned.width=1;owned.height=1;}
    throw error;
  }
}
