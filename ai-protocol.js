/** Chat01 compatibility profile. No other provider or implicit network operation. */
import {alphaBounds,retouchRegion,cropFrame,closestAspect,exactAspect,maskGrid} from './retouch.js';
import {decodeImage, inspectImage, canvasBlob, makeCanvas, renderTarget, renderReference, maskBounds} from './core.js';
import {BUILD_VERSION} from './build-meta.js';

export const CHAT01 = Object.freeze({
  site: 'https://chat01.ai/ru', api: 'https://chat01.ai/v1',
  models: 'https://chat01.ai/v1/models', responses: 'https://chat01.ai/v1/responses',
  model: 'gpt-6-2', quality: 'high',
  sizes: Object.freeze({'1:1': '1024x1024', '3:2': '1536x1024', '2:3': '1024x1536'})
});
export const AI_LIMITS = Object.freeze({inputs:8, inputBytes:8*1048576, inputPixels:48000000,
  inputSide:4096, responseBytes:30*1048576, modelBytes:2*1048576, results:4,
  resultBytes:20*1048576, decodeSide:8192, decodePixels:32000000,
  // Accepted originals across the active and pending group: at most 183.1 MiB
  // of potential RGBA. Only one full-size canvas per group is retained; all
  // others keep a small thumbnail. Decode work is serial, including selection.
  resultDecodedPixels:48000000, resultDecodedBytes:192000000,
  candidates:8, tracked:256, nodes:30000, depth:12, urlLength:16384,
  totalTime:600000, fileTime:45000, modelTime:25000});
export const AI_MODES = Object.freeze({
  generate: 'Создать с нуля', sketch: 'Из эскиза', edit: 'Редактировать фото',
  mask: 'Точная AI-ретушь', merge: 'Объединить фотографии'
});
export const AI_ASPECTS = Object.freeze(['auto','1:1','3:2','2:3','4:3','3:4','16:9','9:16']);
const INSTRUCTIONS = Object.freeze({
  generate:'Создай новое изображение по описанию пользователя.',
  sketch:'Преобразуй первый эскиз в законченное изображение. Сохрани основные объекты, композицию, пропорции и перспективу. Остальные изображения являются отдельными референсами.',
  edit:'Отредактируй первое изображение, используя остальные как отдельные референсы. Верни полный кадр; сохрани геометрию, ракурс и неизменяемые детали.',
  mask:'Выполни ретушь первого изображения по описанию. Верни весь переданный кадр без изменения ракурса, масштаба, положения объектов, границ и пропорций. Не приближай, не кадрируй, не центрируй новый объект. Вся новая деталь должна помещаться в разрешённой области; за её пределами сохрани исходные пиксели. Окончательное ограничение правки выполняется локально.',
  merge:'Объедини предоставленные изображения в один цельный реалистичный кадр. Это не коллаж и не контактный лист. Согласуй пропорции, перспективу, освещение и текстуры.'
});
const BRANCHES = new Set(['data','output','content','message','images','image','attachments','text',
  'output_text','choices','result','variants','response','image_url','file_url','download_url','url']);
const IMAGE_FIELDS = new Set(['b64_json','result','image_base64','png_base64','base64','url','image_url','download_url','file_url']);
const B64_FIELDS = new Set(['b64_json','image_base64','png_base64','base64']);
const URL_FIELDS = new Set(['url','image_url','download_url','file_url']);
const KNOWN_FIELDS = [...new Set([...BRANCHES,...IMAGE_FIELDS])];
const HTTP_MESSAGES = Object.freeze({400:'Сервер отклонил параметры запроса.',401:'Ключ не принят. Проверьте API-ключ Chat01.',
  402:'Недостаточно оплаченного баланса или доступа к генерации.',403:'Доступ запрещён сервером.',404:'Запрошенный ресурс не найден; ссылка могла истечь.',
  413:'Сервер отклонил слишком большой запрос.',429:'Превышен лимит запросов. Автоматического повтора не будет.',
  500:'Внутренняя ошибка сервера.',502:'Сбой upstream-сервиса Chat01.',503:'Сервис временно недоступен.',504:'Сервер не дождался upstream-ответа.'});
const pause = () => new Promise(resolve => setTimeout(resolve,0));

export class AIError extends Error {
  constructor(code,message,details={}) { super(message); this.name='AIError'; this.code=code; Object.assign(this,details); }
}
export function safeError(error,domain='') {
  if (error instanceof AIError) return {code:error.code,message:error.message,domain:error.domain||domain,httpStatus:error.httpStatus||null};
  if (error?.name==='AbortError') return {code:'cancelled',message:'Ожидание отменено. Генерация на сервере могла продолжиться; возврат оплаты не гарантирован.',domain};
  return {code:'decode',message:'Файл не прошёл полное декодирование или проверку размеров. Исходный проект сохранён.',domain};
}
function checkAbort(signal,deadline=Infinity) {
  if (signal?.aborted) throw new AIError('cancelled','Ожидание отменено. Генерация на сервере могла продолжиться; возврат оплаты не гарантирован.');
  if (Date.now()>=deadline) throw new AIError('timeout','Время ожидания истекло. Повторной генерации не было.');
}
export function validKey(value) {
  const key=typeof value==='string'?value.trim():'';
  if (!key || key.length>4096 || /[\s\x00-\x1f\x7f]/u.test(key)) throw new AIError('key','Введите API-ключ Chat01 без пробелов. Ключ хранится только в памяти этой вкладки.');
  return key;
}
export function validateFileURL(value) {
  if (typeof value!=='string' || !value || value.length>AI_LIMITS.urlLength || /[\s\x00-\x1f\x7f-\x9f\\#]/u.test(value))
    throw new AIError('url','Разрешена только HTTPS-ссылка files.chat01.ai без пробелов, фрагмента и обратных слешей.');
  if (!/^https:\/\/files\.chat01\.ai(?::443)?(?:\/|$)/i.test(value))
    throw new AIError('url','Файл разрешено загружать только с точного домена files.chat01.ai.');
  let url; try { url=new URL(value); } catch { throw new AIError('url','Некорректная ссылка на файл.'); }
  if (url.protocol!=='https:' || url.hostname!=='files.chat01.ai' || (url.port && url.port!=='443') || url.username || url.password || url.hash)
    throw new AIError('url','Ссылка содержит запрещённый домен, порт или реквизиты доступа.');
  return url.href;
}

/** Bounded, allowlisted traversal. It never walks echoed user inputs. */
export function collectCandidates(value) {
  const queue=[], seen=new Set(), stack=[{node:value,depth:0,key:''}];
  const stats={candidates:0,returned:0,failed:0,duplicates:0,omitted:0,visited:0};
  let exhausted=false;
  const add=(kind,text,mime='')=>{
    if (!text || exhausted) return;
    stats.candidates++;
    const identity=kind+'\0'+text;
    if (seen.has(identity)) { stats.duplicates++; return; }
    if (seen.size>=AI_LIMITS.tracked) { stats.omitted++; exhausted=true; return; }
    seen.add(identity);
    if (queue.length>=AI_LIMITS.candidates) { stats.omitted++; return; }
    queue.push({kind,value:text,mime});
  };
  const examine=(text,key)=>{
    if (typeof text!=='string' || !text || text.length>Math.ceil(AI_LIMITS.responseBytes*4/3)+256) return;
    const trimmed=text.trim();
    if(URL_FIELDS.has(key)&&/^https?:\/\//i.test(trimmed)){add('url',text);return;}
    if (/^data:image\//i.test(trimmed)) { add('base64',trimmed); return; }
    if (/^https?:\/\//i.test(trimmed) && !/[\r\n]/.test(trimmed) && !trimmed.includes(' ')) { add('url',trimmed); return; }
    if (B64_FIELDS.has(key) || ((key==='result'||key===''||/^(?:iVBORw0KGgo|\/9j\/|UklGR)/.test(trimmed)) && trimmed.length>=32 && /^[A-Za-z0-9+/=\s]+$/.test(trimmed))) {
      if (trimmed.length>=16) { add('base64',trimmed); return; }
    }
    // Markdown and output_text. A strict URL validator is still used before any GET.
    const urlPattern=/https?:\/\/[^\s<>"'`\)\]\}]+/gi;let match,urlFound=false;
    while(!exhausted&&(match=urlPattern.exec(trimmed))){urlFound=true;add('url',match[0]);}
    if(!urlFound){
      const dataPattern=/data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+/gi;
      while(!exhausted&&(match=dataPattern.exec(trimmed)))add('base64',match[0]);
    }
  };
  while(stack.length && !exhausted) {
    if(stats.visited>=AI_LIMITS.nodes){stats.omitted+=stack.length;break;}
    const {node,depth,key}=stack.pop(); stats.visited++;
    if(depth>AI_LIMITS.depth){stats.omitted++;continue;}
    if(typeof node==='string'){examine(node,key);continue;}
    if(!node || typeof node!=='object')continue;
    if(Array.isArray(node)){
      const left=AI_LIMITS.nodes-stats.visited-stack.length;
      const length=Math.min(node.length,Math.max(0,left));
      stats.omitted+=node.length-length;
      for(let i=length-1;i>=0;i--)stack.push({node:node[i],depth:depth+1,key});
      continue;
    }
    if(node.role==='user'||node.type==='input_image'||node.type==='input_text')continue;
    for(let i=KNOWN_FIELDS.length-1;i>=0;i--){
      const field=KNOWN_FIELDS[i];
      if(Object.hasOwn(node,field))stack.push({node:node[field],depth:depth+1,key:field});
    }
  }
  return {queue,stats};
}
export function base64ToBlob(value,maxBytes=AI_LIMITS.resultBytes) {
  if(typeof value!=='string')throw new AIError('base64','Неверные Base64-данные.');
  let raw=value.trim(), mime='';
  if(raw.startsWith('data:')){
    const match=/^data:(image\/(?:png|jpeg|webp));base64,/i.exec(raw);
    if(!match)throw new AIError('format','Поддерживаются только PNG, JPEG и статический WebP.');
    mime=match[1].toLowerCase(); raw=raw.slice(match[0].length);
  }
  if(raw.length>Math.ceil(maxBytes*4/3)+1024)throw new AIError('size','Закодированный AI-файл превышает разрешённый объём.');
  raw=raw.replace(/\s/g,'');
  if(!raw || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw) || raw.length%4===1)
    throw new AIError('base64','Некорректное кодирование Base64.');
  let bytes;
  try { const binary=atob(raw); if(binary.length>maxBytes)throw new AIError('size','AI-файл превышает 20 МиБ.');
    bytes=new Uint8Array(binary.length); for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
  }catch(error){if(error instanceof AIError)throw error;throw new AIError('base64','Base64-файл повреждён.');}
  return new Blob([bytes],{type:mime});
}
export async function readLimited(response,limit,{signal,onLimit}={}) {
  const declared=response.headers.get('Content-Length');
  if(declared!==null){
    const size=Number(declared);
    if(!Number.isSafeInteger(size)||size<0||size>limit){onLimit?.();await response.body?.cancel().catch(()=>{});throw new AIError('size','Ответ превышает допустимый объём или содержит неверный размер.');}
  }
  const chunks=[];let length=0;
  if(!response.body)return new Blob([],{type:response.headers.get('Content-Type')||''});
  const reader=response.body.getReader();
  try{
    while(true){checkAbort(signal);const {done,value}=await reader.read();if(done)break;
      length+=value.byteLength;
      if(length>limit){onLimit?.();await reader.cancel().catch(()=>{});throw new AIError('size','Ответ превысил допустимый объём при загрузке.');}
      chunks.push(value);
    }
  }finally{reader.releaseLock();}
  return new Blob(chunks,{type:response.headers.get('Content-Type')||''});
}

/** Every request has its own abort scope. Authorization can only reach the API. */
export async function fetchLimited(url,{key='',method='GET',body,signal,deadline=Infinity,timeout=AI_LIMITS.fileTime,limit=AI_LIMITS.resultBytes,onDispatch}={}) {
  const isAPI=url===CHAT01.models||url===CHAT01.responses;
  const destination=isAPI?url:validateFileURL(url);
  if(!isAPI && method!=='GET')throw new AIError('method','Для готового файла разрешён только GET.');
  if(isAPI && ((url===CHAT01.models && method!=='GET')||(url===CHAT01.responses && method!=='POST')))
    throw new AIError('method','Неподдерживаемая операция API.');
  checkAbort(signal,deadline);
  const headers={Accept:isAPI?'application/json,image/png,image/jpeg,image/webp':'image/png,image/jpeg,image/webp'};
  if(isAPI)headers.Authorization='Bearer '+validKey(key);
  if(method==='POST')headers['Content-Type']='application/json';
  const controller=new AbortController(); let timedOut=false;
  const milliseconds=Math.max(1,Math.min(timeout,deadline-Date.now()));
  const timer=setTimeout(()=>{timedOut=true;controller.abort();},milliseconds);
  const abort=()=>controller.abort(); signal?.addEventListener('abort',abort,{once:true});
  try{
    checkAbort(signal,deadline);onDispatch?.();
    const response=await fetch(destination,{method,headers,body,signal:controller.signal,credentials:'omit',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer'});
    if(response.redirected)throw new AIError('redirect','Переадресация запрещена. Откройте оригинал вручную или импортируйте готовый файл.',{domain:isAPI?'chat01.ai':'files.chat01.ai'});
    if(!response.ok){await response.body?.cancel().catch(()=>{});throw new AIError('http',`HTTP ${response.status}. ${HTTP_MESSAGES[response.status]||'Сервер отклонил запрос.'}`,{httpStatus:response.status,domain:isAPI?'chat01.ai':'files.chat01.ai'});}
    return await readLimited(response,limit,{signal:controller.signal,onLimit:()=>controller.abort()});
  }catch(error){
    if(timedOut)throw new AIError('timeout',isAPI?'Истекло время ожидания Chat01. Повторный POST не выполнялся.':'Файл не загрузился за отведённое время. Можно повторить только скачивание.',{domain:isAPI?'chat01.ai':'files.chat01.ai'});
    if(signal?.aborted||error?.name==='AbortError')throw new AIError('cancelled',method==='POST'?'Ожидание отменено. Генерация на сервере могла продолжиться; возврат оплаты не гарантирован.':'Загрузка отменена. Прежние AI-результаты сохранены.');
    if(error instanceof AIError)throw error;
    throw new AIError('network',isAPI?'Нет ответа Chat01: сеть, политика браузера или запрещённый редирект. Автоматического повтора нет.':'Файл недоступен: сеть, CORS или запрещённый редирект. Попробуйте открыть оригинал или импортировать его вручную.',{domain:isAPI?'chat01.ai':'files.chat01.ai'});
  }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
}
export async function checkModels(key,{signal}={}) {
  const blob=await fetchLimited(CHAT01.models,{key,signal,timeout:AI_LIMITS.modelTime,limit:AI_LIMITS.modelBytes});
  let json;try{json=JSON.parse(await blob.text());}catch{throw new AIError('json','Каталог моделей вернул некорректный JSON.');}
  const models=Array.isArray(json)?json:json?.data;
  if(!Array.isArray(models)||models.length>30000)throw new AIError('catalog','Каталог моделей имеет неподдерживаемую структуру.');
  return {found:models.some(item=>item&&item.id===CHAT01.model),count:models.length};
}
export function selectAILayers(doc,mode) {
  if(!Object.hasOwn(AI_MODES,mode))throw new AIError('mode','Выберите поддерживаемую AI-задачу.');
  if(mode==='generate')return [];
  const eligible=doc.layers.filter(layer=>layer.visible && layer.aiSend && layer.raster);
  if(mode==='merge'){
    if(eligible.length<2||eligible.length>8)throw new AIError('inputs','Для объединения нужны 2–8 видимых непустых слоёв с включённой кнопкой AI.');
    return eligible;
  }
  const target=doc.layers.find(layer=>layer.id===doc.activeId);
  if(!target||!target.visible||!target.aiSend||!target.raster)throw new AIError('target','Выберите видимый непустой слой и включите его кнопку AI.');
  if((mode==='edit'||mode==='mask')&&target.locked)throw new AIError('locked','Цель заблокирована. Снимите замок перед редактированием.');
  if(mode==='mask'&&(!target.mask||!maskBounds(target.mask,doc.width,doc.height)))throw new AIError('mask','Для точной ретуши нарисуйте непустую маску на выбранном слое.');
  return [target,...eligible.filter(layer=>layer.id!==target.id)];
}
export function buildPrompt({mode,aspect,prompt,inputs=[],bounds,w,h,grid,sizeAspect=aspect}) {
  if(!Object.hasOwn(AI_MODES,mode)||!AI_ASPECTS.includes(aspect)||!AI_ASPECTS.includes(sizeAspect))throw new AIError('settings','Неверная задача или пропорции AI.');
  if(mode==='mask'&&aspect!=='auto')throw new AIError('settings','Для точной AI-ретуши доступен только режим «Авто».');
  if(typeof prompt!=='string'||!prompt.trim()||prompt.length>11000)throw new AIError('prompt','Введите описание от 1 до 11 000 символов.');
  const target=inputs.find(item=>item.isTarget);
  const hasTargetFrame=Number.isInteger(target?.frameWidth)&&target.frameWidth>0&&Number.isInteger(target?.frameHeight)&&target.frameHeight>0;
  let framing;
  if(mode==='mask'){
    const nearest=sizeAspect==='auto'?'':` Ближайший стандартный формат ${sizeAspect} — только справочная подсказка, не требование к результату.`;
    framing=`Пропорции: Авто. Точный отправляемый фрагмент исходного кадра: ${w} × ${h} px. Сохрани его геометрию, границы, ракурс, масштаб и прозрачные области; не кадрируй, не растягивай, не увеличивай холст и не меняй исходную композицию.${nearest}`;
  }else if(aspect==='auto'&&mode==='generate'){
    framing='Пропорции: Авто. Самостоятельно выбери подходящий формат и композицию по описанию пользователя и сюжету. Холст редактора не задаёт формат результата. Не добавляй рамки, поля или полосы.';
  }else if(aspect==='auto'&&mode==='sketch'){
    framing=hasTargetFrame?`Пропорции: Авто. Первый целевой эскиз имеет размер ${target.frameWidth} × ${target.frameHeight} px. Сохрани его фактическое соотношение сторон, композицию, расположение объектов и перспективу. Остальные изображения используй только как отдельные референсы; не подменяй геометрию эскиза форматом референса.`:'Пропорции: Авто. Ориентируйся на фактические пропорции, композицию и перспективу первого целевого эскиза; остальные изображения используй только как референсы.';
  }else if(aspect==='auto'&&mode==='edit'){
    framing=hasTargetFrame?`Пропорции: Авто. Первый целевой кадр имеет размер ${target.frameWidth} × ${target.frameHeight} px. Сохрани его фактическое соотношение сторон, границы, ракурс, масштаб, композицию и все неизменяемые детали. Не превращай кадр в стандартный формат, не кадрируй, не растягивай и не увеличивай холст. Остальные изображения используй только как референсы.`:'Пропорции: Авто. Сохрани фактические пропорции, границы, ракурс и композицию первого целевого кадра; остальные изображения используй только как референсы.';
  }else if(aspect==='auto'&&mode==='merge'){
    framing='Пропорции: Авто. Выбери формат единого итогового кадра по описанию, содержимому и общей композиции. Ни одно отдельное референсное изображение не должно автоматически задавать формат. Создай цельную композицию без коллажа, рамок и полос.';
  }else{
    framing=`Желаемое соотношение сторон: ${aspect}. Соблюдай выбранный формат без рамок, полей и полос.`;
  }
  const lines=[INSTRUCTIONS[mode],framing];
  for(let i=0;i<inputs.length;i++){
    const item=inputs[i];lines.push(`Изображение №${i+1}: @Слой${item.layerIndex} — ${String(item.name).replace(/[\r\n\x00-\x1f]/g,' ').slice(0,100)}${item.isTarget?' (цель)':' (референс)'}.`);
  }
  if(mode==='mask'){
    if(!bounds||!w||!h)throw new AIError('mask','Пустая маска не может быть отправлена.');
    const percent=(v,whole)=>(v/whole*100).toFixed(2);
    lines.push(`Прямоугольник области ретуши в процентах полного переданного кадра (Изображение №1): X=${percent(bounds.x,w)}%, Y=${percent(bounds.y,h)}%, ширина=${percent(bounds.width,w)}%, высота=${percent(bounds.height,h)}%. Точная маска применяется локально и не передаётся изображением.`);
    if(grid)lines.push('Приблизительная карта разрешённой формы по всему ПЕРВОМУ переданному кадру, сверху вниз, слева направо: # — основная область, + — частичное покрытие, . — запрет. Размести всю новую деталь внутри #/+; не рисуй символы на результате.',grid);
  }
  lines.push('Описание пользователя:',prompt.trim());return lines.join('\n');
}
export function buildRequest({mode,aspect,prompt,useNativeSize=true,sizeAspect=aspect},dataURLs=[]) {
  if(!Object.hasOwn(AI_MODES,mode)||!AI_ASPECTS.includes(aspect)||!AI_ASPECTS.includes(sizeAspect))throw new AIError('settings','Неверные параметры запроса.');
  if(mode==='mask'&&aspect!=='auto')throw new AIError('settings','Для точной AI-ретуши доступен только режим «Авто».');
  if(typeof prompt!=='string'||!prompt||prompt.length>16000)throw new AIError('prompt','Некорректный подготовленный текст.');
  if(dataURLs.length>8||(mode!=='generate'&&dataURLs.length<1)||(mode==='merge'&&dataURLs.length<2))throw new AIError('inputs','Неверное число AI-входов.');
  const tool={type:'image_generation',action:mode==='generate'?'generate':'edit',quality:CHAT01.quality};
  // Auto never sends an unconfirmed size. Retouch may still use its pre-existing
  // exact-ratio native-size path, based on the independently computed sizeAspect.
  if(aspect!=='auto'&&useNativeSize&&CHAT01.sizes[aspect])tool.size=CHAT01.sizes[aspect];
  if(mode==='mask'&&useNativeSize&&CHAT01.sizes[sizeAspect])tool.size=CHAT01.sizes[sizeAspect];
  if(mode==='generate')return {model:CHAT01.model,input:prompt,tools:[tool]};
  const content=[{type:'input_text',text:prompt}];
  for(const url of dataURLs){if(!/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(url))throw new AIError('input','AI-вход должен быть полноценным PNG или JPEG data URL.');content.push({type:'input_image',image_url:url});}
  return {model:CHAT01.model,input:[{role:'user',content}],tools:[tool]};
}
async function canvasContent(canvas,{signal,opaque=false}={}) {
  const ctx=canvas.getContext('2d',{willReadFrequently:true});let nonempty=false;
  for(let y=0;y<canvas.height;y+=128){
    checkAbort(signal);const data=ctx.getImageData(0,y,canvas.width,Math.min(128,canvas.height-y)).data;
    for(let i=3;i<data.length;i+=4){if(opaque&&data[i]!==255)return false;if(!opaque&&data[i]!==0)return true;nonempty||=data[i]!==0;}
    await pause();
  }
  return opaque||nonempty;
}
function scaleCopy(source,w,h){const canvas=makeCanvas(w,h),ctx=canvas.getContext('2d');ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';ctx.drawImage(source,0,0,w,h);return canvas;}
async function encodeInput(source,initialFactor,signal) {
  let factor=Math.min(1,initialFactor,4096/source.width,4096/source.height);let temporary=null;
  try{
    for(let attempt=0;attempt<42;attempt++){
      checkAbort(signal);
      const width=Math.max(1,Math.floor(source.width*factor)),height=Math.max(1,Math.floor(source.height*factor));
      if(temporary){temporary.width=1;temporary.height=1;temporary=null;}
      const canvas=(width===source.width && height===source.height)?source:(temporary=scaleCopy(source,width,height));
      let blob=await canvasBlob(canvas,'image/png');
      if(blob.size>AI_LIMITS.inputBytes && await canvasContent(canvas,{signal,opaque:true})){
        for(const quality of [1,.98,.96,.93,.9]){checkAbort(signal);const jpeg=await canvasBlob(canvas,'image/jpeg',quality);if(jpeg.type==='image/jpeg'&&jpeg.size<=AI_LIMITS.inputBytes){blob=jpeg;break;}}
      }
      if(blob.size<=AI_LIMITS.inputBytes){
        const decoded=await decodeImage(blob,{maxBytes:AI_LIMITS.inputBytes,maxSide:AI_LIMITS.inputSide,maxPixels:16777216,signal});
        try{if(decoded.width!==width||decoded.height!==height)throw new AIError('input','Декодированные размеры AI-входа не совпали.');}
        finally{decoded.canvas.width=1;decoded.canvas.height=1;}
        checkAbort(signal);return {blob,width,height,mime:blob.type};
      }
      if(width===1&&height===1)throw new AIError('size','Не удалось подготовить вход в пределах 8 МиБ.');
      factor*=.85;await pause();
    }
    throw new AIError('size','Не удалось уложить AI-вход в установленный бюджет.');
  }finally{if(temporary){temporary.width=1;temporary.height=1;}}
}
/** Local-only preparation; the frozen context is never added to project storage. */
export async function prepareAI(doc,revision,{signal,onProgress,localRetouch=false}={}) {
  const {mode,prompt}=doc.settings;let aspect=doc.settings.aspect,sizeAspect=doc.settings.aspect;
  if(typeof prompt!=='string'||!prompt.trim()||prompt.length>11000)throw new AIError('prompt','Введите описание от 1 до 11 000 символов.');
  const layers=selectAILayers(doc,mode),target=['sketch','edit','mask'].includes(mode)?layers[0]:null;
  const context={revision,targetId:target?.id||null,w:doc.width,h:doc.height,mode,
    source:null,mask:mode==='mask'?new Uint8Array(target.mask):null,feather:doc.settings.feather};
  const sources=[],inputs=[];let cropped=null;
  try{
    if(target){onProgress?.('Фиксация исходного кадра…');context.source=await renderTarget(doc,target);}
    if(mode==='mask'){
      context.contentBounds=await alphaBounds(context.source,{signal});
      const bounds=maskBounds(context.mask,context.w,context.h);
      context.localRegion=Boolean(localRetouch);context.region=retouchRegion(context.w,context.h,bounds,context.contentBounds,localRetouch);
      aspect='auto';sizeAspect=closestAspect(context.region.width,context.region.height);
      if(localRetouch)cropped=cropFrame(context.source,context.region);
    }
    for(let i=0;i<layers.length;i++){
      checkAbort(signal);const layer=layers[i],isTarget=layer===target;
      const canvas=isTarget?(cropped||context.source):await renderReference(layer);
      if(!canvas||!await canvasContent(canvas,{signal})){if(isTarget)throw new AIError('target','Целевой слой не содержит видимых пикселей в пределах холста.');continue;}
      sources.push({canvas,layer,isTarget});
    }
    if(mode==='merge'&&sources.length<2)throw new AIError('inputs','Для объединения нужны хотя бы два слоя с ненулевой альфой.');
    const pixels=sources.reduce((sum,item)=>sum+item.canvas.width*item.canvas.height,0);
    const commonFactor=Math.min(1,Math.sqrt(AI_LIMITS.inputPixels/Math.max(1,pixels)));
    for(let i=0;i<sources.length;i++){
      const {canvas,layer,isTarget}=sources[i];onProgress?.(`Подготовка входа ${i+1} из ${sources.length}…`);
      const encoded=await encodeInput(canvas,commonFactor,signal);
      inputs.push({...encoded,name:layer.name,layerId:layer.id,layerIndex:doc.layers.findIndex(item=>item.id===layer.id)+1,isTarget,
        sourceWidth:layer.width,sourceHeight:layer.height,frameWidth:canvas.width,frameHeight:canvas.height});
    }
    checkAbort(signal);
    const fullBounds=context.mask?maskBounds(context.mask,context.w,context.h):null;
    const r=context.region||{x:0,y:0,width:context.w,height:context.h};
    const bounds=fullBounds?{...fullBounds,x:fullBounds.x-r.x,y:fullBounds.y-r.y}:null;
    const grid=context.mask?maskGrid(context.mask,context.w,context.h,r):null;
    const command=buildPrompt({mode,aspect,sizeAspect,prompt,inputs,bounds,w:r.width,h:r.height,grid});
    return {context,inputs,prompt:command,mode,aspect,sizeAspect,useNativeSize:mode!=='mask'||exactAspect(r.width,r.height,sizeAspect),quality:CHAT01.quality,totalBytes:inputs.reduce((sum,item)=>sum+item.blob.size,0),
      totalPixels:inputs.reduce((sum,item)=>sum+item.width*item.height,0),consumed:false};
  }catch(error){if(context.source){context.source.width=1;context.source.height=1;}throw error;}finally{if(cropped)cropped.width=cropped.height=1;}
}
export async function blobDataURL(blob,{signal,deadline=Infinity}={}) {
  checkAbort(signal,deadline);const bytes=new Uint8Array(await blob.arrayBuffer());let binary='';
  for(let i=0;i<bytes.length;i+=32768){checkAbort(signal,deadline);binary+=String.fromCharCode(...bytes.subarray(i,i+32768));if(i%1048576===0)await pause();}
  checkAbort(signal,deadline);return `data:${blob.type};base64,${btoa(binary)}`;
}
function safeResponseID(json){const id=json?.id??json?.response?.id;return typeof id==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(id)?id:'';}
export async function parseResponse(blob,context=null) {
  if(!(blob instanceof Blob)||blob.size>AI_LIMITS.responseBytes)throw new AIError('size','Ответ AI превышает 30 МиБ.');
  const first=new Uint8Array(await blob.slice(0,16).arrayBuffer());
  const binary=(first[0]===137&&first[1]===80&&first[2]===78&&first[3]===71)||(first[0]===255&&first[1]===216)||(first[0]===82&&first[1]===73&&first[2]===70&&first[3]===70);
  let parsed,id='';
  if(binary)parsed={queue:[{kind:'blob',blob}],stats:{candidates:1,returned:0,failed:0,duplicates:0,omitted:0,visited:0}};
  else{
    const text=await blob.text();let value;
    if(/^[\s]*[\[{]/.test(text)||blob.type.toLowerCase().includes('json')){
      try{value=JSON.parse(text);}catch{throw new AIError('json','Ответ Chat01 получен, но JSON повреждён. Повторный POST не выполнялся.');}
      id=safeResponseID(value);
    }else value=text;
    parsed=collectCandidates(value);
  }
  return {...parsed,id,context,results:[],failures:[],links:[],resolvedURLs:new Set(),receivedAt:Date.now()};
}
export async function requestGeneration(prepared,key,{signal,deadline=Date.now()+AI_LIMITS.totalTime,onProgress,onAttempt}={}) {
  const dataURLs=[];let body=null,payload=null,sentAt=null;
  const startedAt=Date.now(),attempt=(phase,extra={})=>onAttempt?.({phase,startedAt,sentAt,...extra});
  try{
    validKey(key);
    onProgress?.('Подготовка сетевого тела…');
    for(const input of prepared.inputs){checkAbort(signal,deadline);dataURLs.push(await blobDataURL(input.blob,{signal,deadline}));}
    checkAbort(signal,deadline);payload=buildRequest(prepared,dataURLs);body=JSON.stringify(payload);
    onProgress?.('Ожидание ответа Chat01…');
    const blob=await fetchLimited(CHAT01.responses,{key,method:'POST',body,signal,deadline,timeout:AI_LIMITS.totalTime,limit:AI_LIMITS.responseBytes,onDispatch(){sentAt=Date.now();attempt('sent');}});
    checkAbort(signal,deadline);
    const packet=await parseResponse(blob,prepared.context);
    // A provider must not turn an echoed API secret into a file-host URL or diagnostic ID.
    const secret=validKey(key);
    if(packet.id.includes(secret))packet.id='';
    packet.queue=packet.queue.filter(candidate=>{
      if(candidate.kind==='url'&&(candidate.value.includes(secret)||candidate.value.includes(encodeURIComponent(secret)))){
        packet.failures.push({code:'unsafe_link',message:'Ссылка содержит реквизиты API и отклонена.',domain:'files.chat01.ai',url:''});return false;
      }return true;
    });
    packet.origin='generation';attempt('received');return packet;
  }catch(error){
    const rejected=error instanceof AIError&&error.code==='http'&&error.httpStatus>=400&&error.httpStatus<500;
    attempt(sentAt===null?'not-sent':rejected?'rejected':'uncertain',{code:error instanceof AIError?error.code:error?.name==='AbortError'?'cancelled':'local',httpStatus:error?.httpStatus||null});
    if(sentAt===null&&(error?.name==='AbortError'||error?.code==='cancelled'))throw new AIError('cancelled','Отправка отменена до сетевого запроса. POST не выполнялся.');
    throw error;
  }finally{dataURLs.length=0;body=null;payload=null;}
}
export async function hashBlob(blob){const digest=await crypto.subtle.digest('SHA-256',await blob.arrayBuffer());return Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');}
const releaseCanvas=canvas=>{if(canvas)canvas.width=canvas.height=1;};
let resultDecodeQueue=Promise.resolve();
async function decodeAIImage(blob,{signal,deadline=Infinity}={}){
  const previous=resultDecodeQueue;let unlock;resultDecodeQueue=new Promise(resolve=>{unlock=resolve;});
  await previous;let decoded;
  try{checkAbort(signal,deadline);decoded=await decodeImage(blob,{maxBytes:AI_LIMITS.resultBytes,maxSide:AI_LIMITS.decodeSide,maxPixels:AI_LIMITS.decodePixels,signal});checkAbort(signal,deadline);return decoded;}
  catch(error){releaseCanvas(decoded?.canvas);throw error;}finally{unlock();}
}
function resultThumbnail(source){
  const canvas=makeCanvas(96,72),ctx=canvas.getContext('2d'),scale=Math.min(96/source.width,72/source.height);
  try{ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';ctx.drawImage(source,(96-source.width*scale)/2,(72-source.height*scale)/2,source.width*scale,source.height*scale);return canvas;}
  catch(error){releaseCanvas(canvas);throw error;}
}
export function packetDecodedPixels(packet){return packet?.results.reduce((sum,item)=>sum+item.width*item.height,0)||0;}
export function trimPacketCanvases(packet,keep=null){
  for(const result of packet?.results||[])if(result!==keep&&result.canvas){releaseCanvas(result.canvas);result.canvas=null;}
}
export function releasePacketResults(packet){
  if(!packet||packet.disposed)return;packet.disposed=true;trimPacketCanvases(packet);
  for(const result of packet.results){releaseCanvas(result.thumbnail);result.thumbnail=null;}
  packet.queue=[];
}
/** Re-decode only a previously fully verified original when selected for viewing.
    Download uses its immutable Blob directly and never calls this function. */
export async function ensureResultCanvas(packet,result,{signal,deadline=Infinity}={}){
  checkAbort(signal,deadline);
  if(packet?.disposed||!packet?.results.includes(result)||!result?.validated)throw new AIError('changed','AI-результат уже закрыт или не прошёл проверку.');
  if(result.canvas)return result.canvas;
  const decoded=await decodeAIImage(result.blob,{signal,deadline});
  try{
    checkAbort(signal,deadline);
    if(packet.disposed||!packet.results.includes(result))throw new AIError('changed','Выбор AI-результата изменился.');
    if(decoded.width!==result.width||decoded.height!==result.height||decoded.mime!==result.mime)throw new AIError('decode','Повторное декодирование не совпало с проверенным оригиналом.');
    trimPacketCanvases(packet,result);result.canvas=decoded.canvas;return result.canvas;
  }catch(error){releaseCanvas(decoded.canvas);throw error;}
}
/** Decode every candidate before counting it as a result; failures never occupy a slot. */
export async function resolvePacket(packet,{signal,deadline=Date.now()+AI_LIMITS.totalTime,onProgress,queue=packet.queue,reservedPixels=0}={}) {
  if(!Number.isSafeInteger(reservedPixels)||reservedPixels<0||reservedPixels>AI_LIMITS.resultDecodedPixels)throw new AIError('decoded_budget','Недопустимый бюджет уже удерживаемых AI-результатов.');
  let total=packet.results.reduce((sum,item)=>sum+item.blob.size,0);
  let decodedPixels=packetDecodedPixels(packet);
  const hashes=new Set(packet.results.map(item=>item.hash));
  const candidates=queue.slice(0,AI_LIMITS.candidates);
  for(let i=0;i<candidates.length;i++){
    const candidate=candidates[i];let link='',decodedCanvas=null,thumbnail=null;
    try{
      checkAbort(signal,deadline);
      if(packet.results.length>=AI_LIMITS.results){packet.stats.omitted++;continue;}
      onProgress?.(`Проверка изображения ${i+1} из ${candidates.length}…`);
      let blob;
      if(candidate.kind==='url'){
        link=validateFileURL(candidate.value);
        if(!packet.links.includes(link))packet.links.push(link);
        blob=await fetchLimited(link,{signal,deadline,timeout:AI_LIMITS.fileTime,limit:AI_LIMITS.resultBytes});
      }else if(candidate.kind==='base64')blob=base64ToBlob(candidate.value);
      else if(candidate.kind==='blob')blob=candidate.blob;
      else throw new AIError('format','Неизвестный формат кандидата.');
      if(!blob || blob.size===0 || blob.size>AI_LIMITS.resultBytes)throw new AIError('size','AI-файл пуст или больше 20 МиБ.');
      const hash=await hashBlob(blob);checkAbort(signal,deadline);
      if(hashes.has(hash)){packet.stats.duplicates++;if(link)packet.resolvedURLs.add(link);continue;}
      if(total+blob.size>AI_LIMITS.resultBytes)throw new AIError('budget','Суммарный размер пригодных вариантов превысил 20 МиБ. Скачайте имеющиеся оригиналы и импортируйте файл отдельно.');
      const info=inspectImage(new Uint8Array(await blob.arrayBuffer())),pixels=info.width*info.height;
      if(decodedPixels+reservedPixels+pixels>AI_LIMITS.resultDecodedPixels)throw new AIError('decoded_budget','Общий лимит AI-оригиналов — 48 млн пикселей (183,1 МиБ RGBA). Прежние результаты сохранены. Скачайте и подтвердите их, закройте ненужную группу и импортируйте этот файл отдельно.');
      const decoded=await decodeAIImage(blob,{signal,deadline});
      decodedCanvas=decoded.canvas;
      checkAbort(signal,deadline);
      if(packet.disposed)throw new AIError('changed','Пакет AI-результатов уже закрыт.');
      thumbnail=resultThumbnail(decoded.canvas);
      // Preserve original bytes; MIME comes from the verified file, not a remote header.
      const original=new Blob([blob],{type:decoded.mime});
      const keepCanvas=!packet.results.some(item=>item.canvas);
      packet.results.push({blob:original,canvas:keepCanvas?decoded.canvas:null,thumbnail,width:decoded.width,height:decoded.height,mime:decoded.mime,hash,sourceURL:link,validated:true,downloadState:'unsaved',applied:false});
      if(!keepCanvas)releaseCanvas(decodedCanvas);
      decodedCanvas=null;thumbnail=null;total+=original.size;decodedPixels+=pixels;hashes.add(hash);if(link)packet.resolvedURLs.add(link);
      packet.failures=packet.failures.filter(item=>!link||item.url!==link);
    }catch(error){
      releaseCanvas(decodedCanvas);releaseCanvas(thumbnail);
      const issue=safeError(error,link?'files.chat01.ai':'');
      packet.failures.push({...issue,url:link,index:i+1});
      if(issue.code==='cancelled'||issue.code==='timeout'&&Date.now()>=deadline)break;
    }
    await pause();
  }
  packet.stats.returned=packet.results.length;packet.stats.failed=packet.failures.length;packet.stats.decodedPixels=decodedPixels;packet.stats.decodedBytes=decodedPixels*4;
  packet.queue=[];return packet;
}
export function packetDiagnostics(packet){
  return JSON.stringify({app:`SHtrih Lite HD ${BUILD_VERSION}`,provider:'Chat01',responseId:packet.id||null,counts:packet.stats,
    errors:packet.failures.map(item=>({code:item.code,httpStatus:item.httpStatus||null,domain:item.domain||null})),
    validFiles:packet.results.map(item=>({width:item.width,height:item.height,mime:item.mime,bytes:item.blob.size})),
    automaticPostRetry:false},null,2);
}
