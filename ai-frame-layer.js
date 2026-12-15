import {cloneDocument,createLayer,cloneCanvas,validateDocument,checkDimensions,LIMITS,yieldTask} from './core.js';

export const AI_FRAME_FULL = 'Все 8 слоёв заняты. Сохраните проект и освободите слой или скачайте результат';

/** A pre-mask frame is already aligned and prepared for display. It is not a
 * strict application, a provider original, or a screenshot of the viewport.
 * This candidate borrows the frame only for validation/resource preflight. */
export function preflightAIFrameLayer(document,{canvas,name='AI до маски — вариант 1'}) {
  validateDocument(document);
  if(document.layers.length>=LIMITS.layers)throw new Error(AI_FRAME_FULL);
  if(!canvas||typeof canvas.getContext!=='function')throw new Error('Кадр AI до маски ещё не готов.');
  checkDimensions(canvas.width,canvas.height);
  const next=cloneDocument(document),layer=createLayer(canvas.width,canvas.height,name);
  // createLayer supplies all neutral properties, including its independent AI flag.
  layer.raster=canvas;layer.x=document.width/2;layer.y=document.height/2;
  next.layers.push(layer);next.activeId=layer.id;validateDocument(next);
  return next;
}

/** Own exactly one new raster. Existing resources stay immutable/shared.
 * Yield around allocation so cancel/context changes are checked before commit.
 * The caller owns the returned raster and must release it if commit is refused. */
export async function prepareAIFrameLayer(document,{canvas,name,signal,isCurrent=()=>true}) {
  const assertCurrent=()=>{
    signal?.throwIfAborted();
    if(!isCurrent())throw new Error('Документ или выбранный AI-кадр изменился во время подготовки. Добавление отменено.');
  };
  assertCurrent();
  const next=preflightAIFrameLayer(document,{canvas,name}),layer=next.layers.at(-1);
  let owned=null;
  try{
    await yieldTask();assertCurrent();
    // Recheck dimensions/resources immediately before the independent allocation.
    validateDocument(next);
    owned=cloneCanvas(canvas);layer.raster=owned;validateDocument(next);
    await yieldTask();assertCurrent();
    return next;
  }catch(error){if(owned){owned.width=1;owned.height=1;}throw error;}
}
