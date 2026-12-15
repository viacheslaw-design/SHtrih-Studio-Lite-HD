import {automaticFit} from './review.js';
import {alignRetouch,alignmentRegion,strictFrame,expandedMask} from './retouch.js';
import {makeCanvas,cloneCanvas,canvasBlob,fitImage,maskBounds,renderComposite,sanitizeFilename} from './core.js';
import {AI_FRAME_FULL} from './ai-frame-layer.js';
import {CHAT01,AI_LIMITS,AI_MODES,AI_ASPECTS,AIError,safeError,validKey,validateFileURL,
  checkModels,prepareAI,requestGeneration,resolvePacket,packetDiagnostics,
  packetDecodedPixels,ensureResultCanvas,trimPacketCanvases,releasePacketResults} from './ai-protocol.js';

const bytes=value=>value<1048576?`${(value/1024).toFixed(1)} КиБ`:`${(value/1048576).toFixed(2)} МиБ`;
const extension=mime=>mime==='image/jpeg'?'jpg':mime==='image/webp'?'webp':'png';
function element(tag,text='',attrs={}){
  const node=document.createElement(tag);if(text)node.textContent=text;
  for(const [name,value] of Object.entries(attrs)){if(name==='class')node.className=value;else if(name==='value')node.value=value;else node.setAttribute(name,String(value));}
  return node;
}
function append(parent,...children){parent.append(...children);return parent;}
function button(text,id=''){const node=element('button',text,{type:'button'});if(id)node.id=id;return node;}
function field(text,control){return append(element('label','',{class:'ai-field'}),element('span',text),control);}
function select(options,id){const node=element('select','',{id});for(const [value,label]of options)node.append(element('option',label,{value}));return node;}
function releaseCanvas(canvas){if(canvas){canvas.width=1;canvas.height=1;}}
function drawThumbnail(source,w=96,h=72){const canvas=makeCanvas(w,h),ctx=canvas.getContext('2d');const scale=Math.min(w/source.width,h/source.height);ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';ctx.drawImage(source,(w-source.width*scale)/2,(h-source.height*scale)/2,source.width*scale,source.height*scale);return canvas;}

/** The AI interface owns only transient state. It never writes the user's key to storage. */
export function mountAI({root,review,getDocument,getRevision,status=()=>{},commitResult,commitFrame,onFrameAdded=()=>{},download,onSettingsChange,isBusy=()=>false,onMaskTool=()=>{},onResultCount=()=>{},onPreservationChange=()=>{}}){
  const state={busy:false,externalBusy:false,controller:null,timer:null,prepared:null,packet:null,pendingPacket:null,staging:null,jobToken:0,selected:0,attempt:null,uncertainAttempt:null,uncertainContext:null,preservationKey:'',normalAspect:'1:1',lastMode:'generate',
    modelAvailable:null,view:'masked',fit:'contain',split:50,zoom:'fit',alignment:false,frame:null,
    frameKey:'',frameToken:0,frameAbort:null,resultToken:0,autoFit:true,reviewWanted:false,resetSplit:true,applied:false,unmaskedPending:false,localRetouch:true,showMask:false,maskOverride:null,maskVersion:0,stats:null,dialogs:new Set(),disposed:false,key:'',lastFocus:null};
  const inExtension=location.protocol==='chrome-extension:' && Boolean(globalThis.chrome?.runtime?.id);
  const controls={};
  const title=element('h2','AI');
  const connection=element('p','Связь не проверена',{class:'ai-connection',id:'aiConnection','aria-live':'polite'});
  const profile=element('p',`${CHAT01.model} · HIGH`,{class:'ai-profile'});
  const key=element('input','',{id:'aiKey',type:'password',autocomplete:'off',spellcheck:'false',maxlength:'4096','aria-label':'API-ключ Chat01'});
  const showKey=button('Показать','aiShowKey'),removeKey=button('Удалить ключ','aiDeleteKey'),check=button('Проверить связь','aiCheck');
  showKey.setAttribute('aria-pressed','false');
  const keyActions=append(element('div','',{class:'ai-row'}),showKey,removeKey,check);
  const keyNote=element('p','Ключ остаётся только в памяти этой вкладки. Проверка запрашивает каталог моделей и не запускает генерацию.',{class:'ai-note'});
  const mode=select(Object.entries(AI_MODES),'aiMode'),aspect=select(AI_ASPECTS.map(item=>[item,item==='auto'?'Авто':item]),'aiAspect');
  const aspectField=field('Пропорции',aspect),aspectNote=element('p','Авто: формат подбирается по описанию, сюжету и композиции.',{class:'ai-note',id:'aiAspectNote'});
  const retouchMode=select([['local','Локальный фрагмент (рекомендуется)'],['full','Весь холст (исходный режим)']],'aiRetouchMode');retouchMode.value='local';
  const retouchField=field('Область отправки для ретуши',retouchMode);
  const retouchNote=element('p','Пропорции определяются по отправляемому кадру. Маска остаётся в координатах холста; точное соблюдение формы на сервере не гарантируется.',{class:'ai-note'});
  const prompt=element('textarea','',{id:'aiPrompt',rows:'4',maxlength:'11000',placeholder:'Например: сделать обух топора золотым','aria-label':'Промт Chat01',spellcheck:'true'});
  const prepare=button('Выполнить задачу','aiPrepare'),manual=button('Ручной режим','aiManual'),cancel=button('Отменить ожидание','aiCancel');
  prepare.className='primary';cancel.hidden=true;
  const input=element('input','',{type:'file',accept:'image/png,image/jpeg,image/webp',multiple:'',id:'aiImportInput'});input.hidden=true;
  const importButton=button('Импорт AI','aiImport'),linkButton=button('Готовый файл по ссылке','aiLoadLink');
  const activity=element('p','Подготовка и просмотр выполняются локально.',{class:'ai-note',id:'aiActivity','aria-live':'polite'});
  const preservation=element('section','',{id:'aiPreservation','aria-label':'Сохранность AI-оригиналов'}),preservationNote=element('p','',{id:'aiPreservationStatus',class:'ai-note','aria-live':'polite'});
  const downloadAll=button('Скачать оригиналы','aiDownloadOriginals'),confirmAll=button('Файлы получены и проверены','aiConfirmOriginals'),discardAll=button('Отбросить','aiDiscardOriginals');
  append(preservation,preservationNote,append(element('div','',{class:'ai-row'}),downloadAll,confirmAll,discardAll));
  const results=element('section','',{id:'aiResults',class:'ai-results','aria-label':'Результаты'});
  const recovery=element('section','',{id:'aiRecovery',class:'ai-recovery','aria-label':'Восстановление AI-ответа'});
  const advanced=element('details','',{id:'aiAdvanced',class:'ai-advanced'}),task=element('details','',{id:'aiTask',class:'ai-task'});task.open=true;
  const taskSummary=element('summary','Новая задача'),setupKey=button('Настроить подключение','aiSetupKey'),maskReady=element('p','',{id:'aiMaskReady',class:'ai-note','aria-live':'polite'}),chooseMask=button('Выделить область кистью','aiChooseMask');
  const settings=element('div','',{class:'ai-settings-body'}),connect=element('section','',{class:'ai-connect','aria-label':'Подключение Chat01'});setupKey.className='ai-link-button';chooseMask.className='ai-wide';
  const resultBack=button('Вернуться к результатам','aiReturnResults');resultBack.hidden=true;
  append(connect,element('h3','Подключение Chat01'),connection,setupKey);append(advanced,element('summary','Параметры подключения'),settings);
  append(settings,profile,field('API-ключ Chat01',key),keyActions,keyNote,append(element('div','',{class:'ai-row'}),manual,importButton,linkButton));
  append(task,taskSummary,field('Задача',mode),field('Что изменить?',prompt),aspectField,aspectNote,retouchField,retouchNote,maskReady,chooseMask,prepare,resultBack);
  prepare.classList.add('ai-wide');cancel.classList.add('ai-wide');root.classList.add('ai-panel');connect.append(advanced);
  append(root,title,task,activity,results,preservation,recovery,connect,cancel,input);
  if(!inExtension){
    append(root,element('p','Автоматическая интеграция работает из установленного расширения. Распакуйте ZIP, откройте страницу расширений браузера, включите режим разработчика и выберите «Загрузить распакованное расширение». В обычном HTML доступны локальный редактор и ручной режим.',{class:'ai-warning'}));
  }
  const setStatus=(message,type='info')=>{activity.textContent=message;activity.dataset.state=type;status(message,type);};
  const owned=[key,showKey,removeKey,check,mode,aspect,retouchMode,prompt,prepare,manual,importButton,linkButton,chooseMask,setupKey,resultBack];
  function unavailable(node,disabled,reason=''){node.disabled=disabled;node.title=disabled?reason:'';}
  function updateBusy(){
    const busy=state.busy||state.unmaskedPending||state.externalBusy||isBusy()||review.editing;
    for(const node of owned)unavailable(node,busy,'Дождитесь завершения текущей операции.');
    const masked=mode.value==='mask';
    retouchField.hidden=retouchNote.hidden=!masked;aspectField.hidden=false;
    if(masked&&aspect.value!=='auto')aspect.value='auto';
    unavailable(aspect,busy||masked,masked?'Для точной ретуши доступно только «Авто»: формат задаётся геометрией исходного кадра.':'Дождитесь завершения текущей операции.');
    const aspectHints={generate:'Авто: формат подбирается по описанию, сюжету и композиции; холст редактора не ограничивает результат.',sketch:'Авто: сохраняются пропорции, композиция и перспектива первого целевого эскиза; остальные изображения — референсы.',edit:'Авто: сохраняются пропорции, границы и ракурс целевого фото.',merge:'Авто: формат цельного кадра выбирается по композиции и описанию, а не по одному случайному референсу.',mask:'Авто: используется геометрия отправляемого исходного кадра. Ручные форматы для точной ретуши недоступны.'};
    aspectNote.textContent=aspectHints[mode.value]||aspectHints.generate;
    if(!inExtension){unavailable(check,true,'Установите расширение для прямого доступа к Chat01.');unavailable(linkButton,true,'Загрузка файлов доступна из страницы расширения.');}
    const documentModel=getDocument(),layer=documentModel.layers.find(l=>l.id===documentModel.activeId);
    const bounds=masked&&layer?.mask?maskBounds(layer.mask,documentModel.width,documentModel.height):null;
    maskReady.hidden=chooseMask.hidden=!masked;maskReady.textContent=masked?(layer?.locked?'Снимите замок с целевого слоя.':!layer?.visible?'Покажите целевой слой.':!layer?.aiSend?'Включите AI для целевого слоя.':!layer?.raster?'Выберите слой с изображением.':bounds?'Область ретуши выделена.':'Закрасьте нужную область на холсте.') : '';
    maskReady.dataset.state=bounds&&layer?.visible&&!layer?.locked&&layer?.aiSend?'success':'info';chooseMask.textContent=bounds?'Изменить область ретуши':'Выделить область кистью';
    if(masked&&(!bounds||!layer?.visible||layer?.locked||!layer?.raster||!layer?.aiSend))unavailable(prepare,true,maskReady.textContent);
    if(masked&&(!layer?.visible||layer?.locked||!layer?.raster))unavailable(chooseMask,true,maskReady.textContent);
    prompt.placeholder=masked?'Например: сделать обух топора золотым':mode.value==='generate'?'Опишите изображение, которое хотите создать.':mode.value==='merge'?'Опишите, как объединить фотографии.':'Опишите желаемое изменение.';
    prepare.textContent=masked?'Выполнить ретушь':mode.value==='generate'?'Создать изображение':mode.value==='merge'?'Объединить фотографии':'Выполнить редактирование';
    setupKey.hidden=Boolean(state.key.trim());resultBack.hidden=!state.packet?.results.length;
    cancel.hidden=!state.busy;cancel.disabled=!state.controller;
    root.setAttribute('aria-busy',String(state.busy));
    refreshApplyButtons();renderPreservation();
    if(controls.retry?.isConnected){const packet=state.pendingPacket||state.packet,pending=packet?.links.some(url=>!packet.resolvedURLs.has(url));unavailable(controls.retry,busy||!pending||!inExtension,!pending?'Нет недоступных разрешённых ссылок.':'Дождитесь завершения операции или установите расширение.');}
    if(controls.acceptPending?.isConnected)unavailable(controls.acceptPending,busy,'Завершите текущую операцию.');
  }
  function handleError(error){if(state.disposed)return;const issue=safeError(error);setStatus(issue.message,'error');}
  function listen(node,event,fn){node.addEventListener(event,ev=>{try{Promise.resolve(fn(ev)).catch(handleError);}catch(error){handleError(error);}});}
  async function runJob(label,fn,{network=false}={}){
    if(state.disposed)throw new AIError('closed','Вкладка редактора уже закрыта.');
    if(state.busy||state.externalBusy||isBusy())throw new AIError('busy','Завершите текущую операцию перед следующей AI-командой.');
    if(network&&!inExtension)throw new AIError('extension','Для прямой интеграции откройте редактор значком установленного расширения.');
    state.busy=true;state.controller=new AbortController();const controller=state.controller,token=++state.jobToken,started=Date.now();let stage=label;
    const isCurrent=()=>!state.disposed&&state.jobToken===token;
    const progress=message=>{if(isCurrent()){stage=message;activity.textContent=message;}};
    updateBusy();setStatus(label);
    state.timer=setInterval(()=>{activity.textContent=`${stage} ${Math.floor((Date.now()-started)/1000)} с${network?' · Отмена ожидания не гарантирует остановку генерации и возврат оплаты.':''}`;},1000);
    try{return await fn({signal:controller.signal,deadline:started+AI_LIMITS.totalTime,onProgress:progress,isCurrent});}
    finally{if(isCurrent()){clearInterval(state.timer);state.timer=null;state.controller=null;state.busy=false;updateBusy();}}
  }
  function destroyContext(context){
    if(!context||state.prepared?.context===context||state.packet?.context===context||state.pendingPacket?.context===context||state.staging?.context===context||state.uncertainContext===context)return;
    releaseCanvas(context.source);context.source=null;context.mask=null;
  }
  function invalidateFrame(){review.suspend();state.frameToken++;state.frameAbort?.abort();state.frameAbort=null;releaseCanvas(state.frame);state.frame=null;state.frameKey='';state.stats=null;}
  function setPrepared(prepared){const old=state.prepared;state.prepared=prepared;destroyContext(old?.context);}
  function setPacket(packet){
    const old=state.packet;review.clear();state.packet=packet;state.selected=0;state.alignment=false;state.view='masked';state.autoFit=true;state.fit='contain';state.split=0;state.showMask=false;state.maskOverride=null;state.maskVersion++;state.resultToken++;state.reviewWanted=Boolean(packet);state.resetSplit=true;state.applied=false;invalidateFrame();onResultCount(0);
    // Detached buttons capture their original Blob; do not retain those controls
    // after a group is explicitly closed or successfully replaced.
    for(const key of Object.keys(controls))delete controls[key];
    results.replaceChildren();results.hidden=true;recovery.replaceChildren();recovery.hidden=true;task.open=true;resultBack.hidden=true;
    if(old&&old!==packet){releasePacketResults(old);destroyContext(old.context);}renderPreservation();
  }
  const packets=()=>[...new Set([state.packet,state.pendingPacket,state.staging].filter(packet=>packet&&!packet.disposed))];
  const originals=()=>packets().flatMap(packet=>packet.results);
  const unsaved=packet=>Boolean(packet?.results.some(result=>result.downloadState!=='confirmed'));
  const pendingRecovery=packet=>Boolean(packet&&!packet.recoveryDiscarded&&(packet.links.some(url=>!packet.resolvedURLs.has(url))||!packet.results.length&&(packet.failures.length||packet.id||packet.origin==='generation')));
  function getPreservationState(){
    const files=originals(),unconfirmed=files.filter(result=>result.downloadState!=='confirmed');
    return {hasUnsavedResults:unconfirmed.length>0,hasPendingRecovery:Boolean(packets().some(pendingRecovery)||state.uncertainAttempt||state.attempt?.phase==='sent'),
      originalCount:files.length,unsavedCount:unconfirmed.length,initiatedCount:unconfirmed.filter(result=>result.downloadState==='initiated').length,
      decodedPixels:packets().reduce((sum,packet)=>sum+packetDecodedPixels(packet),0),
      retainedDecodedBytes:files.reduce((sum,result)=>sum+(result.canvas?result.width*result.height*4:0)+(result.thumbnail?96*72*4:0),0)};
  }
  function renderPreservation(){
    const info=getPreservationState(),busy=state.busy||state.externalBusy||isBusy()||review.editing;
    preservation.hidden=!info.originalCount&&!info.hasPendingRecovery;
    preservationNote.textContent=[info.originalCount?`AI-оригиналы: ${info.unsavedCount} без подтверждения сохранения из ${info.originalCount}. ${info.initiatedCount?'Скачивание начато; запись файла не подтверждена.':''}`:'',info.hasPendingRecovery?'Есть ожидающее восстановления AI-задание или файл.':'',
      'Эти данные только в памяти вкладки: проект и черновик их не содержат; после аварии они не восстанавливаются.'].filter(Boolean).join(' ');
    unavailable(downloadAll,busy||!info.originalCount,'Нет готовых оригиналов или выполняется операция.');
    unavailable(confirmAll,busy||!info.unsavedCount||info.initiatedCount!==info.unsavedCount,'Сначала скачайте и проверьте все неподтверждённые оригиналы.');
    unavailable(discardAll,busy,'Завершите текущую операцию.');
    const key=JSON.stringify(info);if(key!==state.preservationKey){state.preservationKey=key;onPreservationChange(info);}
  }
  async function downloadOriginal(result,index){
    try{
      const receipt=download(result.blob,`SHtrih_AI_${index+1}_${result.width}x${result.height}.${extension(result.mime)}`);
      const outcome=receipt?.then?await receipt:receipt;
      if(outcome===false||outcome?.status==='cancelled')throw new Error('Download not started');
      if(result.downloadState!=='confirmed')result.downloadState='initiated';renderPreservation();
      setStatus('Скачивание оригинала инициировано. Проверьте файл; затем подтвердите получение.');
    }catch{throw new AIError('download','Скачивание не удалось начать. AI-оригинал остаётся неподтверждённым и доступным в этой вкладке.');}
  }
  function dropPending(){const old=state.pendingPacket;state.pendingPacket=null;if(old){releasePacketResults(old);destroyContext(old.context);}renderPreservation();}
  function reservePendingSlot(){
    if(!state.pendingPacket)return true;
    if((unsaved(state.pendingPacket)||pendingRecovery(state.pendingPacket))&&!confirm('В памяти есть ещё одна группа AI-оригиналов или данные восстановления. Отбросить эту ожидающую группу, чтобы загрузить новую? Скачайте нужные оригиналы перед отказом от них.'))return false;
    dropPending();renderRecovery();return true;
  }
  function mayReplaceCurrent(){return !state.packet||!unsaved(state.packet)&&!pendingRecovery(state.packet)||confirm('Новый AI-ответ полностью проверен. Отбросить прежние неподтверждённые AI-оригиналы и данные восстановления? «Отмена» сохранит обе группы; кнопка «Скачать оригиналы» доступна для каждой.');}
  function retainPending(packet){state.pendingPacket=packet;trimPacketCanvases(packet);renderRecovery();renderPreservation();}
  async function acceptIncoming(packet,opts){
    if(!opts.isCurrent()||state.disposed){releasePacketResults(packet);return false;}
    if(opts.signal?.aborted){
      if(packet.results.length||packet.links.length||packet.id||packet.origin==='generation')retainPending(packet);else releasePacketResults(packet);
      setStatus('Операция отменена. Прежние AI-результаты и выбор сохранены.','warning');return false;
    }
    if(!packet.results.length){
      if(packet.links.length||packet.id||packet.origin==='generation')retainPending(packet);else releasePacketResults(packet);
      setStatus(packet.failures[0]?.message||'Ни один новый файл не прошёл проверку. Прежние AI-результаты сохранены.','error');return false;
    }
    if(!mayReplaceCurrent()){retainPending(packet);setStatus('Новый ответ проверен и ожидает выбора. Прежние оригиналы сохранены.','warning');return false;}
    if(!opts.isCurrent()||opts.signal?.aborted){releasePacketResults(packet);return false;}
    if(state.pendingPacket===packet)state.pendingPacket=null;
    setPacket(packet);await renderResults();renderRecovery();reportPacket();return true;
  }
  async function receivePacket(packet,opts){
    if(!opts.isCurrent()){releasePacketResults(packet);destroyContext(packet.context);return false;}
    state.staging=packet;
    try{
      const reservedPixels=packets().filter(item=>item!==packet).reduce((sum,item)=>sum+packetDecodedPixels(item),0);
      await resolvePacket(packet,{...opts,reservedPixels});return await acceptIncoming(packet,opts);
    }finally{
      if(state.staging===packet)state.staging=null;
      if(state.packet!==packet&&state.pendingPacket!==packet)releasePacketResults(packet);
      destroyContext(packet.context);
    }
  }
  function createDialog(heading){
    const dialog=element('dialog','',{class:'ai-dialog','aria-label':heading});
    const opener=document.activeElement,urls=[];
    const headingNode=element('h2',heading),body=element('div','',{class:'ai-dialog-body'}),footer=element('div','',{class:'ai-dialog-actions'});
    append(dialog,headingNode,body,footer);document.body.append(dialog);state.dialogs.add(dialog);
    const destroy=()=>{for(const url of urls)URL.revokeObjectURL(url);state.dialogs.delete(dialog);dialog.remove();if(opener?.isConnected)opener.focus();};
    dialog.addEventListener('close',destroy,{once:true});dialog.showModal();
    return {dialog,body,footer,url:blob=>{const url=URL.createObjectURL(blob);urls.push(url);return url;},close:()=>dialog.close()};
  }
  async function copyText(text,fallback){
    try{await navigator.clipboard.writeText(text);setStatus('Текст скопирован.');}
    catch{if(fallback){fallback.focus();fallback.select();setStatus('Не удалось обратиться к буферу. Текст выделен: нажмите Ctrl+C.');}else{
      const modal=createDialog('Копирование');const area=element('textarea','',{rows:10,readonly:''});area.value=text;modal.body.append(area);const close=button('Закрыть');listen(close,'click',modal.close);modal.footer.append(close);area.focus();area.select();
    }}
  }
  async function persistSettings(){
    const settings=getDocument().settings;
    const storedAspect=mode.value==='mask'?(state.normalAspect||settings.aspect||'1:1'):aspect.value;
    const patch={mode:mode.value,aspect:storedAspect,prompt:prompt.value};
    if(Object.keys(patch).some(name=>patch[name]!==settings[name])){if(await onSettingsChange(patch)===false)throw new AIError('busy','Не удалось сохранить параметры задачи. Завершите текущую операцию.');}
  }
  listen(key,'input',()=>{state.key=key.value;state.modelAvailable=null;connection.textContent=state.key.trim()?'Ключ введён · связь не проверена':'Связь не проверена';updateBusy();});
  listen(showKey,'click',()=>{const shown=key.type==='password';key.type=shown?'text':'password';showKey.textContent=shown?'Скрыть':'Показать';showKey.setAttribute('aria-pressed',String(shown));});
  listen(removeKey,'click',()=>{key.value='';state.key='';state.modelAvailable=null;key.type='password';showKey.textContent='Показать';showKey.setAttribute('aria-pressed','false');connection.textContent='Ключ удалён из памяти вкладки';updateBusy();});
  listen(check,'click',async()=>{
    const currentKey=validKey(state.key);
    await runJob('Проверка каталога моделей…',async({signal})=>{
      try{const answer=await checkModels(currentKey,{signal});state.modelAvailable=answer.found;
        connection.textContent=answer.found?`Подключён · ${CHAT01.model} найден`:`В каталоге нет ${CHAT01.model}`;
        setStatus(answer.found?'Каталог доступен. Доступность и оплата генерации этим не проверяются.':'Профиль не найден. Проверьте доступность модели в Chat01; платная отправка заблокирована.',answer.found?'success':'error');
      }catch(error){state.modelAvailable=null;connection.textContent='Проверка связи не прошла';throw error;}
    },{network:true});
  });
  const taskActionLabels={generate:'Создать изображение',sketch:'Создать изображение по эскизу',edit:'Редактировать фото',mask:'Выполнить ретушь',merge:'Объединить фотографии'};
  function updateTaskAction(){prepare.textContent=taskActionLabels[mode.value]||'Выполнить задачу';}
  updateTaskAction();
  listen(mode,'change',async()=>{
    const previous=state.lastMode||getDocument().settings.mode||'generate';
    state.lastMode=mode.value;
    if(mode.value==='mask'){if(previous!=='mask')state.normalAspect=aspect.value==='auto'?(getDocument().settings.aspect||'1:1'):aspect.value;aspect.value='auto';}
    else if(previous==='mask')aspect.value=state.normalAspect||getDocument().settings.aspect||'1:1';
    updateBusy();updateTaskAction();await persistSettings();updateBusy();updateTaskAction();
  });
  listen(aspect,'change',async()=>{
    if(mode.value==='mask'){aspect.value='auto';updateBusy();return;}
    state.normalAspect=aspect.value;await persistSettings();updateBusy();updateTaskAction();
  });
  listen(setupKey,'click',()=>{if(pauseReview()){advanced.open=true;key.focus();}});listen(chooseMask,'click',onMaskTool);
  listen(taskSummary,'click',e=>{if(!task.open&&!pauseReview()){e.preventDefault();setStatus('Сначала завершите или отмените уточнение маски.','warning');}});
  listen(resultBack,'click',()=>{task.open=false;resumeReview(true);});
  listen(retouchMode,'change',()=>{state.localRetouch=retouchMode.value==='local';});
  listen(prompt,'change',persistSettings);
  listen(cancel,'click',()=>{state.controller?.abort();activity.textContent='Отмена ожидания…';});
  listen(downloadAll,'click',()=>runJob('Скачивание AI-оригиналов…',async({signal})=>{
    const files=originals();for(let i=0;i<files.length;i++){signal.throwIfAborted();await downloadOriginal(files[i],i);}
    setStatus('Скачивание оригиналов инициировано. Браузер может запросить разрешение на несколько файлов. Проверьте каждый файл и подтвердите получение.');
  }));
  listen(confirmAll,'click',()=>{
    const files=originals().filter(result=>result.downloadState!=='confirmed');
    if(!files.length||files.some(result=>result.downloadState!=='initiated'))return;
    if(!confirm(`Вы проверили получение и открытие всех ${files.length} AI-оригиналов? Подтверждайте только после проверки файлов на диске. Начало скачивания само по себе не подтверждает запись.`))return;
    for(const result of files)result.downloadState='confirmed';renderPreservation();setStatus('Получение AI-оригиналов подтверждено вами.');
  });
  listen(discardAll,'click',()=>{
    if(state.busy||review.editing||!confirm('Отбросить все временные AI-оригиналы и данные восстановления? Они будут удалены из памяти вкладки; проект и черновик их не содержат. Исход предыдущей серверной задачи и оплата от этого не меняются.'))return;
    dropPending();setPacket(null);setPrepared(null);const context=state.uncertainContext;state.uncertainContext=null;destroyContext(context);state.uncertainAttempt=null;state.attempt=null;renderRecovery();renderPreservation();setStatus('Временные AI-результаты и данные восстановления отброшены.');
  });

  async function showPreparation(manualMode=false){
    await persistSettings();
    const prepared=await runJob('Подготовка изображений…',opts=>prepareAI(getDocument(),getRevision(),{...opts,localRetouch:state.localRetouch}));
    if(state.disposed){destroyContext(prepared.context);return;}
    setPrepared(prepared);setStatus('Запрос подготовлен локально. Сетевых обращений не было.');
    const modal=createDialog(manualMode?'Ручной режим Chat01':'Проверка перед платной отправкой');
    const summary=element('div','',{class:'ai-prepared-summary'});
    const targetFrame=prepared.inputs.find(item=>item.isTarget);
    const frameSize=prepared.mode==='mask'?`${prepared.context.w} × ${prepared.context.h} px`:targetFrame?`${targetFrame.frameWidth} × ${targetFrame.frameHeight} px`:'';
    const regionSize=prepared.mode==='mask'&&prepared.context.region?` · отправляемый фрагмент ${prepared.context.region.width} × ${prepared.context.region.height} px`:'';
    const aspectSummary=`Пропорции: ${prepared.aspect==='auto'?'Авто':prepared.aspect}${['edit','sketch','mask'].includes(prepared.mode)&&frameSize?` · целевой кадр ${frameSize}${regionSize}`:''}`;
    append(summary,element('strong',AI_MODES[prepared.mode]),element('p',prompt.value),element('p',`${prepared.inputs.length} изображений · ${aspectSummary} · высокое качество · ${bytes(prepared.totalBytes)}`,{class:'ai-note'}));modal.body.append(summary);
    if(prepared.inputs.length){const strip=element('div','',{class:'ai-send-strip','aria-label':'Изображения для отправки'});for(let i=0;i<prepared.inputs.length;i++){const item=prepared.inputs[i];strip.append(element('img','',{src:modal.url(item.blob),alt:`${i+1}. ${item.name}${item.isTarget?' — цель':''}`,title:`${i+1}. ${item.name}`}));}summary.append(strip);}
    const details=element('details','',{class:'ai-advanced'});details.open=manualMode||advanced.open;append(details,element('summary','Что будет отправлено (текст и входные изображения)'));modal.body.append(details);
    append(details,element('p',`${AI_MODES[prepared.mode]} · ${aspectSummary} · HIGH · ${CHAT01.model}`,{class:'ai-profile'}));
    if(prepared.context.mask){const r=prepared.context.region;details.append(element('p',`Ретушь: ${prepared.context.localRegion?'локальный фрагмент':'полный холст'} ${r.width} × ${r.height}, X=${r.x}, Y=${r.y}. Возврат строго в эту область. Геометрия и исходник проекта не меняются. Приблизительная текстовая карта помогает модели, но не заменяет серверную маску.`,{class:'ai-note'}));}
    const text=element('textarea','',{rows:'9',readonly:'','aria-label':'Окончательная команда Chat01',id:'aiPreparedPrompt'});text.value=prepared.prompt;details.append(text);
    const grid=element('div','',{class:'ai-input-grid'});
    for(let i=0;i<prepared.inputs.length;i++){
      const item=prepared.inputs[i],card=element('div','',{class:'ai-input-card'});
      const image=element('img','',{src:modal.url(item.blob),alt:`Вход ${i+1}: ${item.name}`,loading:'lazy'});
      append(card,image,element('strong',`№${i+1} · @Слой${item.layerIndex}${item.isTarget?' · ЦЕЛЬ':''}`),element('span',item.name),
        element('span',`Исходник: ${item.sourceWidth} × ${item.sourceHeight}; кадр: ${item.frameWidth} × ${item.frameHeight}`),
        element('span',`Отправка: ${item.width} × ${item.height} · ${item.mime.replace('image/','').toUpperCase()} · ${bytes(item.blob.size)}`));
      const save=button(`Скачать вход ${i+1}`);listen(save,'click',()=>download(item.blob,`SHtrih_input_${i+1}.${extension(item.mime)}`));card.append(save);grid.append(card);
    }
    if(!prepared.inputs.length)grid.append(element('p','Создание с нуля: в запросе будет только текст. Изображения слоёв не отправляются.'));
    details.append(grid);
    append(details,element('p',`Входов: ${prepared.inputs.length} / 8. Объём: ${bytes(prepared.totalBytes)}. Пикселей: ${prepared.totalPixels.toLocaleString('ru-RU')}.`),
      element('p','Оригиналы и холст проекта не изменены. Фактическое разрешение результата определяется ответом Chat01; масштабирование не является нативным 4K.',{class:'ai-note'}));
    if(state.packet?.results.length)modal.body.append(element('p','Прежние варианты сохраняются до полной проверки нового ответа. Замена неподтверждённых оригиналов потребует отдельного согласия; при отказе обе группы останутся доступны для скачивания.',{class:'ai-note'}));
    const copy=button('Скопировать команду'),close=button('Отмена');listen(copy,'click',()=>copyText(prepared.prompt,text));listen(close,'click',modal.close);details.append(copy);modal.footer.append(close);
    if(manualMode){
      const website=element('a','Открыть Chat01',{href:CHAT01.site,target:'_blank',rel:'noopener noreferrer',class:'button primary'});modal.footer.append(website);
      modal.body.append(element('p','Скачайте входы в указанном порядке, вставьте команду на сайте. Затем вернитесь и нажмите «Импорт AI». Снимок цели и маски сохранён в памяти этой вкладки. POST из редактора не выполняется.',{class:'ai-note'}));
    }else{
      const send=button('Отправить в Chat01','aiConfirmSend');send.className='primary';
      if(!inExtension)unavailable(send,true,'Установите расширение перед автоматической отправкой.');
      else if(!state.key.trim())unavailable(send,true,'Сначала введите свой API-ключ.');
      else if(state.modelAvailable===false)unavailable(send,true,'Модель не найдена в каталоге.');
      append(modal.body,element('p','Подтверждение передаст текст и подготовленные входы в Chat01 и может списать оплату. Один клик создаёт один запрос. Остановка ожидания не гарантирует отмену на сервере.',{class:'ai-warning'}));
      if(state.uncertainAttempt)modal.body.append(element('p',`Исход предыдущей отправки от ${new Date(state.uncertainAttempt.sentAt).toLocaleString('ru-RU')} неизвестен. Она могла выполниться на сервере. Новый запрос может повторно списать оплату. Сначала проверьте результат в Chat01 или используйте готовую ссылку; автоматического повтора и подтверждённой серверной идемпотентности нет.`,{class:'ai-warning',id:'aiPreviousAttemptWarning'}));
      listen(send,'click',async()=>{
        if(prepared.consumed||state.busy)return;
        if(prepared!==state.prepared||getRevision()!==prepared.context.revision)throw new AIError('stale','Проект изменился после подготовки. Закройте диалог и подготовьте запрос заново.');
        const currentKey=validKey(state.key);if(!reservePendingSlot())return;
        if(state.uncertainAttempt){
          if(!confirm('Исход предыдущей отправки неизвестен: задача могла выполниться, а оплата — списаться. Начать новый платный запрос и отказаться от снимка восстановления предыдущей попытки? Новый запрос может списать оплату повторно. Сначала можно проверить результат на сайте Chat01.'))return;
          const oldContext=state.uncertainContext;state.uncertainContext=null;state.uncertainAttempt=null;destroyContext(oldContext);
        }
        prepared.consumed=true;send.disabled=true;modal.close();
        await runJob('Подготовка отправки Chat01…',async opts=>{
          const packet=await requestGeneration(prepared,currentKey,{...opts,onAttempt:attempt=>{
            if(!opts.isCurrent())return;state.attempt=attempt;if(attempt.phase==='uncertain'){state.uncertainAttempt=attempt;state.uncertainContext=prepared.context;renderRecovery();}renderPreservation();
          }});
          await receivePacket(packet,opts);
        },{network:true});
      });modal.footer.append(send);
    }
  }
  listen(prepare,'click',()=>{if(!state.key.trim()&&inExtension){advanced.open=true;key.focus();setStatus('Введите API-ключ для отправки. Ручной режим доступен в дополнительных настройках.','warning');return;}return showPreparation(false);});listen(manual,'click',()=>showPreparation(true));

  function reportPacket(){
    const packet=state.packet;if(!packet)return;
    if(packet.results.length)setStatus(`Готово: ${packet.results.length} ${packet.results.length===1?'вариант':'варианта'}. Посмотрите результат на холсте и примените его.`,'success');
    else if(packet.links.length)setStatus('Ответ получен, файл недоступен. Ссылка и снимок сохранены в памяти. Повторное скачивание не создаёт генерацию.','error');
    else setStatus('Ответ получен, пригодных изображений не найдено. Проверьте диагностику или импортируйте полученный файл вручную.','error');
  }
  function makeFilePacket(queue,context){return {queue,context,id:'',stats:{candidates:queue.length,returned:0,failed:0,duplicates:0,omitted:0,visited:0},results:[],failures:[],links:[],resolvedURLs:new Set(),receivedAt:Date.now()};}
  function importContext(){return state.prepared?.context||state.packet?.context||{revision:getRevision(),targetId:null,w:getDocument().width,h:getDocument().height,mode:'generate',source:null,mask:null,feather:0};}
  listen(importButton,'click',()=>input.click());
  listen(input,'change',async()=>{
    const files=Array.from(input.files||[]);input.value='';if(!files.length)return;
    if(files.length>8)throw new AIError('inputs','За один импорт AI допускается до восьми файлов-кандидатов и до четырёх пригодных вариантов.');
    if(files.some(file=>file.size>AI_LIMITS.resultBytes))throw new AIError('size','Каждый импортируемый AI-файл должен укладываться в 20 МиБ.');
    if(!reservePendingSlot())return;
    await runJob('Проверка импортированных AI-файлов…',async opts=>{
      const context=importContext(),packet=makeFilePacket(files.map(blob=>({kind:'blob',blob})),context);
      await receivePacket(packet,opts);
    });
  });
  listen(linkButton,'click',()=>{
    const modal=createDialog('Загрузить готовый AI-файл');
    const url=element('input','',{type:'url',maxlength:String(AI_LIMITS.urlLength),placeholder:'https://files.chat01.ai/…',id:'aiReadyURL',autocomplete:'off',spellcheck:'false'});
    append(modal.body,field('Ссылка на готовый файл',url),element('p','Выполняется только GET к files.chat01.ai. API-ключ и новая генерация не нужны. Ссылка остаётся в памяти вкладки; не включается в проект и диагностику.',{class:'ai-note'}));
    const load=button('Загрузить файл','aiFetchReady'),close=button('Отмена');load.className='primary';
    listen(load,'click',async()=>{
      const safe=validateFileURL(url.value);if(state.busy||!reservePendingSlot())return;load.disabled=true;modal.close();
      await runJob('Загрузка готового файла…',async opts=>{const packet=makeFilePacket([{kind:'url',value:safe}],importContext());await receivePacket(packet,opts);},{network:true});
    });listen(close,'click',modal.close);append(modal.footer,load,close);url.focus();
  });

  async function getFrame(masked=true){
    const jobSignal=state.controller?.signal;jobSignal?.throwIfAborted();
    const packet=state.packet,result=packet?.results[state.selected];if(!result)return null;
    const context=packet.context;
    const signature=`${result.hash}:${state.fit}:${Boolean(masked&&context?.mask)}:${state.maskVersion}`;
    if(state.frame&&state.frameKey===signature)return state.frame;
    state.frameAbort?.abort();const local=new AbortController();state.frameAbort=local;
    const signal=jobSignal?AbortSignal.any([jobSignal,local.signal]):local.signal;
    const token=++state.frameToken;
    let canvas,stats=null;
    try{
    const source=await ensureResultCanvas(packet,result,{signal});
    if(context?.source){
      if(context.mask){if(masked){const built=await strictFrame(source,context,state.fit,state.maskOverride||context.mask,{signal});canvas=built.canvas;stats=built.stats;}else canvas=alignRetouch(source,context,state.fit);}
      else canvas=fitImage(source,context.w,context.h,state.fit);
    }else{
      const factor=Math.min(1,4096/result.width,4096/result.height,Math.sqrt(16777216/(result.width*result.height)));
      canvas=fitImage(source,Math.max(1,Math.floor(result.width*factor)),Math.max(1,Math.floor(result.height*factor)),'stretch');
    }
    signal?.throwIfAborted();
    }catch(error){releaseCanvas(canvas);throw error;}finally{if(state.frameAbort===local)state.frameAbort=null;}
    if(token!==state.frameToken){releaseCanvas(canvas);return null;}
    review.suspend();releaseCanvas(state.frame);state.frame=canvas;state.frameKey=signature;state.stats=stats;return canvas;
  }
  function staleContext(){const context=state.packet?.context;return Boolean(context&&context.targetId&&(context.revision!==getRevision()||getDocument().activeId!==context.targetId||!getDocument().layers.some(layer=>layer.id===context.targetId)));}
  function pauseReview(){if(!review.hide())return false;state.reviewWanted=false;refreshApplyButtons();return true;}
  function resumeReview(force=false){
    if(!state.packet?.results.length||!force&&(task.open||state.applied)||review.editing)return false;
    state.reviewWanted=true;task.open=false;Promise.resolve(renderResults()).catch(handleError);return true;
  }
  async function renderResults(){
    const focused=document.activeElement,focusID=results.contains(focused)?focused.id:'';
    const token=++state.resultToken;results.replaceChildren();const packet=state.packet;
    if(!packet?.results.length){results.hidden=true;onResultCount(0);return;}results.hidden=false;onResultCount(packet.results.length);resultBack.hidden=false;
    if(state.reviewWanted)task.open=false;
    if(state.selected>=packet.results.length)state.selected=0;
    const result=packet.results[state.selected],context=packet.context;
    state.applied=Boolean(result.applied);
    if(state.autoFit)state.fit=automaticFit(context,result);
    append(results,element('h3','Результаты'),element('p',state.applied?'Результат применён':`${packet.results.length} из 4 · выберите вариант`,{class:'ai-note'}));
    const thumbs=element('div','',{class:'ai-variants',role:'group','aria-label':'Выбор AI-варианта'});controls.variants=[];
    for(let i=0;i<packet.results.length;i++){
      const item=packet.results[i],choice=button(`Вариант ${i+1}`,`aiVariant${i+1}`);choice.className='ai-variant';choice.setAttribute('aria-pressed',String(i===state.selected));choice.prepend(drawThumbnail(item.thumbnail||item.canvas));controls.variants.push(choice);
      listen(choice,'click',async()=>{if(state.busy||review.editing)return;if(i!==state.selected){state.selected=i;state.applied=false;state.alignment=false;state.resetSplit=true;invalidateFrame();}state.reviewWanted=true;await renderResults();});thumbs.append(choice);
    }
    results.append(thumbs);
    controls.view=null;
    if(context?.mask){
      const view=select([['masked','Строгий результат'],['original','AI до маски']],'aiResultView');view.value=state.view;controls.view=view;
      listen(view,'change',async()=>{if(state.busy||state.unmaskedPending||review.editing)return;state.view=view.value;state.resetSplit=true;state.reviewWanted=true;invalidateFrame();await renderResults();});
      const modeField=field('Какой кадр добавить?',view);modeField.classList.add('ai-result-mode');results.append(modeField);
    }
    const notice=element('p','',{id:'aiResultNotice',class:'ai-warning','aria-live':'polite'});controls.notice=notice;results.append(notice);
    const show=button('Показать на холсте','aiShowOnCanvas');controls.show=show;show.className='ai-wide';listen(show,'click',()=>resumeReview(state.applied));results.append(show);
    const replace=button('Применить с сохранением исходника','aiReplace'),add=button('Сохранить отдельным слоем','aiAdd');
    if(context?.targetId)replace.className='primary ai-wide';else{add.className='primary ai-wide';replace.className='ai-wide';}if(context?.targetId)add.className='ai-wide';
    controls.replace=replace;controls.add=add;
    listen(replace,'click',()=>applyResult(true));listen(add,'click',()=>applyResult(false));append(results,context?.targetId?replace:add,context?.targetId?add:replace);
    const unmasked=button('Добавить AI в новый слой','aiAddUnmasked');unmasked.className='primary ai-wide';controls.unmasked=unmasked;
    const unmaskedHint=element('p','Добавится кадр до маски. Исходные слои останутся без изменений',{id:'aiUnmaskedHint',class:'ai-note'});
    const transparency=element('p','Непрозрачные части нового слоя перекроют нижние, а прозрачные позволят их видеть. Композиция может отличаться от изолированного предпросмотра.',{id:'aiUnmaskedTransparency',class:'ai-note'});
    controls.unmaskedHint=unmaskedHint;controls.transparency=transparency;unmasked.setAttribute('aria-describedby','aiUnmaskedHint aiUnmaskedTransparency aiResultNotice');
    listen(unmasked,'click',event=>{if(event.detail>1)return;return addUnmaskedFrame(unmasked);});append(results,unmasked,unmaskedHint,transparency);
    if(context?.mask){const editMask=button('Уточнить область ретуши','aiRefineMask');editMask.className='ai-wide';controls.refine=editMask;listen(editMask,'click',()=>openMaskEditor());results.append(editMask);}else controls.refine=null;
    const finish=button('Закрыть результат','aiCloseResults');finish.className='ai-wide';controls.close=finish;listen(finish,'click',()=>{
      if(review.editing||state.busy)return;if((unsaved(state.packet)||pendingRecovery(state.packet))&&!confirm('Отбросить эту группу AI-результатов? Неподтверждённые оригиналы и её данные восстановления будут удалены из памяти вкладки. Скачайте и проверьте нужные файлы перед закрытием.'))return;
      setPacket(null);renderRecovery();setStatus('Временные AI-результаты закрыты.');
    });
    const downloads=element('details','',{class:'ai-advanced',id:'aiDownloadMenu'});append(downloads,element('summary','Скачать…'));
    const original=button('AI-оригинал','aiDownloadOriginal');listen(original,'click',()=>downloadOriginal(result,state.selected));
    const framePNG=button(context?.mask?'PNG строгой маски':'PNG результата','aiDownloadFrame');
    listen(framePNG,'click',async()=>{await runJob('Подготовка PNG результата…',async()=>{const image=await getFrame(true);if(!image)throw new AIError('changed','Выбор результата изменился. Повторите сохранение.');download(await canvasBlob(image),`SHtrih_AI_${context?.mask?'mask':'result'}.png`);setStatus('Скачивание PNG инициировано. Проверьте файл в загрузках браузера.');});if(state.view==='original')await renderResults();});
    const compositePNG=button('PNG текущей композиции','aiDownloadComposite');listen(compositePNG,'click',async()=>{await runJob('Экспорт текущей композиции…',async()=>{const image=await renderComposite(getDocument());try{download(await canvasBlob(image),`${sanitizeFilename(getDocument().name)}.png`);setStatus('Скачивание композиции инициировано.');}finally{releaseCanvas(image);}});});
    append(downloads,append(element('div','',{class:'ai-downloads'}),original,framePNG,compositePNG));controls.downloadButtons=[original,framePNG,compositePNG];
    append(results,finish,downloads);
    const advancedResult=element('details','',{class:'ai-advanced',id:'aiResultAdvanced'});advancedResult.open=Boolean(state.resultAdvanced);listen(advancedResult,'toggle',()=>{state.resultAdvanced=advancedResult.open;});append(advancedResult,element('summary','Дополнительные параметры результата'),element('p',`${result.width} × ${result.height} px · ${result.mime.replace('image/','').toUpperCase()} · ${bytes(result.blob.size)}`,{class:'ai-profile'}));results.append(advancedResult);
    const fitOptions=[['auto','Автоматически'],['contain','Вписать (без обрезки)'],['cover','Заполнить (с обрезкой)'],['stretch','Растянуть (искажает пропорции)']];
    if(context?.mask&&context.contentBounds&&!context.localRegion)fitOptions.push(['content','По границам исходного фото']);
    const fit=select(fitOptions,'aiFit');fit.value=state.autoFit?'auto':state.fit;controls.fit=fit;
    if(context?.source){listen(fit,'change',async()=>{state.autoFit=fit.value==='auto';state.fit=state.autoFit?automaticFit(context,result):fit.value;state.alignment=false;state.resetSplit=true;state.reviewWanted=true;state.applied=false;invalidateFrame();await renderResults();});fit.setAttribute('aria-describedby','aiFitHelp');advancedResult.append(field('Совмещение',fit));advancedResult.append(element('p','contain — сохранить весь результат, возможно с прозрачными полями. cover — заполнить кадр с обрезкой. stretch — заполнить кадр с искажением пропорций. cover и stretch применяются только по вашему выбору. Прозрачные поля готового слоя можно убрать отдельно, с подтверждением.',{class:'ai-note',id:'aiFitHelp'}));if(state.autoFit)advancedResult.append(element('p',`Авто: ${fitOptions.find(x=>x[0]===state.fit)?.[1]||state.fit}. Это выбор по пропорциям, не автоматическая регистрация объектов.`,{class:'ai-note'}));}
    const expected=context?.mask?alignmentRegion(context,state.fit):context?.source?{x:0,y:0,width:context.w,height:context.h}:null;
    const mismatched=Boolean(expected&&(result.width!==expected.width||result.height!==expected.height||state.fit==='content'));controls.mismatched=mismatched;
    if(mismatched)advancedResult.append(element('p',`AI ${result.width} × ${result.height} → область ${expected.width} × ${expected.height}, X=${expected.x}, Y=${expected.y}. При строгом применении подтвердите визуальное совмещение.`,{class:'ai-note'}));
    if(!context?.source&&(result.width>4096||result.height>4096||result.width*result.height>16777216))advancedResult.append(element('p','Копия для слоя ограничена 4096 px / 16 777 216 пикселей. Оригинал скачивается без изменений.',{class:'ai-warning'}));
    controls.overlay=null;controls.resetMask=null;
    if(context?.mask){
      const overlay=element('input','',{type:'checkbox',id:'aiShowResultMask'});overlay.checked=state.showMask;controls.overlay=overlay;
      listen(overlay,'change',async()=>{state.showMask=overlay.checked;await renderResults();});advancedResult.append(append(element('label','',{class:'ai-check'}),overlay,element('span','Показать красную маску')));
      if(state.maskOverride){const reset=button('Вернуть исходную маску','aiResetResultMask');controls.resetMask=reset;listen(reset,'click',async()=>{state.maskOverride=null;state.maskVersion++;state.view='masked';state.alignment=false;state.applied=false;state.resetSplit=true;invalidateFrame();await renderResults();});advancedResult.append(reset);}
      advancedResult.append(element('p','Строгий результат защищает исходные RGBA вне маски на зафиксированном изолированном кадре. «AI до маски» сохраняет изменения AI и вне маски. Другие слои не входят в этот предпросмотр.',{class:'ai-note'}));
    }
    controls.previewReady=false;controls.previewError=false;refreshApplyButtons();let frame=null;
    try{frame=await getFrame(state.view!=='original');}
    catch(error){if(token===state.resultToken){controls.previewError=true;review.fail();handleError(error);}}
    if(token!==state.resultToken)return;
    controls.previewReady=Boolean(frame);
    if(frame){review.present({before:context?.source||null,after:frame,w:frame.width,h:frame.height,canRefine:Boolean(context?.mask)&&!state.applied,mask:context?.mask&&state.showMask?(state.maskOverride||context.mask):null},{show:state.reviewWanted,resetSplit:state.resetSplit});state.resetSplit=false;}
    if(state.stats&&context?.mask){const {inside,outside,selected}=state.stats;const note=inside===0?'Внутри маски нет заметных изменений.':`Изменено внутри маски: ${Math.round(100*inside/Math.max(1,selected))}%. Внешние изменения AI не применяются.`;advancedResult.append(element('p',note,{class:'ai-note',id:'aiMaskStats'}));}
    refreshApplyButtons();renderPreservation();if(focusID&&document.activeElement===document.body)document.getElementById(focusID)?.focus({preventScroll:true});
  }
  async function openMaskEditor(tool='mask'){
    if(state.busy||state.externalBusy||isBusy()||review.editing||!controls.previewReady)throw new AIError('busy','Дождитесь завершения предпросмотра.');
    const packet=state.packet,context=packet?.context,result=packet?.results[state.selected];if(!context?.mask||!result||result.applied)return;
    if(!review.active){state.reviewWanted=true;state.applied=false;await renderResults();}if(!review.active)throw new AIError('preview','Не удалось открыть предпросмотр.');
    const base=alignRetouch(result.canvas,context,state.fit),initial=state.maskOverride||context.mask;
    if(review.beginEdit({base,mask:initial,onSave:async next=>{
      if(state.packet!==packet)throw new AIError('changed','Результат изменился.');
      if(!maskBounds(next,context.w,context.h))throw new AIError('mask','Маска пуста. Закрасьте область правки.');
      if(expandedMask(initial,next)&&!confirm('Разрешить изменения в добавленной к маске области? Остальные пиксели останутся защищёнными.'))return false;
      state.maskOverride=next;state.maskVersion++;state.view='masked';state.showMask=false;state.alignment=false;state.applied=false;state.reviewWanted=true;state.resetSplit=true;return true;
    },onDone:async()=>{invalidateFrame();await renderResults();setStatus('Область уточнена. Новый запрос не выполнялся.');}}))review.chooseTool(tool);
  }
  function refreshApplyButtons(){
    const packet=state.packet;if(!packet?.results.length||!controls.replace?.isConnected)return;
    const context=packet.context,doc=getDocument(),target=doc.layers.find(layer=>layer.id===(context?.targetId||doc.activeId));state.applied=Boolean(packet.results[state.selected]?.applied);
    const blocked=state.busy||state.unmaskedPending||state.externalBusy||isBusy()||review.editing;
    const raw=state.view==='original'&&Boolean(context?.mask),stale=staleContext(),ready=controls.previewReady&&review.active&&!raw&&!state.applied;
    const why=!controls.previewReady?'Предпросмотр ещё не готов.':raw?'Переключитесь на строгий маскированный результат.':!review.active?'Откройте результат на холсте.':state.applied?'Этот вариант уже применён.':'Дождитесь завершения операции.';
    controls.show.hidden=review.active&&!controls.previewError;unavailable(controls.show,blocked||!controls.previewReady&&!controls.previewError,'Дождитесь предпросмотра.');controls.show.textContent=controls.previewError?'Повторить предпросмотр':state.applied?'Просмотреть применённый результат':'Показать на холсте';
    const full=doc.layers.length>=8;
    controls.replace.hidden=controls.add.hidden=raw;
    controls.unmasked.hidden=controls.unmaskedHint.hidden=controls.transparency.hidden=!raw;
    const rawReason=full?AI_FRAME_FULL:controls.previewError?'Предпросмотр не построен. Повторите или скачайте оригинал.':review.editing?'Завершите или отмените уточнение области ретуши.':blocked?'Дождитесь завершения текущей операции.':!controls.previewReady?'Кадр AI до маски ещё строится.':!review.active?'Откройте выбранный кадр на холсте.':'';
    unavailable(controls.unmasked,!raw||Boolean(rawReason),rawReason);
    unavailable(controls.replace,blocked||!ready||stale||!target||target.locked||!target.visible||full,stale?'Проект изменился. Замена прежней цели запрещена.':full?'Для сохранения исходника нужен свободный слой. Скачайте AI-оригинал или PNG.':target?.locked?'Целевой слой заблокирован.':!target?.visible?'Целевой слой скрыт.':why);
    unavailable(controls.add,blocked||!ready||doc.layers.length>=8,doc.layers.length>=8?'Все 8 слоёв заняты. Освободите место.':why);
    if(controls.refine)unavailable(controls.refine,blocked||!controls.previewReady||state.applied,state.applied?'Этот вариант уже применён.':'Дождитесь предпросмотра.');
    for(const n of [...(controls.variants||[]),...(controls.downloadButtons||[]),controls.close,controls.fit,controls.view,controls.overlay,controls.resetMask].filter(Boolean))unavailable(n,blocked,'Завершите текущую операцию.');
    let message=controls.previewError?'Предпросмотр не построен. Повторите или скачайте оригинал.':state.applied?'Результат уже применён. Его оригинал доступен для скачивания; повторное применение этого варианта заблокировано.':raw?'Это необработанный AI-кадр. Выберите строгую маску, чтобы применить правку.':stale?'Проект изменился. Можно сохранить результат отдельным слоем для проверки, но нельзя заменить прежнюю цель.':full?'Все 8 слоёв заняты. Для сохранения исходника нужен свободный слой; скачайте оригинал или PNG результата.':target?.locked&&context?.targetId?'Целевой слой заблокирован.':!controls.previewReady?'Подготовка предпросмотра…':state.stats&&context?.mask&&state.stats.inside===0?'Внутри маски нет заметной правки. Уточните область или совмещение.':context?.source?'Результат — растр в размере холста. При применении он займёт место цели в композиции; полный исходный слой останется скрытой сохраняемой копией. Растр за кадром и полное разрешение исходника сохранятся. Отдельный слой для проверки содержит полный кадр.':'Применение создаст альтернативный слой вместо видимой цели и сохранит полный исходный слой скрытой копией.';
    if(raw)message=rawReason||(context?.revision!==getRevision()?'Документ изменился после AI-снимка. Перед добавлением независимой копии появится предупреждение.':'');
    if(controls.notice){controls.notice.hidden=!message;controls.notice.textContent=message;}
  }

  async function addUnmaskedFrame(buttonNode){
    // Take the intention synchronously: a double click or a detached old handler
    // cannot create a second layer. Reopening the result starts a new intention.
    if(state.disposed||state.unmaskedPending||state.busy||state.externalBusy||isBusy()||review.editing||buttonNode!==controls.unmasked||!buttonNode.isConnected||buttonNode.disabled)return;
    const packet=state.packet,selected=state.selected,result=packet?.results[selected],context=packet?.context;
    if(!result||!context?.mask||state.view!=='original'||!controls.previewReady||!review.active)return;
    const fit=state.fit,maskVersion=state.maskVersion,resultToken=state.resultToken;
    const sameChoice=()=>!state.disposed&&state.packet===packet&&state.selected===selected&&packet.results[selected]===result&&state.fit===fit&&state.maskVersion===maskVersion&&state.resultToken===resultToken&&state.view==='original';
    state.unmaskedPending=true;updateBusy();
    try{
      const documentModel=getDocument(),preview=state.frame;
      if(documentModel.layers.length>=8)throw new AIError('layers',AI_FRAME_FULL);
      if(!preview)throw new AIError('preview','Кадр AI до маски ещё строится.');
      const notes=[];
      if(context.revision!==getRevision())notes.push('Документ изменился после AI-снимка. Добавить выбранный кадр независимым слоем в текущий документ? Прежняя цель для этого не нужна.');
      if(preview.width!==documentModel.width||preview.height!==documentModel.height)notes.push(`Кадр: ${preview.width} × ${preview.height} px. Текущий холст: ${documentModel.width} × ${documentModel.height} px. Разместить кадр по центру 1:1 без автоматического вписывания? Пиксели за холстом останутся в полном растре слоя и проекте.`);
      if(notes.length&&!confirm(notes.join('\n\n')))return;
      const approvedRevision=getRevision();
      if(!sameChoice())throw new AIError('changed','Выбранный AI-кадр изменился. Повторите добавление.');
      await runJob('Добавление AI до маски…',async opts=>{
        const frame=await getFrame(false);
        const isCurrent=()=>opts.isCurrent()&&sameChoice()&&state.frame===frame&&getRevision()===approvedRevision;
        opts.signal.throwIfAborted();
        if(!frame||!isCurrent())throw new AIError('changed','Документ или выбранный AI-кадр изменился. Добавление отменено.');
        if(typeof commitFrame!=='function')throw new AIError('apply','Команда добавления AI-кадра недоступна.');
        // The editor preflights, copies and validates the frame before its one commit.
        // No original is acknowledged and result.applied is never changed here.
        const outcome=await commitFrame({canvas:frame,name:`AI до маски — вариант ${selected+1}`,approvedRevision,signal:opts.signal,isCurrent});
        if(outcome===false)throw new AIError('apply','Добавление отменено. Документ и AI-оригинал сохранены.');
        state.reviewWanted=false;review.hide();onFrameAdded(outcome);
        setStatus('AI до маски добавлен в новый слой','success');
      });
      await renderResults();renderRecovery();
    }catch(error){
      if(error instanceof AIError)throw error;
      throw new AIError('apply','AI до маски не добавлен. '+String(error?.message||'Операция отменена.').slice(0,400));
    }finally{state.unmaskedPending=false;if(!state.disposed)updateBusy();}
  }
  async function applyResult(replace){
    const packet=state.packet,result=packet?.results[state.selected];if(!result||result.applied||state.applied||state.busy||review.editing)return;
    const context=packet.context,doc=getDocument();
    if(!controls.previewReady||!review.active||context?.mask&&state.view==='original')throw new AIError('preview','Сначала просмотрите итоговый результат на холсте.');
    if(replace&&staleContext())throw new AIError('stale','Проект изменился, замена прежней цели запрещена.');
    if(doc.layers.length>=8)throw new AIError('layers','Все восемь слоёв заняты. Для сохраняемой копии нужен свободный слой. Скачайте AI-оригинал или PNG результата.');
    const stale=!replace&&context?.revision!==getRevision();
    if((controls.mismatched&&!state.alignment)||stale){const note=[controls.mismatched?'Совмещение отличается по размерам. Вы проверили итог на холсте?':'',stale?'Проект изменился. Сохранить результат независимым слоем?':''].filter(Boolean).join('\n');if(!confirm(note))return;state.alignment=true;}
    let applyContext=state.maskOverride?{...context,mask:state.maskOverride}:context;
    if(replace&&!context?.targetId){
      const target=doc.layers.find(layer=>layer.id===doc.activeId);
      if(!target||target.locked||!target.visible)throw new AIError('target','Для замены выберите видимый незаблокированный слой.');
      if(!confirm(`Применить выбранный AI-результат вместо видимого слоя «${target.name}»? Результат займёт новый слой, а полный исходник и его маска останутся скрытой сохраняемой копией. Нужен один свободный слой.`))return;
      applyContext={...context,revision:getRevision(),targetId:target.id,w:doc.width,h:doc.height};
    }
    const approvedRevision=getRevision();
    await runJob('Применение AI-результата…',async()=>{
      const frame=await getFrame(true);if(!frame)throw new AIError('changed','Результат изменился; повторите действие.');state.controller?.signal.throwIfAborted();
      let raster=cloneCanvas(frame),original=null;
      if(replace&&!context?.source){releaseCanvas(raster);raster=fitImage(result.canvas,doc.width,doc.height,state.fit);}
      else if(!context?.source&&raster.width===result.width&&raster.height===result.height)original=result.blob;
      try{if(getRevision()!==approvedRevision)throw new AIError('stale','Проект изменился во время подготовки.');
        await commitResult({canvas:raster,original,context:applyContext,replace,masked:Boolean(context?.mask),name:`AI · ${AI_MODES[context?.mode]||'Результат'}`});
        result.applied=true;state.applied=true;state.reviewWanted=false;review.hide();setStatus(replace?'AI-результат применён. Полный исходный слой сохранён скрытой копией.':'AI-результат добавлен новым слоем.','success');
      }catch(error){releaseCanvas(raster);if(error instanceof AIError)throw error;throw new AIError('apply','Результат не применён. '+String(error?.message||'Операция отменена.').slice(0,350));}
    });await renderResults();renderRecovery();
  }
  function renderRecovery(){
    recovery.replaceChildren();controls.acceptPending=null;controls.retry=null;const packet=state.pendingPacket||state.packet;
    if((!packet||(!packet.failures.length&&!packet.links.length&&packet!==state.pendingPacket))&&!state.uncertainAttempt){recovery.hidden=true;return;}recovery.hidden=false;
    if(state.uncertainAttempt)recovery.append(element('p','Исход отправки Chat01 неизвестен. Задача могла продолжиться после отмены или сбоя; новый ручной запрос может списать оплату ещё раз. Проверьте результат на сайте. Восстановление по ID без официального контракта не выполняется.',{class:'ai-warning',id:'aiUncertainAttempt'}));
    if(!packet)return;
    if(packet===state.pendingPacket&&packet.results.length){
      const accept=button('Показать новый проверенный ответ','aiAcceptPending');controls.acceptPending=accept;
      unavailable(accept,state.busy||review.editing,'Завершите текущую операцию.');
      listen(accept,'click',()=>runJob('Переключение AI-ответа…',opts=>acceptIncoming(packet,opts)));
      append(recovery,element('p',`Новая группа: ${packet.results.length} проверенных оригиналов. Предыдущая группа остаётся на холсте; «Скачать оригиналы» скачивает обе.`,{class:'ai-note'}),accept);
    }
    const diagnostic=element('details','',{id:'aiDiagnostics',class:'ai-advanced'});diagnostic.open=!packet.results.length;append(diagnostic,element('summary',packet.results.length?'Диагностика и ссылки':'Ответ получен, файл недоступен'));recovery.append(diagnostic);
    if(packet.id)diagnostic.append(element('p',`ID ответа: ${packet.id}`,{class:'ai-response-id'}));
    const s=packet.stats;diagnostic.append(element('p',`Кандидаты: ${s.candidates}. Пригодны: ${s.returned}. Ошибки: ${s.failed}. Дубли: ${s.duplicates}. Пропущены: ${s.omitted}.`,{class:'ai-note'}));
    for(const issue of packet.failures.slice(0,8))diagnostic.append(element('p',`${issue.domain?issue.domain+': ':''}${issue.message}`,{class:'ai-warning'}));
    for(let i=0;i<packet.links.length;i++){
      const url=packet.links[i];
      const original=element('a',`Открыть оригинал ${i+1}`,{href:url,target:'_blank',rel:'noopener noreferrer',class:'button'}),copy=button(`Копировать ссылку ${i+1}`);
      listen(copy,'click',()=>copyText(url));diagnostic.append(append(element('div','',{class:'ai-row'}),original,copy));
    }
    const retry=button('Повторить скачивание','aiRetry'),importFile=button('Импорт файла'),diagnostics=button('Копировать диагностику'),close=button('Закрыть');
    controls.retry=retry;
    const pending=packet.links.filter(url=>!packet.resolvedURLs.has(url));
    unavailable(retry,!pending.length||state.busy||!inExtension,!pending.length?'Нет недоступных разрешённых ссылок.':'Дождитесь завершения операции или установите расширение.');
    listen(retry,'click',async()=>{
      await runJob('Повторное скачивание готового файла…',async opts=>{
        const urls=packet.links.filter(url=>!packet.resolvedURLs.has(url));
        packet.failures=packet.failures.filter(issue=>!urls.includes(issue.url));
        const reservedPixels=packets().filter(item=>item!==packet).reduce((sum,item)=>sum+packetDecodedPixels(item),0);
        await resolvePacket(packet,{...opts,queue:urls.map(value=>({kind:'url',value})),reservedPixels});
        if(!opts.isCurrent())return;
        if(packet===state.pendingPacket)await acceptIncoming(packet,opts);
        else {await renderResults();renderRecovery();renderPreservation();reportPacket();}
      },{network:true});
    });
    listen(importFile,'click',()=>input.click());listen(diagnostics,'click',()=>copyText(packetDiagnostics(packet)));
    listen(close,'click',()=>{diagnostic.open=false;});append(diagnostic,append(element('div','',{class:'ai-row'}),retry,importFile,diagnostics,close));
    diagnostic.append(element('p','Повтор скачивания выполняет только GET. Если ссылка истекла, импортируйте уже полученный файл вручную. Новый POST никогда не запускается автоматически.',{class:'ai-note'}));
  }
  function refresh(){
    const settings=getDocument().settings;
    if(document.activeElement!==prompt)prompt.value=settings.prompt||'';
    if(document.activeElement!==mode){mode.value=settings.mode||'generate';state.lastMode=mode.value;}
    state.normalAspect=settings.aspect||'1:1';
    if(document.activeElement!==aspect)aspect.value=settings.mode==='mask'?'auto':state.normalAspect;
    updateTaskAction();updateBusy();refreshApplyButtons();
  }
  function dispose(){
    if(state.disposed)return;state.disposed=true;state.jobToken++;state.controller?.abort();clearInterval(state.timer);state.key='';key.value='';
    for(const dialog of state.dialogs)dialog.close();
    const contexts=new Set([state.prepared?.context,state.packet?.context,state.pendingPacket?.context,state.staging?.context,state.uncertainContext]);
    const staging=state.staging;state.staging=null;state.prepared=null;state.uncertainContext=null;state.uncertainAttempt=null;state.attempt=null;
    setPacket(null);dropPending();releasePacketResults(staging);for(const context of contexts)destroyContext(context);invalidateFrame();renderPreservation();
  }
  refresh();
  return {refresh,pauseReview,resumeReview,getPreservationState,hasUnsavedResults:()=>getPreservationState().hasUnsavedResults,hasPendingRecovery:()=>getPreservationState().hasPendingRecovery,
    reviewVisibility(active){if(!active)state.reviewWanted=false;refreshApplyButtons();},refineMask(tool){Promise.resolve(openMaskEditor(tool)).catch(handleError);},setBusy(value){state.externalBusy=Boolean(value);updateBusy();refreshApplyButtons();},cancel(){state.controller?.abort();},dispose,
    openSettings(){if(!pauseReview())return;advanced.open=true;key.focus();}};
}
