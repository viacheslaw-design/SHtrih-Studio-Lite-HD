import * as C from './core.js';
import { encodeProject, decodeProject, importLegacy, LEGACY_WARNING } from './project.js';
import { DraftStore } from './drafts.js';
import {SaveAcknowledgement,DraftScheduler,needsUnloadWarning,DRAFT_MAX_WAIT_MS} from './persistence.js';
import {preserveAIApplication} from './ai-apply.js';
import {preflightAIFrameLayer,prepareAIFrameLayer} from './ai-frame-layer.js';
import { mountAI } from './ai.js';
import { mountReview } from './review.js';
import { drawBrushSegment, createBrushStroke } from './paint.js';
import {mountBrushCursor,pointerPressure,isTextEntry} from './brush-cursor.js';
import {selectionPath, selectionBounds as boundsFor, updateGesture, renderSelection, makeCutoutDocumentSafe as makeCutoutDocument, selectionHandles, hitSelectionHandle, pointInSelection, moveSelection, resizeSelection, normalizeSelection, SELECTION_FILL_RULE} from './selection.js';
import {photoCanvasInfo, alphaBounds, visiblePhotoCanvasInfo, cropCanvasToVisiblePhotoDocumentSafe, fitCanvasToPhotoDocumentSafe as fitCanvasToPhotoDocument} from './photo-canvas.js';

const $ = id => document.getElementById(id);
const MiB = 1048576;
const toolNames = {move:'Перемещение',brush:'Кисть',soft:'Мягкая кисть',eraser:'Ластик',picker:'Пипетка',rect:'Прямоугольник',lasso:'Лассо',mask:'Кисть маски',maskErase:'Ластик маски',hand:'Рука',zoom:'Масштаб'};
const toolDescriptions = {move:'Перемещает выбранный слой по холсту.',brush:'Рисование цветом на выбранном слое.',soft:'Рисование мягким краем на выбранном слое.',eraser:'Удаляет пиксели выбранного слоя.',picker:'Выбирает цвет из видимой композиции.',rect:'Создаёт прямоугольное выделение.',lasso:'Создаёт выделение свободной формы.',mask:'Добавляет область разрешённой AI-ретуши.',maskErase:'Убирает область из маски AI-ретуши.',hand:'Перемещает видимую область холста.',zoom:'Изменяет масштаб просмотра холста.'};
const toolShortcuts = {move:'V',brush:'B',eraser:'E',picker:'I',mask:'M',hand:'Пробел'};
// This registry is the single source for keyboard dispatch and the help text.
// Undo/Redo and brush-size changes may repeat; file actions and tool switches do not.
const shortcutRegistry = [
  {id:'undo',code:'KeyZ',mod:true,shift:false,repeat:true,label:'Отменить'},
  {id:'redo',code:'KeyZ',mod:true,shift:true,repeat:true,label:'Повторить'},
  {id:'redo',code:'KeyY',mod:true,shift:false,repeat:true,label:'Повторить'},
  {id:'save',code:'KeyS',mod:true,shift:false,repeat:false,label:'Скачать проект'},
  {id:'open',code:'KeyO',mod:true,shift:false,repeat:false,label:'Открыть проект'},
  {id:'export',code:'KeyE',mod:true,shift:false,repeat:false,label:'Экспортировать изображение'},
  {id:'tool:brush',code:'KeyB',repeat:false,label:'Кисть'},
  {id:'tool:eraser',code:'KeyE',repeat:false,label:'Ластик'},
  {id:'tool:move',code:'KeyV',repeat:false,label:'Перемещение'},
  {id:'tool:picker',code:'KeyI',repeat:false,label:'Пипетка'},
  {id:'tool:mask',code:'KeyM',repeat:false,label:'Кисть маски'},
  {id:'brush-smaller',code:'BracketLeft',repeat:true,label:'Уменьшить кисть'},
  {id:'brush-larger',code:'BracketRight',repeat:true,label:'Увеличить кисть'},
  {id:'hand-hold',code:'Space',repeat:true,label:'Временная рука (пока удерживается)'},
  {id:'deselect',code:'Escape',repeat:false,label:'Снять выделение'},
  {id:'delete-selection',code:'Delete',repeat:false,label:'Удалить пиксели выделения'},
  {id:'paste-image',code:'NativePaste',native:true,label:'Вставить изображение (только изображение из буфера)'}
];
const adjustmentFields = [['brightness','Яркость',-100,100],['contrast','Контраст',-100,100],['saturation','Насыщенность',-100,100],['temperature','Температура',-100,100],['gamma','Гамма',50,200],['sharpness','Резкость',0,100]];
let doc = C.createDocument(), revision = 0, manualRevision = 0, draftRevision = -1;
// Welcome is a session state, not a guess based on whether a layer has pixels.
// The untouched starter is never autosaved; explicit empty canvases are.
let workspaceMode = 'welcome', documentOrigin = 'starter', firstImportAutoSizeEligible = true;
let canvasDialogMode = 'resize', pickerReturnFocus = null, importingFirstPhoto = false;
const history = new C.History();
const projectSave = new SaveAcknowledgement(0);
let draftScheduler, draftEpoch=0, draftLastTime=null, draftSnapshotError=null, draftTechnicalError='';
let busy = false, stroke = null, tool = 'brush', spaceHeld = false, operation = null;
// Only this provisional UI value may differ from the persisted settings. No
// timer/Promise owns it: document replacement can discard it synchronously.
let pendingBrushColor = null, colorDocumentChange = false;
let selection = null, view = {zoom:1,panX:0,panY:0};
let composite = null, compositeDocument = null, renderRequest = 0, rendering = false, renderAgain = false;
let previewDoc = null, maskPreview = null, maskOverlayRef = null, maskOverlayCanvas = null;
let ai, review, sidebarTab = 'layers', drafts, draftEntry = null, draftAllowed = false, draftEnabled = true, draftSaving = false;
let rowDragId = null, initialized = false, pendingLayerFocus = null;
let hasConfirmedProjectDownload = false, onboardingImportHintShown = false;
const downloadURLs = new Set(), thumbnailCache = new WeakMap();
const viewport = $('viewport'), viewCanvas = $('viewCanvas'), overlayCanvas = $('overlayCanvas');
let brushCursor=null;
function setSidebar(tab,{resume=true}={}) {
  if(tab==='layers'&&review?.editing){status('Завершите или отмените уточнение маски.','warning');return false;}
  if(tab==='layers')ai?.pauseReview();
  sidebarTab=tab;$('layersPage').hidden=tab!=='layers';$('aiPanel').hidden=tab!=='ai';
  $('tabLayers').setAttribute('aria-pressed',String(tab==='layers'));$('tabAI').setAttribute('aria-pressed',String(tab==='ai'));
  document.querySelector('.sidebar').scrollTop=0;
  if(tab==='ai'&&resume)ai?.resumeReview();return true;
}
function closeMobileTools(restoreFocus=false){document.body.classList.remove('mobile-tools-open');$('mobileToolsBtn').setAttribute('aria-expanded','false');$('mobileToolsBackdrop').hidden=true;if(restoreFocus)$('mobileToolsBtn').focus({preventScroll:true});}
function setMobileTools(open){const value=Boolean(open);if(!value){closeMobileTools(true);return;}document.body.classList.add('mobile-tools-open');$('mobileToolsBtn').setAttribute('aria-expanded','true');$('mobileToolsBackdrop').hidden=false;$('toolsPanel').querySelector(`[data-tool="${tool}"]`)?.focus({preventScroll:true});}
function setMobileView(view){
  if(!['canvas','layers','ai'].includes(view))return false;
  if(stroke&&view!=='canvas'){status('Завершите текущий штрих перед переходом в другой раздел. Незавершённая правка не будет прервана.','warning');return false;}
  if(view==='layers'&&!setSidebar('layers'))return false;
  if(view==='ai'&&!setSidebar('ai',{resume:false}))return false;
  document.querySelector('.workspace').dataset.mobileView=view;
  for(const [name,id] of [['canvas','mobileCanvasTab'],['layers','mobileLayersTab'],['ai','mobileAITab']])$(id).setAttribute('aria-pressed',String(name===view));
  closeMobileTools();
  if(view==='canvas')viewport.focus({preventScroll:true});
  return true;
}
function updateToolContext(name=tool){
  $('toolName').textContent=toolNames[name]||'Инструмент';
  $('toolDescription').textContent=toolDescriptions[name]||'';
  const shortcut=toolShortcuts[name]||'';$('toolShortcut').textContent=shortcut;$('toolShortcut').hidden=!shortcut;
  const layer=active();$('canvasDescription').textContent=`Документ «${doc.name}»: ${doc.width} на ${doc.height} пикселей. Слой «${layer?.name||'нет'}», ${layer?.visible?'видимый':'скрытый'}, ${layer?.locked?'заблокирован':'доступен для редактирования'}. Инструмент «${toolNames[name]||'не выбран'}». Слоёв: ${doc.layers.length} из 8.`;
}
function reviewMode(active){
  if(active)resetBrushColor();
  document.body.classList.toggle('ai-review-active',active);$('reviewContext').hidden=!active;
  brushCursor?.clear();
  if(active){setSidebar('ai',{resume:false});setMobileView('canvas');}else{$('pointerInfo').textContent='RGBA · 8 бит';document.querySelectorAll('[data-tool]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.tool===tool)));updateToolContext();paintView();}
  updateEnabled();ai?.reviewVisibility(active);
}
function reviewTool(name){document.querySelectorAll('[data-tool]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.tool===name)));updateToolContext(name);}
function revealMaskTool(){if(review?.active&&!ai?.pauseReview())return;setMobileView('layers');$('maskPanel').open=true;$('showMask').checked=true;setTool('mask');paintOverlay();viewport.focus({preventScroll:true});status('Закрасьте нужную область красной кистью. Затем откройте вкладку AI.');}
async function changeAISettings(patch){
  if(busy||stroke||review?.editing)return false;
  const next=C.cloneDocument(doc);Object.assign(next.settings,patch);return commit(next,'Параметры AI');
}


export function getDocument() { return doc; }
export function getRevision() { return revision; }
export function getViewTransform() { return {...view}; }
export function status(message, kind = 'info') {
  $('status').textContent = String(message).slice(0,700);
  $('status').dataset.kind = kind;
  $('status').title = $('status').textContent;
}
function errorMessage(error) {
  if(error instanceof RangeError || /allocat|out of memory|memory limit/i.test(String(error?.message||'')))return 'Недостаточно памяти для операции. Текущая работа сохранена; скачайте проект и освободите ресурсы.';
  return error?.name === 'QuotaExceededError' ? 'Недостаточно места. Документ сохранён в памяти; скачайте проект вручную.' : String(error?.message || 'Операция не выполнена. Сохраните проект и повторите.').slice(0,600);
}
function active(documentModel = doc) { return documentModel.layers.find(l => l.id === documentModel.activeId); }
function editable(layer = active(), allowHidden = false) {
  if (!layer) throw new Error('Выберите слой.');
  if (layer.locked) throw new Error('Слой заблокирован. Снимите замок перед редактированием.');
  if (!allowHidden && !layer.visible) throw new Error('Слой скрыт. Нажмите глазик или «Показать».');
  return layer;
}
function setBusy(value, message = 'Обработка…') {
  busy = value; $('busyIndicator').hidden = !value; $('busyText').textContent = message;
  $('cancelOperation').hidden=!value||!operation||!!stroke;$('cancelOperation').disabled=!!operation?.cancelled;
  updateEnabled(); ai?.setBusy(value || !!stroke);
  if(!value)flushBrushColor();
}
function showDialog(id) {
  const d = $(id), focus = document.activeElement;
  if (d.open) return;
  d.addEventListener('close', () => { if (focus?.isConnected) focus.focus({preventScroll:true});refreshBrushCursor(); }, {once:true});
  d.showModal();refreshBrushCursor();
}
function openCanvasDialog(mode='resize') {
  canvasDialogMode=mode;
  const creating=mode==='create';
  $('canvasDialogTitle').textContent=creating?'Новый холст':'Изменить размер холста';
  $('canvasDialogDescription').textContent=creating
    ?'Будет создан прозрачный холст. Изображение можно добавить позже. Размер — от 1 до 4096 px по каждой стороне.'
    :'Изменяется размер рабочего холста. Исходные растры сохраняются; проверьте размещение слоёв.';
  $('canvasWidth').value=creating?1920:doc.width;
  $('canvasHeight').value=creating?1080:doc.height;
  $('canvasPreset').value=creating?'1920 × 1080':'custom';
  $('canvasPlacementWrap').hidden=creating;
  $('canvasFromPhoto').hidden=creating;
  $('canvasFromVisiblePhoto').hidden=creating;
  $('canvasSubmit').textContent=creating?'Создать':'Изменить холст';
  showDialog('canvasDialog');
}
async function createEmptyCanvas(width,height) {
  if(busy||stroke||colorDocumentChange)return false;
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width>4096||height>4096){status('Укажите целые размеры от 1 до 4096 px.','error');return false;}
  if(!await confirmLeave())return false;
  try {
    const next=C.createDocument(width,height);C.validateDocument(next);
    doc=next;history.clear();selection=null;revision++;manualRevision=-1;resetPersistence(-1);
    workspaceMode='editing';documentOrigin='created';firstImportAutoSizeEligible=false;
    compositeDocument=null;safeRefresh();fitView();requestRender();scheduleDraft();
    setMobileView('canvas');$('emptyHint').hidden=true;$('importedHint').hidden=true;viewport.focus({preventScroll:true});
    status(`Создан прозрачный холст ${width} × ${height} px.`);return true;
  } catch(error) {status(`Холст не создан. ${errorMessage(error)}`,'error');return false;}
}
async function ask(message, title = 'Подтверждение', yes = 'Продолжить') {
  const d = $('confirmDialog');
  if (d.open) return false;
  $('confirmTitle').textContent = title; $('confirmMessage').textContent = message; $('confirmYes').textContent = yes;
  d.returnValue = 'cancel'; showDialog('confirmDialog');
  return new Promise(resolve => d.addEventListener('close', () => resolve(d.returnValue === 'ok'), {once:true}));
}
function layerBytes(l) { return (l.raster ? l.width * l.height * 4 : 0) + (l.mask?.byteLength || 0); }
function originalsBytes(documentModel = doc) { return documentModel.layers.reduce((n,l) => n + (l.original?.size || 0),0); }

async function commit(next, label, allowUntracked = false) {
  const basedOnRevision=revision;
  C.validateDocument(next);
  if (!history.canRecord(doc,next) && !allowUntracked) {
    if (!await ask('Для этой операции недостаточно бюджета истории (96 МиБ). Продолжение очистит Undo/Redo. Текущий проект останется доступен для ручного сохранения. Продолжить без отмены?', 'Тяжёлая операция', 'Продолжить без отмены')) return false;
    allowUntracked = true;
  }
  return publishCommit(next,label,allowUntracked,basedOnRevision);
}
// Shared publication after validation/history preflight. Color-only changes
// share all rasters and need no asynchronous preparation or busy interval.
function publishCommit(next,label,allowUntracked,basedOnRevision) {
  if(revision!==basedOnRevision)throw new Error('Проект изменился во время подготовки. Операция отменена без замены текущей работы.');
  const nextSelection=normalizeSelection(selection,next.width,next.height,{reset:doc.width!==next.width||doc.height!==next.height});
  history.record(doc,next,label,{allowUntracked});
  selection=nextSelection;doc = next; revision++; previewDoc = null; maskPreview = null;
  if(workspaceMode==='welcome')workspaceMode='editing';
  if(documentOrigin==='starter'){documentOrigin=importingFirstPhoto?'direct-import':'edited';if(!importingFirstPhoto)firstImportAutoSizeEligible=false;}
  // Publication is complete. A failing UI/draft notification must not turn a
  // successful commit into a cancellation whose caller frees the live raster.
  try{changed();}catch(error){
    try{scheduleDraft();}catch(draftError){draftSnapshotError=errorMessage(draftError);}
    status(`Изменение сохранено в документе; обновление экрана или черновика не завершено. ${errorMessage(error)}`,'warning');
  }
  return true;
}
async function transaction(label, change, {estimate = 0} = {}) {
  if (busy || stroke) { status('Сначала завершите текущую операцию.','warning'); return false; }
  let untracked = false;
  if (estimate > 96 * MiB) {
    if (!await ask('Операция потребует более 96 МиБ истории. Отмена этой операции будет недоступна, история будет очищена. Сохраните проект перед продолжением.',label,'Продолжить без отмены')) return false;
    untracked = true;
  }
  const currentOperation={cancelled:false,controller:new AbortController()};operation=currentOperation;
  setBusy(true,label);
  try {
    const basedOnRevision=revision;
    const next = C.cloneDocument(doc);
    const policy = {allowUntracked:untracked,signal:currentOperation.controller.signal};
    const result = await change(next,policy);
    if (result === false) return false;
    if(currentOperation.cancelled){status('Операция отменена. Текущий проект не изменён.');return false;}
    if(revision!==basedOnRevision)throw new Error('Проект изменился во время операции. Подготовленные изменения не применены.');
    const done = await commit(next,label,policy.allowUntracked);
    if (done) status(label);
    return done;
  } catch (e) { status(errorMessage(e),e?.name==='AbortError'?'info':'error'); return false; }
  finally { if(operation===currentOperation)operation=null;setBusy(false); safeRefresh(); }
}
function changed() {
  compositeDocument = null; safeRefresh(); requestRender(); scheduleDraft();
}
function safeRefresh(){try{refresh();return null;}catch(e){status(`Данные проекта сохранены в памяти, но панель не обновилась. ${errorMessage(e)}`,'warning');return e;}}
function refresh() {
  if (!initialized) return;
  const layer = active();
  if (document.activeElement !== $('projectName')) $('projectName').value = doc.name;
  $('documentSize').textContent = `${doc.width} × ${doc.height}`;
  $('footerSize').textContent = `${doc.width} × ${doc.height} · ${doc.layers.length} / 8`;
  $('memoryState').textContent = `Растры: ${(doc.layers.reduce((n,l)=>n+layerBytes(l),0)/MiB).toFixed(1)} МиБ`;
  $('memoryState').title = `Оценка RGBA и масок; без временных буферов. История: ${(history.bytes/MiB).toFixed(1)} МиБ. Оригиналы: ${(originalsBytes()/MiB).toFixed(1)} МиБ.`;
  renderLayers();
  for (const [id,value] of Object.entries({layerName:layer.name,layerOpacity:Math.round(layer.opacity*100),layerBlend:layer.blend,layerX:Number(layer.x.toFixed(2)),layerY:Number(layer.y.toFixed(2)),layerScale:Number((layer.scale*100).toFixed(6)),layerRotation:layer.rotation,brushSize:doc.settings.brushSize,hardness:doc.settings.hardness,brushOpacity:doc.settings.brushOpacity,feather:doc.settings.feather})) {
    if (document.activeElement !== $(id)) $(id).value = value;
  }
  syncBrushColor(true);
  for (const [field] of adjustmentFields) {
    if (document.activeElement !== $(`adjust-${field}`)) $(`adjust-${field}`).value = layer.adjust[field];
    $(`adjust-value-${field}`).textContent = layer.adjust[field];
  }
  $('flipX').setAttribute('aria-pressed',String(layer.flipX)); $('flipY').setAttribute('aria-pressed',String(layer.flipY));
  $('hiddenNotice').hidden = layer.visible; $('lockedNotice').hidden = !layer.locked;
  $('rasterInfo').textContent = layer.raster ? `Растр ${layer.width} × ${layer.height} px · ${layer.original ? 'оригинал сохранён' : 'текущие пиксели'}` : 'Пустой слой · растр ещё не выделен';
  const bounds = layer.mask ? C.maskBounds(layer.mask,doc.width,doc.height) : null;
  $('maskState').textContent = bounds ? `${bounds.width} × ${bounds.height}` : 'нет';
  $('emptyHint').hidden = workspaceMode!=='welcome';
  document.querySelector('.workspace').dataset.mode=workspaceMode;
  document.body.classList.toggle('welcome-mode',workspaceMode==='welcome');
  updateToolContext();updateEnabled(); ai?.refresh(); updateDraftLabel();
}
function setDisabled(id, disabled, reason = '') {
  const b = $(id); b.disabled = !!disabled;
  if (reason) b.title = disabled ? reason : b.dataset.title || '';
}
function updateEnabled() {
  selection=normalizeSelection(selection,doc.width,doc.height);
  refreshBrushCursor();
  const layer = active(), blocking = busy || !!stroke;
  // Busy/stroke events are queued; a different document or AI review rejects
  // them instead. A focused field must also be restored on every rejection.
  $('color').disabled = colorDocumentChange || !!review?.active;
  const ordinary = ['newBtn','openBtn','saveBtn','importBtn','canvasBtn','canvasFromPhoto','canvasFromVisiblePhoto','exportBtn','emptyImportBtn','emptyCanvasBtn','emptyOpenProjectBtn','retryDraftBtn','draftDecisionBtn','addLayer','showAll','onlyActive','layerName','projectName','layerOpacity','layerBlend','layerX','layerY','layerScale','layerRotation','flipX','flipY','centerLayer','fitLayer','fitCanvasToPhoto','trimPhotoCanvas','duplicateLayer','deleteLayer','mergeLayer','layerUp','layerDown','applyAdjust','resetAdjust','clearBtn','maskFromSelection','invertMask','clearMask','cropBtn','cutoutBtn','selectionPngBtn','deselectBtn','zoomIn','zoomOut','zoomValue','fitBtn','oneToOne','helpBtn','settingsBtn','aiBtn'];
  for (const id of ordinary) $(id).disabled = blocking;
  $('retryDraftBtn').disabled=blocking||draftSaving;$('draftDecisionBtn').disabled=blocking;
  setDisabled('undoBtn',blocking || !history.canUndo); setDisabled('redoBtn',blocking || !history.canRedo);
  $('undoBtn').title = history.canUndo ? `Отменить: ${history.undoLabel}` : 'История пуста';
  $('redoBtn').title = history.canRedo ? `Повторить: ${history.redoLabel}` : 'Нет повторяемых действий';
  if (!layer) return;
  setDisabled('addLayer',blocking || doc.layers.length>=8,'Достигнут лимит 8 слоёв. Удалите или объедините слои.');
  for (const id of ['layerName','layerOpacity','layerBlend','layerX','layerY','layerScale','layerRotation','flipX','flipY','centerLayer','fitLayer','fitCanvasToPhoto','duplicateLayer','applyAdjust','resetAdjust']) setDisabled(id,blocking || layer.locked,'Слой заблокирован.');
  for(const id of ['fitCanvasToPhoto','canvasFromPhoto','trimPhotoCanvas','canvasFromVisiblePhoto'])setDisabled(id,blocking || review?.active || layer.locked || !layer.visible || !layer.raster,'Выберите видимую незаблокированную фотографию с растром.');
  for (const [field] of adjustmentFields) $(`adjust-${field}`).disabled = blocking || layer.locked || !layer.raster;
  const index = doc.layers.findIndex(l=>l.id===layer.id);
  setDisabled('layerUp',blocking || index>=doc.layers.length-1 || layer.locked || doc.layers[index+1]?.locked,'Перестановка не должна перемещать заблокированный слой.');
  setDisabled('layerDown',blocking || index===0 || layer.locked || doc.layers[index-1]?.locked,'Перестановка не должна перемещать заблокированный слой.');
  setDisabled('deleteLayer',blocking || layer.locked || doc.layers.length===1,'Нельзя удалить заблокированный или последний слой.');
  setDisabled('mergeLayer',blocking || layer.locked || !layer.visible || index===0 || !doc.layers[index-1]?.visible || doc.layers[index-1]?.locked,'Нужны выбранный и непосредственно нижний видимые незаблокированные слои.');
  setDisabled('duplicateLayer',blocking || layer.locked || doc.layers.length>=8,'Нужны свободный слот и незаблокированный слой.');
  for (const id of ['clearBtn','invertMask','clearMask']) setDisabled(id,blocking || layer.locked || !layer.visible,'Слой должен быть видим и разблокирован.');
  setDisabled('maskFromSelection',blocking || layer.locked || !layer.visible || !selection,'Сначала создайте выделение на видимом незаблокированном слое.');
  const selecting=tool==='rect'||tool==='lasso',b=selectionBounds(selection),hasVisible=doc.layers.some(l=>l.visible&&l.raster&&l.opacity>0);
  $('brushOptions').hidden=selecting;
  $('selectionInfo').hidden=!selecting&&!b;$('selectionInfo').textContent=b?`${b.width} × ${b.height} px${selecting?' · маркеры для размера':''}`:tool==='lasso'?'Обведите нужную область':'Протяните прямоугольник';$('selectionInfo').title=b?(selecting?'Потяните за маркеры, чтобы изменить стороны; перетащите внутри, чтобы переместить; Shift + перетаскивание — новое выделение.':'Выделение ограничивает рисование, очистку и создание маски.'):'Создайте выделение мышью или пером.';
  $('cutoutBtn').hidden=$('selectionPngBtn').hidden=!selecting&&!b;
  $('clearBtn').textContent=b?'Очистить внутри':'Очистить';
  if(selecting&&!b)setDisabled('clearBtn',true,'Сначала создайте выделение.');
  setDisabled('cropBtn',blocking || !b,'Сначала создайте выделение.'); setDisabled('deselectBtn',blocking || !selection,'Выделение отсутствует.');
  setDisabled('cutoutBtn',blocking||!b||!hasVisible||doc.layers.length>=8,doc.layers.length>=8?'Все 8 слоёв заняты. Скачайте PNG выделения или освободите слот.':'Нужны выделение и видимое изображение.');
  setDisabled('selectionPngBtn',blocking||!b||!hasVisible,'Нужны выделение и видимое изображение.');
  for(const b of document.querySelectorAll('[data-tool]'))b.disabled=Boolean(blocking||review?.active&&(!['mask','maskErase','hand','zoom'].includes(b.dataset.tool)||['mask','maskErase'].includes(b.dataset.tool)&&!review.canRefine));
  if(review?.active){for(const id of ['newBtn','openBtn','saveBtn','importBtn','canvasBtn','exportBtn','undoBtn','redoBtn','projectName','settingsBtn','helpBtn'])$(id).disabled=true;
    for(const id of ['zoomIn','zoomOut','zoomValue','fitBtn','oneToOne'])$(id).disabled=false;
  }
  $('reviewBack').disabled=Boolean(review?.editing);$('tabLayers').disabled=Boolean(review?.editing);

}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  const use = document.createElementNS(svg.namespaceURI,'use'); use.setAttribute('href',`#i-${name}`); svg.append(use); svg.setAttribute('aria-hidden','true'); return svg;
}
function thumbFor(layer) {
  const canvas = document.createElement('canvas'); canvas.width=48; canvas.height=48; canvas.className='layer-thumb'; canvas.setAttribute('aria-label',`Миниатюра ${layer.name}`); canvas.setAttribute('role','img');
  if (layer.raster) {
    let cached=thumbnailCache.get(layer.raster);
    if(!cached){cached=C.makeCanvas(48,48);const ctx=cached.getContext('2d');ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';const s=Math.min(46/layer.width,46/layer.height);ctx.drawImage(layer.raster,(48-layer.width*s)/2,(48-layer.height*s)/2,layer.width*s,layer.height*s);thumbnailCache.set(layer.raster,cached);}
    canvas.getContext('2d').drawImage(cached,0,0);
  }
  return canvas;
}
function renderLayers() {
  const list = $('layerList'), focus = document.activeElement;
  const focusId=focus?.closest('.layer-row')?.dataset.id, focusAction=focus?.dataset.action;
  if(focusId)pendingLayerFocus={id:focusId,action:focusAction};
  const scroll = list.scrollTop; list.replaceChildren();
  [...doc.layers].reverse().forEach(layer=>{
    const index=doc.layers.findIndex(l=>l.id===layer.id);
    const row=document.createElement('div');row.className=`layer-row${layer.id===doc.activeId?' active':''}${!layer.visible?' layer-is-hidden':''}`;row.dataset.id=layer.id;row.setAttribute('role','listitem');row.tabIndex=layer.id===doc.activeId?0:-1;row.setAttribute('aria-label',`Слой ${index+1}: ${layer.name}${layer.visible?'':', скрыт'}${layer.locked?', заблокирован':''}`);row.draggable=!layer.locked && !busy && !stroke;
    const eye=document.createElement('button');eye.dataset.action='eye';eye.title=layer.visible?'Скрыть слой':'Показать слой';eye.setAttribute('aria-label',`${eye.title}: ${layer.name}`);eye.setAttribute('aria-pressed',String(layer.visible));eye.append(icon(layer.visible?'eye':'eyeoff'));
    const title=document.createElement('div');title.className='layer-title';const name=document.createElement('strong');name.textContent=layer.name;const sub=document.createElement('small');sub.textContent=`@Слой${index+1} · ${Math.round(layer.opacity*100)}%${!layer.visible?' · скрыт':''}`;title.append(name,sub);
    const lock=document.createElement('button');lock.dataset.action='lock';lock.title=layer.locked?'Разблокировать':'Заблокировать';lock.setAttribute('aria-label',`${lock.title} слой ${layer.name}`);lock.setAttribute('aria-pressed',String(layer.locked));lock.append(icon(layer.locked?'lock':'unlock'));
    const send=document.createElement('button');send.textContent='AI';send.dataset.action='ai';send.className='ai-send';send.title=layer.aiSend?'Разрешён для AI':'Не отправлять в AI';send.setAttribute('aria-label',`${send.title}: ${layer.name}`);send.setAttribute('aria-pressed',String(layer.aiSend));
    for(const b of [eye,lock,send]){b.disabled=busy||!!stroke;b.draggable=false;b.addEventListener('pointerdown',e=>e.stopPropagation());b.addEventListener('click',e=>{e.stopPropagation();const field=b===eye?'visible':b===lock?'locked':'aiSend';transaction(b===eye?'Видимость слоя':b===lock?'Блокировка слоя':'Участие слоя в AI',next=>{const l=next.layers.find(x=>x.id===layer.id);l[field]=!l[field];});});}
    row.append(eye,thumbFor(layer),title,lock,send);
    row.addEventListener('click',()=>selectLayer(layer.id));
    row.addEventListener('keydown',e=>{
      if(e.target!==row || !['ArrowUp','ArrowDown','Enter',' '].includes(e.key))return;
      e.preventDefault(); if(e.key==='Enter'||e.key===' '){selectLayer(layer.id);return;}
      const display=[...doc.layers].reverse(),p=display.findIndex(l=>l.id===layer.id),next=display[p+(e.key==='ArrowUp'?-1:1)];if(next){selectLayer(next.id);$('layerList').querySelector(`[data-id="${CSS.escape(next.id)}"]`)?.focus();}
    });
    row.addEventListener('dragstart',e=>{if(layer.locked||e.target!==row||busy||stroke){e.preventDefault();return;}rowDragId=layer.id;e.dataTransfer.setData('text/x-shtrih-layer',layer.id);e.dataTransfer.effectAllowed='move';});
    row.addEventListener('dragover',e=>{if(rowDragId){e.preventDefault();row.classList.add('drag-over');e.dataTransfer.dropEffect='move';}});
    row.addEventListener('dragleave',()=>row.classList.remove('drag-over'));
    row.addEventListener('drop',e=>{if(!rowDragId)return;e.preventDefault();e.stopPropagation();const id=rowDragId;rowDragId=null;reorderLayer(id,layer.id);});
    row.addEventListener('dragend',()=>{rowDragId=null;document.querySelectorAll('.drag-over').forEach(r=>r.classList.remove('drag-over'));});
    list.append(row);
  });
  list.scrollTop=scroll;
  if(pendingLayerFocus&&!busy&&!stroke){if(document.activeElement===document.body||!focus?.isConnected||focusId){const {id,action}=pendingLayerFocus,row=list.querySelector(`[data-id="${CSS.escape(id)}"]`);(action?row?.querySelector(`[data-action="${action}"]`):row)?.focus({preventScroll:true});}pendingLayerFocus=null;}
  $('layerCounter').textContent=`${doc.layers.length} / 8`;$('visibleCounter').textContent=`Видимы: ${doc.layers.filter(l=>l.visible).length} из ${doc.layers.length}`;
}
function selectLayer(id) {
  if(busy||stroke||doc.activeId===id)return;
  const next=C.cloneDocument(doc);next.activeId=id;doc=next;revision++;safeRefresh();requestRender();scheduleDraft();
}
async function reorderLayer(id,targetId) {
  return transaction('Порядок слоёв',next=>{
    const from=next.layers.findIndex(l=>l.id===id),to=next.layers.findIndex(l=>l.id===targetId);
    if(from<0||to<0||from===to)return false;
    if(next.layers.slice(Math.min(from,to),Math.max(from,to)+1).some(l=>l.locked))throw new Error('Перестановка затронет заблокированный слой. Сначала снимите замок.');
    const [item]=next.layers.splice(from,1);next.layers.splice(to,0,item);
  });
}
function requestRender() {
  renderRequest++;
  if(rendering){renderAgain=true;return;}
  rendering=true;try{requestAnimationFrame(renderFrame);}catch(error){rendering=false;throw error;}
}
async function renderFrame() {
  const token=renderRequest, model=previewDoc||doc;
  try {
    if(compositeDocument!==model){const fresh=await C.renderComposite(model);if(token!==renderRequest){fresh.width=1;fresh.height=1;renderAgain=true;return;}if(composite && composite!==fresh){composite.width=1;composite.height=1;}composite=fresh;compositeDocument=model;}
    paintView();
  } catch(e){status(errorMessage(e),'error');}
  finally {rendering=false;if(renderAgain){renderAgain=false;requestRender();}}
}
function sizeScreens() {
  const r=viewport.getBoundingClientRect(),dpr=Math.min(4,devicePixelRatio||1);
  const w=Math.max(1,Math.round(r.width*dpr)),h=Math.max(1,Math.round(r.height*dpr));
  if(viewCanvas.width!==w||viewCanvas.height!==h){viewCanvas.width=w;viewCanvas.height=h;overlayCanvas.width=w;overlayCanvas.height=h;}
  return {width:r.width,height:r.height,dpr};
}
const checker=C.makeCanvas(20,20);{const c=checker.getContext('2d');c.fillStyle='#50545d';c.fillRect(0,0,20,20);c.fillStyle='#616670';c.fillRect(0,0,10,10);c.fillRect(10,10,10,10);}
function paintView() {
  refreshBrushCursor();
  if(review?.active)return;
  const {width,height,dpr}=sizeScreens(),ctx=viewCanvas.getContext('2d');ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,width,height);
  ctx.save();ctx.beginPath();ctx.rect(view.panX,view.panY,doc.width*view.zoom,doc.height*view.zoom);ctx.clip(SELECTION_FILL_RULE);ctx.fillStyle=ctx.createPattern(checker,'repeat');ctx.fillRect(0,0,width,height);
  if(composite&&composite.width===doc.width&&composite.height===doc.height){ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';ctx.drawImage(composite,view.panX,view.panY,doc.width*view.zoom,doc.height*view.zoom);}ctx.restore();ctx.strokeStyle='#7a828e';ctx.lineWidth=1;ctx.strokeRect(view.panX-.5,view.panY-.5,doc.width*view.zoom+1,doc.height*view.zoom+1);
  $('zoomValue').textContent=`${Math.round(view.zoom*100)}%`;paintOverlay();
}
function maskCanvas(mask,w,h,tint=false) {
  const c=C.makeCanvas(w,h),ctx=c.getContext('2d'),data=ctx.createImageData(w,h);
  for(let i=0;i<mask.length;i++){const k=i*4;data.data[k]=tint?255:255;data.data[k+1]=tint?50:255;data.data[k+2]=tint?65:255;data.data[k+3]=mask[i];}ctx.putImageData(data,0,0);return c;
}
function extractAlpha(canvas) {const rgba=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data,a=new Uint8Array(canvas.width*canvas.height);for(let i=0;i<a.length;i++)a[i]=rgba[i*4+3];return a;}
function paintOverlay() {
  if(review?.active)return;
  const {width,height,dpr}=sizeScreens(),ctx=overlayCanvas.getContext('2d');ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,width,height);
  ctx.save();ctx.translate(view.panX,view.panY);ctx.scale(view.zoom,view.zoom);ctx.beginPath();ctx.rect(0,0,doc.width,doc.height);ctx.clip(SELECTION_FILL_RULE);
  const layer=active(previewDoc||doc),mask=layer?.mask;
  if(!mask&&!maskPreview&&maskOverlayCanvas){maskOverlayCanvas.width=1;maskOverlayCanvas.height=1;maskOverlayCanvas=null;maskOverlayRef=null;}
  if($('showMask').checked && (maskPreview || mask)) {
    if(mask && mask!==maskOverlayRef){maskOverlayRef=mask;if(maskOverlayCanvas){maskOverlayCanvas.width=1;maskOverlayCanvas.height=1;}maskOverlayCanvas=maskCanvas(mask,doc.width,doc.height,true);}
    ctx.save();ctx.globalAlpha=.48;
    if(stroke?.kind==='move' && stroke.origin.mask){ctx.translate(layer.x-stroke.origin.x,layer.y-stroke.origin.y);}
    ctx.drawImage(maskPreview||maskOverlayCanvas,0,0);ctx.restore();
  }
  const sel=stroke?.selection||selection;
  if(sel){
    ctx.beginPath();selectionPath(ctx,sel);ctx.lineWidth=1/view.zoom;ctx.strokeStyle='#111';ctx.stroke();ctx.setLineDash([5/view.zoom,5/view.zoom]);ctx.strokeStyle='#fff';ctx.stroke();ctx.setLineDash([]);
    // Eight screen-sized handles make the selection resizable without changing the photo.
    const handles=selectionHandles(sel),radius=4.5/view.zoom;ctx.lineWidth=1.25/view.zoom;
    const showHandles=(!stroke&&(tool==='rect'||tool==='lasso'))||stroke?.kind==='selectionResize'||stroke?.kind==='selectionMove';
    if(showHandles&&sel.type==='lasso'&&handles.length){const xs=handles.map(h=>h.x),ys=handles.map(h=>h.y),left=Math.min(...xs),right=Math.max(...xs),top=Math.min(...ys),bottom=Math.max(...ys);ctx.setLineDash([3/view.zoom,4/view.zoom]);ctx.strokeStyle='#4f8cff';ctx.strokeRect(left,top,right-left,bottom-top);ctx.setLineDash([]);}
    if(showHandles)for(const h of handles){ctx.beginPath();ctx.rect(h.x-radius,h.y-radius,radius*2,radius*2);ctx.fillStyle='#f5f8ff';ctx.fill();ctx.strokeStyle='#397ce8';ctx.stroke();}
  }
  ctx.restore();
}
function fitView() {const r=viewport.getBoundingClientRect();view.zoom=Math.max(.02,Math.min(2,(r.width-64)/doc.width,(r.height-64)/doc.height));view.panX=(r.width-doc.width*view.zoom)/2;view.panY=(r.height-doc.height*view.zoom)/2;paintView();}
function zoomAt(factor,x,y) {const next=Math.max(.02,Math.min(32,view.zoom*factor)),ratio=next/view.zoom;view.panX=x-(x-view.panX)*ratio;view.panY=y-(y-view.panY)*ratio;view.zoom=next;paintView();}
function screenPoint(e) {const r=viewport.getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top};}
function documentPoint(e) {const p=screenPoint(e);return {x:(p.x-view.panX)/view.zoom,y:(p.y-view.panY)/view.zoom,pressure:pointerPressure(e)};}
function clipPoint(p){return {x:Math.max(0,Math.min(doc.width,p.x)),y:Math.max(0,Math.min(doc.height,p.y)),pressure:p.pressure};}
function selectionBounds(sel){return boundsFor(sel,doc.width,doc.height);}
function setTool(name) {if(stroke||busy)return;const mobileOpen=document.body.classList.contains('mobile-tools-open');closeMobileTools(mobileOpen);$('importedHint').hidden=true;if(review?.active){if((name==='mask'||name==='maskErase')&&!review.editing){ai?.refineMask(name);return;}review.chooseTool(name);return;}tool=name;document.querySelectorAll('[data-tool]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.tool===tool)));updateToolContext();updateEnabled();refreshBrushCursor();}
function selectionCursor(p){
  if(!selection||!['rect','lasso'].includes(tool))return 'crosshair';
  const handle=hitSelectionHandle(selection,p,10/view.zoom);
  if(handle==='n'||handle==='s')return 'ns-resize';if(handle==='e'||handle==='w')return 'ew-resize';
  if(handle==='ne'||handle==='sw')return 'nesw-resize';if(handle==='nw'||handle==='se')return 'nwse-resize';
  return pointInSelection(selection,p)?'move':'crosshair';
}
function refreshBrushCursor(){
  const point=brushCursor?.position,layer=active();
  viewport.style.cursor=stroke?.kind==='hand'?'grabbing':spaceHeld||tool==='hand'?'grab':busy&&!stroke?'wait':tool==='move'?'move':tool==='picker'?'copy':tool==='zoom'?'zoom-in':tool==='rect'||tool==='lasso'?(point?selectionCursor(clipPoint(documentPoint(point))):'crosshair'):layer?.locked||!layer?.visible?'not-allowed':'crosshair';
  brushCursor?.refresh();
}

async function beginPointer(e) {
  if(review?.active || colorDocumentChange || e.button!==0 && e.button!==1 || busy || stroke || document.querySelector('dialog[open]') || isTextEntry(e.target) || e.target.closest?.('#emptyHint,#importedHint,button,a,summary'))return;
  if(!finishBrushColor())return;
  e.preventDefault();viewport.focus({preventScroll:true});if(busy||stroke)return;viewport.setPointerCapture(e.pointerId);
  const p=documentPoint(e),sp=screenPoint(e),chosen=spaceHeld||e.button===1?'hand':tool;
  if(chosen==='zoom'){zoomAt(e.altKey?.8:1.25,sp.x,sp.y);viewport.releasePointerCapture(e.pointerId);return;}
  if(chosen==='picker'){
    if(composite && p.x>=0&&p.y>=0&&p.x<doc.width&&p.y<doc.height){const rgb=composite.getContext('2d').getImageData(Math.floor(p.x),Math.floor(p.y),1,1).data;const color='#'+[...rgb.slice(0,3)].map(n=>n.toString(16).padStart(2,'0')).join('');await settingsChange({color});status(`Цвет ${color.toUpperCase()} · α ${rgb[3]}`);}viewport.releasePointerCapture(e.pointerId);return;
  }
  if(chosen==='hand'){stroke={kind:'hand',pointer:e.pointerId,start:sp,view:{...view}};viewport.style.cursor='grabbing';updateEnabled();ai?.setBusy(true);return;}
  if(chosen==='rect'||chosen==='lasso'){
    const start=clipPoint(p);
    if(selection&&!e.shiftKey){
      const handle=hitSelectionHandle(selection,start,10/view.zoom);
      if(handle){stroke={kind:'selectionResize',pointer:e.pointerId,start,handle,originSelection:selection.type==='rect'?{...selection}:{type:'lasso',points:selection.points.map(q=>({...q}))},selection};}
      else if(pointInSelection(selection,start)){stroke={kind:'selectionMove',pointer:e.pointerId,start,originSelection:selection.type==='rect'?{...selection}:{type:'lasso',points:selection.points.map(q=>({...q}))},selection};}
    }
    if(!stroke)stroke={kind:chosen,pointer:e.pointerId,start,selection:chosen==='rect'?{type:'rect',x:start.x,y:start.y,width:0,height:0}:{type:'lasso',points:[start]}};
    paintOverlay();updateEnabled();ai?.setBusy(true);return;
  }
  try {editable(active(),chosen==='move');}catch(err){status(errorMessage(err),'warning');viewport.releasePointerCapture(e.pointerId);return;}
  if(chosen==='move'){
    const next=C.cloneDocument(doc);stroke={kind:'move',pointer:e.pointerId,start:p,origin:{...active()},next};previewDoc=next;updateEnabled();ai?.setBusy(true);return;
  }
  const isMask=chosen==='mask'||chosen==='maskErase';
  if(isMask && !active().mask && doc.layers.reduce((n,l)=>n+(l.mask?.length||0),0)+doc.width*doc.height>33554432){status('Превышен общий бюджет масок: 33 554 432 пикселя. Очистите ненужную маску.','error');viewport.releasePointerCapture(e.pointerId);return;}
  const s={kind:isMask?'mask':'paint',tool:chosen,color:doc.settings.color,pointer:e.pointerId,start:p,queued:[p],origin:active(),next:C.cloneDocument(doc),ready:null,ending:false,brushStroke:createBrushStroke()};stroke=s;setBusy(true,'Подготовка кисти…');
  s.ready=(async()=>{
    const l=active(s.next);
    if(isMask){s.canvas=l.mask?maskCanvas(l.mask,doc.width,doc.height,true):C.makeCanvas(doc.width,doc.height);s.inverse=new DOMMatrix();maskPreview=s.canvas;}
    else {s.canvas=l.raster?C.cloneCanvas(await C.getAdjustedRaster(l)):C.makeCanvas(l.width,l.height);l.raster=s.canvas;l.original=null;l.adjust={...C.DEFAULT_ADJUST};s.inverse=C.matrixFor(l).inverse();}
    s.ctx=s.canvas.getContext('2d');s.ctx.save();if(selection){s.ctx.beginPath();selectionPath(s.ctx,selection,s.inverse);s.ctx.clip(SELECTION_FILL_RULE);}
    previewDoc=s.next;
    if(!s.cancelled)for(const point of s.queued)drawStrokePoint(s,point);s.queued=[];s.initialized=true;setBusy(false);invalidatePreview();
  })().catch(err=>{s.failed=err;status(errorMessage(err),'error');});
}
function drawStrokePoint(s,p,final=false) {
  // Explicit homogeneous coordinates are DOMPointInit defaults in browsers and
  // keep the native Canvas test adapter faithful to that contract.
  const point=s.inverse.transformPoint({x:p.x,y:p.y,z:0,w:1});
  const scale=s.kind==='mask'?1:s.origin.scale;
  const hardness=s.tool==='soft'?Math.min(.45,doc.settings.hardness/100):doc.settings.hardness/100;
  s.last=drawBrushSegment(s.ctx,{stroke:s.brushStroke,final,from:s.last||null,to:point,size:doc.settings.brushSize/scale,pressure:p.pressure??1,hardness,opacity:s.kind==='mask'?1:doc.settings.brushOpacity/100,color:s.kind==='mask'?'#ff3241':s.color,erase:['eraser','maskErase'].includes(s.tool)});
}
function invalidatePreview(){compositeDocument=null;requestRender();}
function movePointer(e) {
  const p=documentPoint(e);$('pointerInfo').textContent=`${Math.floor(p.x)}, ${Math.floor(p.y)} px`;
  const s=stroke;if(!s||s.pointer!==e.pointerId||s.ending){if(!s&&!busy&&(tool==='rect'||tool==='lasso'))viewport.style.cursor=selectionCursor(clipPoint(p));return;}
  if(s.kind==='hand'){const q=screenPoint(e);view.panX=s.view.panX+q.x-s.start.x;view.panY=s.view.panY+q.y-s.start.y;paintView();return;}
  if(s.kind==='selectionResize'){
    s.selection=resizeSelection(s.originSelection,s.handle,p,doc.width,doc.height);selection=s.selection;paintOverlay();updateEnabled();return;
  }
  if(s.kind==='selectionMove'){
    s.selection=moveSelection(s.originSelection,s.start,p,doc.width,doc.height);selection=s.selection;paintOverlay();updateEnabled();return;
  }
  if(s.kind==='rect'||s.kind==='lasso'){
    const samples=s.kind==='lasso'?e.getCoalescedEvents?.():null;
    for(const sample of samples?.length?samples:[e])s.selection=updateGesture(s.selection,s.start,documentPoint(sample),doc.width,doc.height,{spacing:.75/view.zoom});
    paintOverlay();return;
  }
  if(s.kind==='move'){const l=active(s.next);l.x=s.origin.x+p.x-s.start.x;l.y=s.origin.y+p.y-s.start.y;invalidatePreview();return;}
  const coalesced=e.getCoalescedEvents?.(),samples=coalesced?.length?coalesced:[e];
  for(const sample of samples){const q=documentPoint(sample);if(!s.initialized){if(s.queued.length>=8192)throw new Error('Слишком много точек во время подготовки кисти. Штрих отменён; дождитесь освобождения ресурсов.');s.queued.push(q);}else drawStrokePoint(s,q);}
  if(s.initialized){if(s.kind==='mask')paintOverlay();else invalidatePreview();}
}
async function endPointer(e,cancel=false) {
  const s=stroke;if(!s||s.pointer!==e.pointerId||s.ending)return;s.ending=true;if(cancel){s.cancelled=true;if(s.queued)s.queued=[];}
  try {
    if(s.ready)await s.ready;
    if(s.failed)throw s.failed;
    if(cancel){if(s.kind==='selectionResize'||s.kind==='selectionMove')selection=s.originSelection;status('Действие отменено.');return;}
    if(s.kind==='rect'||s.kind==='lasso'){s.selection=updateGesture(s.selection,s.start,documentPoint(e),doc.width,doc.height,{final:true});const b=selectionBounds(s.selection);selection=b?s.selection:null;status(selection?`Выделено ${b.width} × ${b.height} px. Маркеры меняют размер; внутри можно переместить.`:'Выделение снято.');return;}
    if(s.kind==='selectionResize'||s.kind==='selectionMove'){
      const p=clipPoint(documentPoint(e));selection=s.kind==='selectionResize'?resizeSelection(s.originSelection,s.handle,p,doc.width,doc.height):moveSelection(s.originSelection,s.start,p,doc.width,doc.height);
      const b=selectionBounds(selection);status(b?`Выделение изменено: ${b.width} × ${b.height} px.`:'Выделение снято.');return;
    }
    if(s.kind==='hand')return;
    setBusy(true,'Завершение операции…');
    if((s.kind==='paint'||s.kind==='mask')&&s.initialized){const end=documentPoint(e);if(e.pointerType==='pen'&&e.pressure===0)end.pressure=s.brushStroke.pressure;drawStrokePoint(s,end,true);}
    if(s.kind==='move'){
      const l=active(s.next);if(l.x===s.origin.x&&l.y===s.origin.y)return;
      if(s.origin.mask){const delta=C.matrixFor(l).multiply(C.matrixFor(s.origin).inverse());l.mask=await C.transformMaskSafe(s.origin.mask,doc.width,doc.height,delta);}
    }else if(s.kind==='mask'){s.ctx.restore();active(s.next).mask=extractAlpha(s.canvas);}
    else s.ctx.restore();
    await commit(s.next,s.kind==='move'?'Перемещение слоя':s.kind==='mask'?'Изменение маски':'Штрих');
  }catch(err){status(errorMessage(err),'error');}
  finally {if(s.canvas&&!doc.layers.some(l=>l.raster===s.canvas)){s.canvas.width=1;s.canvas.height=1;}stroke=null;previewDoc=null;maskPreview=null;setBusy(false);compositeDocument=null;safeRefresh();requestRender();scheduleDraft();try{if(viewport.hasPointerCapture(e.pointerId))viewport.releasePointerCapture(e.pointerId);}catch{}refreshBrushCursor();}
}

function pointerHandler(fn){return e=>{const recover=async error=>{try{if(stroke&&!stroke.ending)await endPointer(e,true);}catch{stroke=null;previewDoc=null;maskPreview=null;setBusy(false);safeRefresh();requestRender();}finally{status(errorMessage(error),'error');}};try{Promise.resolve(fn(e)).catch(recover);}catch(error){recover(error);}};}

function normalizeBrushColor(value) {return typeof value==='string'&&/^#[0-9a-f]{6}$/i.test(value)?value.toLowerCase():null;}
function syncBrushColor(reconcile=false) {
  const input=$('color');
  // A native dialog may restore the control on Cancel without an input event.
  // Refresh/unblocking must observe that restoration, not overwrite it with a
  // stale preview. Explicit queue/reset calls, in contrast, own the UI value.
  if(reconcile&&pendingBrushColor){
    const current=normalizeBrushColor(input.value);
    if(current!==pendingBrushColor.value)pendingBrushColor=current&&current!==pendingBrushColor.base&&current!==normalizeBrushColor(doc.settings.color)?{...pendingBrushColor,value:current,confirmed:false}:null;
  }
  const value=pendingBrushColor?.value||normalizeBrushColor(doc.settings.color);
  if(normalizeBrushColor(input.value)!==value)input.value=value;
  input.dataset.pending=String(!!pendingBrushColor);
  input.title=pendingBrushColor?(pendingBrushColor.confirmed?'Цвет ожидает завершения текущей операции.':'Предварительный цвет: подтвердите выбор или начните новый штрих.'):'Цвет новых мазков';
}
function resetBrushColor() {pendingBrushColor=null;syncBrushColor();}
function queueBrushColor(value,confirmed=true) {
  const color=normalizeBrushColor(value);
  if(colorDocumentChange||review?.active||!color){resetBrushColor();return false;}
  confirmed=confirmed||pendingBrushColor?.value===color&&pendingBrushColor.confirmed;
  // Even the old committed color can be the last requested value while an
  // asynchronous mixed-settings transaction is preparing another color.
  pendingBrushColor=color===normalizeBrushColor(doc.settings.color)&&!busy&&!stroke?null:{value:color,confirmed:!!confirmed,base:pendingBrushColor?.base||normalizeBrushColor(doc.settings.color)};
  syncBrushColor();
  return confirmed?flushBrushColor():true;
}
function flushBrushColor() {
  syncBrushColor(true);
  if(!pendingBrushColor)return true;
  if(!busy&&!stroke&&pendingBrushColor.value===normalizeBrushColor(doc.settings.color)){resetBrushColor();return true;}
  if(!pendingBrushColor.confirmed||busy||stroke||colorDocumentChange||review?.active)return false;
  const color=pendingBrushColor.value;pendingBrushColor=null;
  try{
    if(color!==normalizeBrushColor(doc.settings.color)){
      const next=C.cloneDocument(doc);next.settings.color=color;C.validateDocument(next);
      // A color edit only retains metadata, never a new raster. If preflight
      // nevertheless fails, reject it instead of opening an async budget dialog
      // between pointerdown and the first stamp.
      if(!history.canRecord(doc,next))throw new Error('Недостаточно бюджета истории для изменения цвета. Цвет восстановлен.');
      publishCommit(next,'Цвет кисти',false,revision);
      status('Цвет кисти изменён.');
    }
    syncBrushColor();return true;
  }catch(error){resetBrushColor();status(errorMessage(error),'error');return false;}
}
function finishBrushColor() {
  // Read the control again: native Cancel can restore its original value
  // without another input event. Do not revive a stale preview on blur/draw.
  syncBrushColor(true);
  return pendingBrushColor?queueBrushColor($('color').value,true):true;
}
function brushColorEvent(event) {return event.type==='blur'?finishBrushColor():queueBrushColor(event.target.value,event.type!=='input');}
async function settingsChange(patch) {
  if(Object.hasOwn(patch,'color')){
    if(Object.keys(patch).length===1)return queueBrushColor(patch.color);
    // Keep programmatic mixed settings atomic, as before.
    const color=normalizeBrushColor(patch.color);resetBrushColor();if(!color)return false;patch={...patch,color};
  }
  return transaction('Параметры инструмента',next=>{Object.assign(next.settings,patch);});
}
async function geometryChange(patch) {
  return transaction('Трансформация слоя',async next=>{const l=editable(active(next),true),before={...l};Object.assign(l,patch);if(!Number.isFinite(l.scale)||l.scale<.000001||l.scale>10000)throw new Error('Масштаб должен быть от 0,0001% до 1 000 000%.');if(l.mask)l.mask=await C.transformMaskSafe(l.mask,doc.width,doc.height,C.matrixFor(l).multiply(C.matrixFor(before).inverse()));},{estimate:active().mask?.byteLength||0});
}
async function clearPixels() {
  try{editable();}catch(e){status(errorMessage(e),'warning');return;}
  if(!await ask(selection?'Удалить пиксели активного слоя внутри выделенной области?':'Очистить все пиксели активного слоя?','Очистка слоя','Очистить'))return;
  await transaction('Очистка пикселей',async next=>{const l=editable(active(next));if(!l.raster)return false;if(!selection){l.raster=null;l.original=null;l.adjust={...C.DEFAULT_ADJUST};return;}
    const c=C.cloneCanvas(await C.getAdjustedRaster(l)),ctx=c.getContext('2d');ctx.beginPath();selectionPath(ctx,selection,C.matrixFor(l).inverse());ctx.clip(SELECTION_FILL_RULE);ctx.clearRect(0,0,c.width,c.height);l.raster=c;l.original=null;l.adjust={...C.DEFAULT_ADJUST};
  },{estimate:layerBytes(active())});
}
async function importFiles(fileList) {
  const files=Array.from(fileList||[]);if(!files.length)return;
  if(files.length>8){status('За один раз можно импортировать не более 8 изображений. Проект не изменён.','error');return;}
  const untouchedWelcome=workspaceMode==='welcome'&&documentOrigin==='starter'&&firstImportAutoSizeEligible;
  const undoneDirectImport=workspaceMode==='editing'&&documentOrigin==='direct-import'&&firstImportAutoSizeEligible&&history.future.at(-1)?.label==='Импорт изображений'&&!doc.layers.some(l=>l.raster||l.original||l.mask);
  const starter=untouchedWelcome||undoneDirectImport;
  let replace=false, replaceStarter=starter, autoFitPhoto=starter&&files.length===1;
  if(doc.layers.length+files.length>8&&!replaceStarter){
    if(doc.layers.length===1&&!active().raster&&!active().mask&&!active().locked)replaceStarter=await ask('Чтобы импортировать все 8 изображений, начальный пустой слой будет заменён. Продолжить?','Импорт восьми слоёв','Импортировать');
    else if(files.length===1&&!active().locked)replace=await ask('В проекте уже 8 слоёв. Можно заменить выбранный слой этим изображением. Чтобы добавить его отдельно, сначала удалите или объедините слои.','Лимит слоёв','Заменить выбранный');
    if(!replace&&!replaceStarter){status('Недостаточно свободных слоёв. Импорт отменён без изменений.','warning');return;}
  }
  const total=files.reduce((n,f)=>n+f.size,0);
  if(files.some(f=>f.size>32*MiB)||total>128*MiB){status('Лимит импорта: 32 МиБ на файл, 128 МиБ на пакет.','error');return;}
  if(originalsBytes()+total-(replace?(active().original?.size||0):0)>192*MiB){status('Оригиналы превысят бюджет 192 МиБ. Сначала сохраните проект и освободите место.','error');return;}
  let imported=false;importingFirstPhoto=autoFitPhoto;
  try{imported=await transaction(replace?'Замена изображения':'Импорт изображений',async(next,policy)=>{
    const decoded=[];
    try {
      let newBytes=total;
      for(const f of files){policy.signal.throwIfAborted();const metadata=C.inspectImage(new Uint8Array(await f.arrayBuffer()));C.checkDimensions(metadata.width,metadata.height);newBytes+=metadata.width*metadata.height*4;}
      if(newBytes>96*MiB){
        if(!await ask(`Входные растры и оригиналы потребуют около ${(newBytes/MiB).toFixed(0)} МиБ. Это больше бюджета истории 96 МиБ. Импорт можно выполнить без отмены, очистив Undo/Redo. Продолжить?`,'Тяжёлый импорт','Импортировать без отмены'))return false;
        policy.allowUntracked=true;
      }
      for(const f of files){policy.signal.throwIfAborted();$('busyText').textContent=`Проверка ${decoded.length+1} из ${files.length}…`;decoded.push(await C.decodeImage(f,{maxBytes:32*MiB,maxSide:4096,maxPixels:16777216}));}
      if(replace)editable(active(next),true);
      // A single first photo becomes the native canvas: no hidden 1920×1080
      // frame, no downscaling, and no extra empty starter layer.
      if(autoFitPhoto){next.width=decoded[0].width;next.height=decoded[0].height;}
      const newLayers=decoded.map((d,i)=>{const l=C.createLayer(d.width,d.height,files[i].name.replace(/\.[^.]*$/,'').slice(0,100)||'Изображение');l.raster=d.canvas;l.original=files[i];l.x=next.width/2;l.y=next.height/2;l.scale=autoFitPhoto?1:Math.min(next.width/d.width,next.height/d.height);return l;});
      if(replace){const index=next.layers.findIndex(l=>l.id===next.activeId);next.layers[index]=newLayers[0];}else if(replaceStarter)next.layers=newLayers;else next.layers.push(...newLayers);
      next.activeId=newLayers.at(-1).id;
    }catch(e){for(const d of decoded){d.canvas.width=1;d.canvas.height=1;}throw e;}
  });}finally{importingFirstPhoto=false;}
  if(imported){workspaceMode='editing';documentOrigin=autoFitPhoto?'direct-import':'imported';firstImportAutoSizeEligible=autoFitPhoto;setMobileView('canvas');$('emptyHint').hidden=true;$('importedHint').hidden=true;viewport.focus({preventScroll:true});if(!onboardingImportHintShown){$('importedHint').hidden=false;onboardingImportHintShown=true;}if(autoFitPhoto){fitView();status(`Холст подстроен под фото: ${doc.width} × ${doc.height} px. Исходный растр сохранён.`);}pickerReturnFocus=null;safeRefresh();}
  else if(pickerReturnFocus?.isConnected){pickerReturnFocus.focus({preventScroll:true});pickerReturnFocus=null;}
}
async function newProject() {
  if(busy||stroke||colorDocumentChange)return;
  colorDocumentChange=true;resetBrushColor();updateEnabled();
  try{
    if(!await confirmLeave())return;
    doc=C.createDocument();history.clear();selection=null;revision++;manualRevision=-1;resetPersistence(-1);workspaceMode='editing';documentOrigin='created';firstImportAutoSizeEligible=false;compositeDocument=null;safeRefresh();fitView();requestRender();scheduleDraft();viewport.focus({preventScroll:true});status('Новый прозрачный холст 1920 × 1080.');
  }finally{colorDocumentChange=false;resetBrushColor();updateEnabled();}
}
async function confirmLeave() {
  if(revision===manualRevision)return true;
  return ask('Сохранение текущей ревизии в отдельном файле не подтверждено. Сначала скачайте проект и подтвердите получение файла. Черновик не заменяет отдельную копию. Продолжить и заменить документ?', 'Несохранённые изменения','Продолжить без подтверждённой копии');
}
function resetPersistence(confirmed=manualRevision){resetBrushColor();C.clearAdjustmentCache();projectSave.reset(confirmed);hasConfirmedProjectDownload=false;draftEpoch++;draftScheduler?.reset();draftSnapshotError=null;}
async function confirmProjectDownload(){
  const pending=projectSave.pending;if(!pending)return;
  if(await ask(`Подтвердите, что файл «${pending.name}» ревизии ${pending.revision} действительно получен и доступен на диске. Отмена скачивания не является сохранением. Более поздние правки остаются несохранёнными.`, 'Проверка файла проекта','Подтвердить получение')){
    if(projectSave.confirm(pending.token)){manualRevision=projectSave.confirmedRevision;hasConfirmedProjectDownload=true;status(`Получение файла подтверждено для ревизии ${manualRevision}.`);}
  }
  updateDraftLabel();if(!projectSave.pending)$('saveBtn').focus({preventScroll:true});
}
async function openProjectFile(file) {
  if(!file||busy||stroke||colorDocumentChange)return false;
  colorDocumentChange=true;resetBrushColor();updateEnabled();
  let published=false;
  try {
    if(!await confirmLeave())return false;
    const legacy=/\.shtrih$/i.test(file.name);
    if(legacy&&!await ask(LEGACY_WARNING,'Импорт старого проекта','Импортировать'))return false;
    setBusy(true,'Проверка проекта…');
    const next=legacy?await importLegacy(file):await decodeProject(file);C.validateDocument(next);
    doc=next;history.clear();selection=null;revision++;manualRevision=legacy?-1:revision;resetPersistence();
    workspaceMode='editing';documentOrigin='opened';firstImportAutoSizeEligible=false;compositeDocument=null;published=true;
    try{const uiError=safeRefresh();fitView();requestRender();scheduleDraft();setMobileView('canvas');$('emptyHint').hidden=true;viewport.focus({preventScroll:true});if(uiError)status(`Проект открыт; интерфейс обновлён не полностью: ${errorMessage(uiError)}`,'warning');else status(legacy?'Проект legacy открыт. Скачайте его в формате .shtrih-lite.':'Проект проверен и открыт.');}
    catch(uiError){status(`Проект открыт; обновление интерфейса или черновика не завершено. ${errorMessage(uiError)}`,'warning');}
    pickerReturnFocus=null;return true;
  }
  catch(e){if(published)status(`Проект открыт; последующая операция не завершилась: ${errorMessage(e)}.`,'warning');else{status(`Проект не открыт: ${errorMessage(e)} Текущий документ не изменён.`,'error');if(pickerReturnFocus?.isConnected)pickerReturnFocus.focus({preventScroll:true});pickerReturnFocus=null;}return false;}
  finally{colorDocumentChange=false;resetBrushColor();setBusy(false);}
}
function chooseImageFiles(invoker){pickerReturnFocus=invoker;$('imageFiles').click();}
function chooseProjectFile(invoker){pickerReturnFocus=invoker;$('projectFile').click();}
function restorePickerFocus(){if(pickerReturnFocus?.isConnected)pickerReturnFocus.focus({preventScroll:true});pickerReturnFocus=null;}
export function download(blob,name) {
  const url=URL.createObjectURL(blob);downloadURLs.add(url);const a=document.createElement('a');a.href=url;a.download=C.sanitizeFilename(name);a.hidden=true;document.body.append(a);a.click();a.remove();setTimeout(()=>{URL.revokeObjectURL(url);downloadURLs.delete(url);},60000);
}
async function saveProject() {
  if(busy||stroke||colorDocumentChange||!finishBrushColor())return;setBusy(true,'Подготовка файла проекта…');const snapshot=C.cloneDocument(doc),savedRevision=revision;
  try {const blob=await encodeProject(snapshot);download(blob,`${snapshot.name}.shtrih-lite`);projectSave.initiated(savedRevision,`${snapshot.name}.shtrih-lite`);const version=new TextDecoder().decode(await blob.slice(0,8).arrayBuffer()).endsWith('2')?(snapshot.layers.some(l=>l.original&&l.blobMatchesRaster===false)?'v2 (текущий растр и оригинал сохранены отдельно; открывайте в этой сборке)':'v2 (нужна версия приложения 1.4.0+)'):'v1';status(`Скачивание начато — проверьте файл проекта ${version}. После проверки подтвердите получение.`);}
  catch(e){status(errorMessage(e),'error');}finally{setBusy(false);updateDraftLabel();}
}
function openExport() {$('exportName').value=doc.name;$('exportDescription').textContent=`Полный размер ${doc.width} × ${doc.height} px. Видимых слоёв: ${doc.layers.filter(l=>l.visible).length}.`;showDialog('exportDialog');}
async function exportComposition() {
  if(busy||stroke||colorDocumentChange||!finishBrushColor())return;$('exportDialog').close();setBusy(true,'Экспорт в полном разрешении…');
  let canvas;
  try {
    canvas=await C.renderComposite(doc);const mime=$('exportFormat').value;
    if(mime==='image/jpeg'){const white=C.makeCanvas(doc.width,doc.height),ctx=white.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,white.width,white.height);ctx.imageSmoothingEnabled=false;ctx.drawImage(canvas,0,0);canvas.width=1;canvas.height=1;canvas=white;}
    const blob=await C.canvasBlob(canvas,mime,1);
    if(mime==='image/webp'){
      if(blob.type!=='image/webp')throw new Error('Браузер не подтвердил WebP. Используйте PNG без потерь.');
      const check=await C.decodeImage(blob,{maxBytes:80*MiB,maxSide:4096,maxPixels:16777216}),a=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data,b=check.canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;let equal=a.length===b.length;
      for(let i=0;equal&&i<a.length;i++)if(a[i]!==b[i])equal=false;
      check.canvas.width=1;check.canvas.height=1;if(!equal)throw new Error('WebP этого браузера меняет пиксели. Lossless не подтверждён; выберите PNG.');
    }
    const extension=mime==='image/jpeg'?'jpg':mime==='image/webp'?'webp':'png';download(blob,`${$('exportName').value||doc.name}.${extension}`);status(`Экспорт изображения: скачивание ${extension.toUpperCase()} ${doc.width} × ${doc.height} начато — проверьте файл${mime==='image/jpeg'?' · JPEG с потерями':''}.`);
  }catch(e){status(errorMessage(e),'error');}finally{if(canvas){canvas.width=1;canvas.height=1;}setBusy(false);}
}
async function cutoutSelection(){
  const sel=selection,b=selectionBounds(sel),rev=revision;if(!b||busy||stroke||review?.active)return;
  if(doc.layers.length>=8){status('Все 8 слоёв заняты. Скачайте PNG выделения или освободите слот.','warning');return;}
  if(!await ask(`Вырезать видимое изображение по контуру, оставив прозрачность снаружи? Создастся новый слой ${b.width} × ${b.height} px, холст уменьшится до этих размеров. Исходные слои останутся в проекте, но будут скрыты; их маски перейдут в новые координаты. Ctrl+Z вернёт прежний холст и видимость (в пределах бюджета истории).`,'Вырезать по контуру','Вырезать'))return;
  if(revision!==rev||selection!==sel){status('Проект или выделение изменились. Повторите действие.','warning');return;}
  const estimate=b.width*b.height*4+doc.layers.reduce((n,l)=>n+(l.mask?.byteLength||0),0)+16384;
  const done=await transaction('Вырезание по контуру',async(next,{signal})=>{Object.assign(next,await makeCutoutDocument(next,sel,{signal}));},{estimate});
  if(done){selection=null;safeRefresh();fitView();status(`Вырезано по контуру: ${b.width} × ${b.height} px. Исходные слои сохранены скрытыми.`);}
}
async function exportSelection(){
  if(busy||stroke||review?.active||!selection)return;
  const sel=selection,model=C.cloneDocument(doc);let canvas;const current={cancelled:false,controller:new AbortController()};operation=current;setBusy(true,'PNG выделения…');
  try{({canvas}=await renderSelection(model,sel,{signal:current.controller.signal}));const b=await C.canvasBlob(canvas);if(!current.cancelled){download(b,`${model.name} — выделение.png`);status(`Скачивание PNG выделения ${canvas.width} × ${canvas.height} px начато. Проект не изменён.`);}else status('Скачивание отменено. Проект не изменён.');}
  catch(e){status(errorMessage(e),e?.name==='AbortError'?'info':'error');}
  finally{if(canvas){canvas.width=1;canvas.height=1;}if(operation===current)operation=null;setBusy(false);safeRefresh();}
}
// Scan only the active raster's alpha. The frozen document/revision/target must
// survive every yield, the preview dialog and the subsequent preparation.
async function inspectActivePhoto(visible=false){
  if(busy||stroke||review?.active||colorDocumentChange)return null;
  const base=doc,rev=revision,source=active(),id=source?.id;
  const current=()=>doc===base&&revision===rev&&doc.activeId===id;
  const job={cancelled:false,controller:new AbortController()};operation=job;
  setBusy(true,'Проверка прозрачных полей…');
  try{
    const options={signal:job.controller.signal,isCurrent:current};
    const info=visible?await visiblePhotoCanvasInfo(base,id,options):photoCanvasInfo(base,id);
    const bounds=visible?info.bounds:await alphaBounds(source.raster,options);
    if(!bounds)throw new Error('Растр полностью прозрачен: видимая область отсутствует. Документ не изменён.');
    options.signal.throwIfAborted();
    if(!current())throw new Error('Проект или выбранный слой изменились. Повторите действие.');
    return {base,rev,source,id,info,bounds,current};
  }finally{if(operation===job)operation=null;setBusy(false);}
}
async function fitCanvasToActivePhoto(){
  let inspected;
  try{inspected=await inspectActivePhoto();}catch(e){status(errorMessage(e),e?.name==='AbortError'?'info':'warning');return false;}
  if(!inspected)return false;
  const {base,rev,source,id,info,bounds,current}=inspected;
  if(!current()){status('Проект или выбранный слой изменились. Повторите действие.','warning');return false;}
  const margins=bounds.x!==0||bounds.y!==0||bounds.width!==info.width||bounds.height!==info.height;
  const visibleSize=`Видимая область: ${bounds.width} × ${bounds.height} px.`;
  if(info.width===base.width&&info.height===base.height&&source.x===base.width/2&&source.y===base.height/2&&source.scale===1&&source.rotation===0&&!source.flipX&&!source.flipY){
    const diagnostic=`Холст совпадает с полным растром: ${info.width} × ${info.height} px. ${visibleSize} ${margins?'Внутри есть прозрачные поля.':'Прозрачных полей по краям нет.'}`;
    status(diagnostic,margins?'warning':'info');
    // The existing full-raster command remains a no-op here. Trimming is an
    // explicitly named, separately confirmed operation, never an implicit fit.
    return margins?trimCanvasToActivePhoto({diagnostic}):false;
  }
  if(!await ask(`Установить холст ${info.width} × ${info.height} px по полному растру выбранного слоя? Фото будет размещено по центру в масштабе 100% без поворота и отражения. Остальные слои сохранятся и сместятся вместе с центром холста. ${visibleSize}${margins?' Прозрачные поля внутри растра сохранятся. Для их удаления есть отдельная команда «Убрать прозрачные поля».':''}`, 'Холст по фото — полный растр', 'Подогнать холст'))return false;
  if(!current()){status('Проект или выбранный слой изменились. Повторите действие.','warning');return false;}
  const estimate=base.layers.reduce((n,l)=>n+(l.mask?.byteLength||0),0);
  const done=await transaction('Холст по полному растру фото',async next=>{Object.assign(next,await fitCanvasToPhotoDocument(next,id));},{estimate});
  if(done){fitView();status(`Холст по полному растру: ${info.width} × ${info.height} px. ${visibleSize}${margins?' Прозрачные поля сохранены; их можно убрать отдельной командой.':' Пиксели растра не масштабировались.'}`);}
  return done;
}
async function trimCanvasToActivePhoto({diagnostic=''}={}){
  let inspected;
  try{inspected=await inspectActivePhoto(true);}catch(e){status(`${diagnostic}${diagnostic?' ':''}${errorMessage(e)}`,e?.name==='AbortError'?'info':'warning');return false;}
  if(!inspected)return false;
  const {base,rev,id,info,current}=inspected;
  if(!current()){status('Проект или выбранный слой изменились. Обрезка отменена; повторите действие.','warning');return false;}
  if(info.noOp){status(`Прозрачных полей по краям нет. Холст уже совпадает с видимой областью ${info.width} × ${info.height} px.`);return false;}
  const message=`${diagnostic}${diagnostic?'\n\n':''}Полный растр: ${info.rasterWidth} × ${info.rasterHeight} px. Видимая область (alpha > 0): ${info.width} × ${info.height} px, X=${info.bounds.x}, Y=${info.bounds.y}.\nХолст: ${info.oldWidth} × ${info.oldHeight} → ${info.width} × ${info.height} px.\n\nУбрать прозрачные поля? Будет создан растр без масштабирования, с сохранением RGBA внутри указанных границ. Остальные слои сместятся вместе с ним; их растры сохранятся, но часть композиции может оказаться за новым холстом. Исходный файл слоя, если есть, сохраняется отдельно в проекте. AI-оригиналы остаются во вкладке AI и скачиваются отдельно. Действие можно отменить.`;
  if(!await ask(message,'Убрать прозрачные поля','Убрать поля'))return false;
  if(!current()){status('Проект или выбранный слой изменились. Обрезка отменена; повторите действие.','warning');return false;}
  const job={cancelled:false,controller:new AbortController()};operation=job;
  let next=null,committed=false;
  setBusy(true,'Убираем прозрачные поля…');
  try{
    next=await cropCanvasToVisiblePhotoDocumentSafe(base,id,{signal:job.controller.signal,isCurrent:current});
    job.controller.signal.throwIfAborted();
    if(!current())throw new Error('Проект или выбранный слой изменились. Обрезка отменена.');
    C.validateDocument(next);
    // This operation must retain Undo; it never falls back to an untracked edit.
    if(!history.canRecord(base,next))throw new Error('Для обрезки недостаточно бюджета Undo (96 МиБ). Документ не изменён. Сохраните проект и освободите ресурсы.');
    committed=publishCommit(next,'Убрать прозрачные поля',false,rev);
    if(committed){
      try{fitView();status(`Прозрачные поля удалены: ${info.oldWidth} × ${info.oldHeight} → ${info.width} × ${info.height} px. RGBA сохранены без масштабирования. Оригинальные файлы сохранены; доступна отмена.`);}
      catch(e){status(`Обрезка применена, доступна отмена. Обновление экрана не завершено: ${errorMessage(e)}`,'warning');}
    }
    return committed;
  }catch(e){status(errorMessage(e),e?.name==='AbortError'?'info':'error');return false;}
  finally{
    if(next&&!committed){const raster=next.layers.find(l=>l.id===id)?.raster;if(raster&&!base.layers.some(l=>l.raster===raster)&&!doc.layers.some(l=>l.raster===raster)){raster.width=1;raster.height=1;}}
    if(operation===job)operation=null;setBusy(false);safeRefresh();
  }
}

async function resizeCanvas(width,height,placement='preserve',crop=null) {
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width>4096||height>4096){status('Размеры холста должны быть целыми числами от 1 до 4096.','error');return;}
  const oldW=doc.width,oldH=doc.height,count=doc.layers.filter(l=>l.mask).length;
  if(width*height*count>33554432){status('Новый размер превысит общий бюджет масок. Сначала очистите ненужные маски.','error');return;}
  const changedCanvas=await transaction(crop?'Обрезка холста':'Размер холста',async next=>{
    if(placement==='scale'&&next.layers.some(l=>l.locked))throw new Error('Для масштабирования размещения сначала разблокируйте слои.');
    const factor=placement==='scale'?Math.min(width/oldW,height/oldH):1,dx=crop?-crop.x:placement==='scale'?(width-oldW*factor)/2:0,dy=crop?-crop.y:placement==='scale'?(height-oldH*factor)/2:0;
    const matrix=new DOMMatrix().translate(dx,dy).scale(factor);
    for(const l of next.layers){l.x=l.x*factor+dx;l.y=l.y*factor+dy;l.scale*=factor;if(l.mask)l.mask=await C.transformMaskSafe(l.mask,oldW,oldH,matrix,width,height);}
    next.width=width;next.height=height;
  },{estimate:doc.layers.reduce((n,l)=>n+(l.mask?.byteLength||0),0)});
  if(changedCanvas){selection=null;fitView();safeRefresh();}
}
async function maskAction(action) {
  return transaction('Изменение маски',next=>{
    const l=editable(active(next)),pixels=next.width*next.height;
    if(action==='clear'){l.mask=null;return;}
    if(!l.mask&&next.layers.reduce((n,x)=>n+(x.mask?.length||0),0)+pixels>33554432)throw new Error('Превышен общий бюджет масок.');
    if(action==='invert'){const mask=l.mask?l.mask.slice():new Uint8Array(pixels);for(let i=0;i<mask.length;i++)mask[i]=255-mask[i];l.mask=mask;}
    else if(action==='selection'){if(!selection)throw new Error('Сначала создайте выделение.');const c=C.makeCanvas(next.width,next.height),ctx=c.getContext('2d');ctx.beginPath();selectionPath(ctx,selection);ctx.fillStyle='#fff';ctx.fill(SELECTION_FILL_RULE);l.mask=extractAlpha(c);c.width=1;c.height=1;}
  });
}
async function mergeLayers() {
  const index=doc.layers.findIndex(l=>l.id===doc.activeId);if(index<1)return;
  if(!await ask('Объединить выбранный и непосредственно нижний слой? Размещение, коррекция и смешивание будут растрированы. Отдельные оригиналы и маски будут потеряны; взаимодействие с другими слоями может измениться. Отмена доступна в пределах бюджета истории.','Объединение слоёв','Объединить'))return;
  await transaction('Объединение слоёв',async next=>{const top=editable(next.layers[index]),bottom=editable(next.layers[index-1]);const pixels=await C.renderComposite({...next,layers:[bottom,top]});const layer=C.createLayer(next.width,next.height,`${bottom.name} + ${top.name}`.slice(0,100));layer.raster=pixels;layer.x=next.width/2;layer.y=next.height/2;next.layers.splice(index-1,2,layer);next.activeId=layer.id;},{estimate:layerBytes(doc.layers[index])+layerBytes(doc.layers[index-1])});
}
function undoRedo(redo=false) {if(busy||stroke||colorDocumentChange)return;resetBrushColor();const next=redo?history.redo():history.undo();if(!next)return;const sizeChanged=doc.width!==next.width||doc.height!==next.height;doc=next;revision++;previewDoc=null;maskPreview=null;selection=null;changed();if(sizeChanged)fitView();status(redo?'Действие повторено.':'Действие отменено.');}

function updateDraftLabel() {
  const dirty=revision!==manualRevision,pending=projectSave.pending;
  $('saveState').textContent=dirty?'Проект: есть несохранённые изменения':'Проект: нет несохранённых изменений';
  $('downloadState').textContent=pending?`Скачивание начато · r${pending.revision} — проверьте файл${pending.revision!==revision?`; текущая r${revision} не скачана`:''}`:hasConfirmedProjectDownload?projectSave.confirmedRevision===revision?`Получение подтверждено · r${revision}`:`Файл подтверждён для r${projectSave.confirmedRevision}; текущая r${revision} не скачана`:'Скачивание проекта: не выполнялось';
  $('projectSavedBtn').hidden=!pending;$('projectSavedBtn').disabled=busy||!!stroke;
  const age=draftLastTime===null?'':`${Math.max(0,Math.floor((Date.now()-draftLastTime)/1000))} с назад`;
  const saved=draftLastTime===null?'нет успешной записи':`r${draftRevision}, ${age}`;
  $('draftState').textContent=!draftEnabled?`Локальный черновик: приостановлен · ${saved}`:!draftAllowed?'Локальный черновик: требуется решение':draftSaving?`Локальный черновик: запись… · ${saved}`:draftSnapshotError?`Локальный черновик: ошибка снимка · ${saved}`:`Локальный черновик: ${saved}${draftRevision!==revision?' · ожидает правки':''}`;
  $('draftState').title=`Последняя успешная запись: ${draftLastTime===null?'нет':new Date(draftLastTime).toLocaleString('ru-RU')}. Подготовка снимка начинается после debounce 2200 мс, не позднее 15000 мс при свободном потоке; кодирование и запись занимают дополнительное время.`;
  $('retryDraftBtn').hidden=draftEnabled&&!draftSnapshotError||Boolean(draftEntry&&!draftAllowed);
  $('retryDraftBtn').disabled=busy||!!stroke||draftSaving;
  $('draftDecisionBtn').hidden=!draftEntry||draftAllowed||$('draftDialog').open;
  $('draftErrorDetails').hidden=!draftTechnicalError;$('draftErrorText').textContent=draftTechnicalError;
}
function scheduleDraft() {
  if(!draftEnabled||!draftAllowed||!draftScheduler||workspaceMode==='welcome'&&documentOrigin==='starter')return;
  // A live stroke changes a COW copy; doc is always a completed snapshot.
  draftScheduler.offer(C.cloneDocument(doc),revision);updateDraftLabel();
}
async function autosave(snapshot,saved) {
  if(!draftEnabled||!draftAllowed)return;
  const epoch=draftEpoch;draftSaving=true;updateDraftLabel();
  try{
    const blob=await encodeProject(snapshot);
    if(!draftAllowed||epoch!==draftEpoch)return;
    const written=await drafts.save(blob,{name:snapshot.name,revision:saved});
    if(epoch===draftEpoch){draftRevision=written.revision;draftLastTime=Date.now();draftSnapshotError=null;draftTechnicalError='';}
  }catch(e){
    draftTechnicalError=String(e?.stack||e?.message||e).slice(0,3000);
    if(e.code==='DRAFT_CONFLICT'||e.code==='DRAFT_STORAGE'||e.code==='DRAFT_QUOTA'||e.code==='DRAFT_DECISION'){
      draftEnabled=false;draftScheduler.pause();
      if(e.code==='DRAFT_CONFLICT')draftAllowed=false;
      status(`Автосохранение приостановлено: ${errorMessage(e)} Используйте «Повторить автосохранение» после устранения причины.`,'warning');
    }else{
      draftSnapshotError=errorMessage(e);
      status(`Не удалось подготовить этот снимок: ${draftSnapshotError} Хранилище не отключено; следующая правка или явный повтор проверит новый снимок.`,'warning');
    }
    throw e;
  }finally{draftSaving=false;updateDraftLabel();}
}
async function inspectDraft() {
  if(busy||stroke){status('Завершите текущую операцию перед управлением черновиком.','warning');return;}
  try {
    const retrying=drafts.disabled||!draftEnabled||Boolean(draftSnapshotError);
    if(drafts.disabled||!draftEnabled){
      try{await drafts.reconnect();}catch(e){if(e.code!=='DRAFT_CONFLICT')throw e;draftEntry=e.current;}
    }
    draftEntry=await drafts.inspect();
    if(retrying&&drafts.accepted){
      draftAllowed=true;draftEnabled=true;draftSnapshotError=null;draftScheduler.pause();
      if(workspaceMode==='welcome'&&documentOrigin==='starter'){draftScheduler.resume();status('Локальное хранилище доступно. Пустая заготовка не сохраняется.');return;}
      try{await autosave(C.cloneDocument(doc),revision);draftScheduler.completedRevision=revision;draftScheduler.resume();status(`Черновик успешно записан · ревизия ${revision}.`);}
      catch(error){draftEnabled=false;draftScheduler.pause();throw error;}
      return;
    }
    if(draftEntry){draftAllowed=false;draftEpoch++;draftScheduler.pause();updateDraftLabel();$('draftDescription').textContent=`«${String(draftEntry.name||'Без названия').slice(0,100)}» · ${new Date(draftEntry.date).toLocaleString('ru-RU')}`;showDialog('draftDialog');}
    else{
      await drafts.accept(null);draftAllowed=true;draftEnabled=true;draftSnapshotError=null;draftTechnicalError='';
      if(retrying&&(workspaceMode!=='welcome'||documentOrigin!=='starter')){
        draftScheduler.pause();try{await autosave(C.cloneDocument(doc),revision);draftScheduler.completedRevision=revision;draftScheduler.resume();status(`Черновик успешно записан · ревизия ${revision}.`);}catch(error){draftEnabled=false;draftScheduler.pause();throw error;}
      }else{draftScheduler.resume();if(workspaceMode!=='welcome'||documentOrigin!=='starter')scheduleDraft();if(retrying)status('Локальное хранилище снова доступно. Пустая заготовка не сохраняется.');}
    }
  }catch(e){draftEnabled=false;draftScheduler.pause();draftTechnicalError=String(e?.stack||e?.message||e).slice(0,3000);status(`Автосохранение недоступно. Документ остаётся в памяти; скачайте проект или повторите запись.`,'warning');}
  finally{updateDraftLabel();}
}
async function restoreDraft() {
  if(busy||stroke||colorDocumentChange||!draftEntry)return;
  colorDocumentChange=true;resetBrushColor();updateEnabled();
  let restored=false;
  try{
    $('draftDialog').close();if(!await confirmLeave())return;setBusy(true,'Проверка черновика…');
    const next=await decodeProject(draftEntry.file);C.validateDocument(next);await drafts.accept(draftEntry);
    doc=next;history.clear();selection=null;revision++;draftRevision=revision;manualRevision=-1;resetPersistence(-1);draftLastTime=draftEntry.date;draftAllowed=true;draftEnabled=true;workspaceMode='editing';documentOrigin='restored';firstImportAutoSizeEligible=false;restored=true;
    try{compositeDocument=null;const uiError=safeRefresh();fitView();requestRender();scheduleDraft();setMobileView('canvas');viewport.focus({preventScroll:true});if(uiError)status(`Черновик восстановлен; интерфейс обновлён не полностью: ${errorMessage(uiError)}`,'warning');else status('Черновик восстановлен. Скачайте отдельную копию проекта.');}
    catch(uiError){status(`Черновик восстановлен; обновление интерфейса или автосохранения не завершено. ${errorMessage(uiError)}`,'warning');}
  }
  catch(e){if(restored)status(`Черновик восстановлен, но последующая операция не завершилась: ${errorMessage(e)}. Документ остаётся открыт.`,'warning');else{draftAllowed=false;status(`Черновик не восстановлен: ${errorMessage(e)} Открытый проект не изменён.`,'error');}}
  finally{colorDocumentChange=false;resetBrushColor();setBusy(false);updateDraftLabel();}
}
async function allowDraftOverwrite() {
  if(busy||stroke)return;
  $('draftDialog').close();if(!await ask('Разрешить этому проекту заменить найденный черновик? Для сохранения предыдущей работы сначала восстановите её и скачайте .shtrih-lite.','Перезапись черновика','Разрешить перезапись'))return;
  try{await drafts.accept(draftEntry);draftAllowed=true;draftEnabled=true;draftEpoch++;draftScheduler.reset();scheduleDraft();status('Автосохранение нового черновика разрешено.');}catch(e){status(errorMessage(e),'error');}updateDraftLabel();
}
async function applyAIResult(payload) {
  const {context,replace,masked}=payload;
  if(replace){
    if(context.revision!==revision||context.targetId!==doc.activeId)throw new Error('Цель или ревизия изменились. Подготовьте новый запрос либо добавьте результат отдельно.');
    editable();
    if(doc.layers.length>=8)throw new Error('Для AI-копии и сохранения полного исходника нужен свободный слой. Все 8 слоёв заняты; исходник не будет удалён или объединён автоматически.');
    if(!await ask('AI-кадр будет записан в отдельный слой на месте цели в композиции. Полный исходный слой, включая пиксели за холстом, разрешение, маску и коррекции, сохранится скрытым в проекте. Сама AI-копия растрирована в размер кадра; вернуть исходник можно через его глазик, скрыв AI-копию. Продолжить?', 'Сохранить исходник при применении AI','Создать AI-копию'))throw new Error('Применение отменено; исходник и AI-оригинал сохранены.');
  }
  const result=await transaction('AI-копия с сохранением исходника',next=>Object.assign(next,preserveAIApplication(next,payload,revision)));
  if(!result)throw new Error('Применение отменено; документ не изменён.');
  status(masked?'Строгая ретушь применена к сохраняемой копии. Полный исходный слой остаётся в проекте скрытым.':'AI-результат применён вручную; исходная цель сохранена.');
}

// Independent local insertion. It deliberately does not use preserveAIApplication:
// no target properties, source replacement, automatic fit or strict-Apply flag.
async function applyAIFrameLayer(payload) {
  if(busy||stroke)throw new Error('Завершите текущую операцию перед добавлением AI-кадра.');
  const base=doc,approvedRevision=payload.approvedRevision;
  const current=()=>doc===base&&revision===approvedRevision&&(!payload.isCurrent||payload.isCurrent());
  if(!current())throw new Error('Проект или выбранный кадр изменился. Добавление отменено.');
  payload.signal?.throwIfAborted();
  const probe=preflightAIFrameLayer(base,payload);
  if(!history.canRecord(base,probe))throw new Error('Недостаточно бюджета истории для добавления AI-кадра. Сохраните проект и освободите ресурсы.');
  const job={cancelled:false,controller:new AbortController()};operation=job;
  const signal=payload.signal?AbortSignal.any([payload.signal,job.controller.signal]):job.controller.signal;
  let next=null,committed=false;
  setBusy(true,'Добавление AI до маски…');
  try{
    next=await prepareAIFrameLayer(base,{...payload,signal,isCurrent:current});
    signal.throwIfAborted();
    if(!current()||job.cancelled)throw new Error('Проект или выбранный кадр изменился. Добавление отменено.');
    // This path never silently discards Undo, even if a future resource policy changes.
    if(!history.canRecord(base,next))throw new Error('Недостаточно бюджета истории для добавления AI-кадра.');
    committed=await commit(next,'AI до маски — новый слой');
    if(!committed)throw new Error('Добавление отменено. Документ и AI-оригинал сохранены.');
    return {layerId:next.activeId};
  }finally{
    if(next&&!committed){const raster=next.layers.at(-1).raster;if(!doc.layers.some(layer=>layer.raster===raster)){raster.width=1;raster.height=1;}}
    if(operation===job)operation=null;setBusy(false);safeRefresh();
  }
}

function wireUI() {
  renderShortcutHelp();
  $('cancelOperation').onclick=()=>{if(!operation)return;operation.cancelled=true;operation.controller.abort(new DOMException('Операция отменена. Проект не изменён.','AbortError'));$('cancelOperation').disabled=true;$('busyText').textContent='Отмена после текущего этапа…';};
  document.querySelectorAll('[data-tool]').forEach(b=>b.addEventListener('click',e=>{void executeCommand(`tool:${b.dataset.tool}`);if(e.detail>0)viewport.focus({preventScroll:true});}));
  $('mobileToolsBtn').onclick=()=>setMobileTools($('mobileToolsBtn').getAttribute('aria-expanded')!=='true');
  $('mobileToolsBackdrop').onclick=()=>closeMobileTools(true);
  $('toolLabelToggle').onclick=()=>{const enabled=!document.body.classList.contains('tool-labels');document.body.classList.toggle('tool-labels',enabled);$('toolLabelToggle').setAttribute('aria-pressed',String(enabled));$('toolLabelToggle').textContent=enabled?'Иконки':'Подписи';$('toolLabelToggle').setAttribute('aria-label',enabled?'Показать подписи инструментов':'Показать только иконки инструментов');$('toolLabelToggle').title=enabled?'Показать подписи инструментов':'Показать только иконки инструментов';};
  $('mobileCanvasTab').onclick=()=>setMobileView('canvas');$('mobileLayersTab').onclick=()=>setMobileView('layers');$('mobileAITab').onclick=()=>setMobileView('ai');
  $('emptyImportBtn').onclick=()=>chooseImageFiles($('emptyImportBtn'));$('emptyCanvasBtn').onclick=()=>openCanvasDialog('create');$('emptyOpenProjectBtn').onclick=()=>chooseProjectFile($('emptyOpenProjectBtn'));$('dismissImportedHint').onclick=()=>{$('importedHint').hidden=true;};
  document.querySelectorAll('[data-close]').forEach(b=>b.addEventListener('click',()=>$(b.dataset.close).close()));
  $('brand').addEventListener('click',e=>{e.preventDefault();showDialog('helpDialog');});
  $('helpBtn').onclick=()=>showDialog('helpDialog');$('installHelp').onclick=()=>showDialog('helpDialog');
  $('newBtn').onclick=()=>openCanvasDialog('create');$('openBtn').onclick=()=>executeCommand('open');$('saveBtn').onclick=()=>executeCommand('save');$('projectSavedBtn').onclick=confirmProjectDownload;$('importBtn').onclick=()=>chooseImageFiles($('importBtn'));
  $('undoBtn').onclick=()=>executeCommand('undo');$('redoBtn').onclick=()=>executeCommand('redo');$('exportBtn').onclick=()=>executeCommand('export');
  $('tabLayers').onclick=$('reviewBack').onclick=()=>setSidebar('layers');$('tabAI').onclick=$('aiBtn').onclick=()=>setSidebar('ai');$('settingsBtn').onclick=()=>{setSidebar('ai',{resume:false});ai.openSettings();};
  $('imageFiles').addEventListener('change',e=>{const files=[...e.target.files];e.target.value='';if(files.length)void importFiles(files).finally(restorePickerFocus);else restorePickerFocus();});$('imageFiles').addEventListener('cancel',restorePickerFocus);
  $('projectFile').addEventListener('change',e=>{const file=e.target.files[0];e.target.value='';if(file)void openProjectFile(file).finally(restorePickerFocus);else restorePickerFocus();});$('projectFile').addEventListener('cancel',restorePickerFocus);
  $('projectName').addEventListener('change',()=>transaction('Имя проекта',next=>{next.name=$('projectName').value.trim().slice(0,100)||'Без названия';}));
  for(const [id,key,min,max] of [['brushSize','brushSize',1,512],['hardness','hardness',0,100],['brushOpacity','brushOpacity',1,100],['feather','feather',0,30]])$(id).addEventListener('change',()=>{const v=Number($(id).value);if(!Number.isFinite(v)){refresh();return;}settingsChange({[key]:Math.round(Math.max(min,Math.min(max,v)))});});
  for(const type of ['input','change','blur'])$('color').addEventListener(type,brushColorEvent);
  $('color').addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();resetBrushColor();}});
  $('addLayer').onclick=()=>transaction('Новый пустой слой',next=>{if(next.layers.length>=8)throw new Error('Максимум 8 слоёв.');const l=C.createLayer(next.width,next.height,`Слой ${next.layers.length+1}`);next.layers.push(l);next.activeId=l.id;});
  $('showAll').onclick=()=>transaction('Показать все слои',next=>next.layers.forEach(l=>{l.visible=true;}));$('onlyActive').onclick=()=>transaction('Только выбранный слой',next=>next.layers.forEach(l=>{l.visible=l.id===next.activeId;}));$('revealActive').onclick=()=>transaction('Показать выбранный слой',next=>{active(next).visible=true;});
  $('duplicateLayer').onclick=()=>transaction('Копия слоя',next=>{const l=editable(active(next),true);if(next.layers.length>=8)throw new Error('Максимум 8 слоёв.');const copy={...l,id:C.createLayer(1,1).id,name:(l.name+' — копия').slice(0,100),adjust:{...l.adjust}};const i=next.layers.findIndex(x=>x.id===l.id);next.layers.splice(i+1,0,copy);next.activeId=copy.id;});
  $('deleteLayer').onclick=async()=>{if(!await ask('Удалить выбранный слой и его маску?','Удаление слоя','Удалить'))return;transaction('Удаление слоя',next=>{const l=editable(active(next),true);if(next.layers.length===1)throw new Error('В проекте должен оставаться хотя бы один слой.');const i=next.layers.findIndex(x=>x.id===l.id);next.layers.splice(i,1);next.activeId=next.layers[Math.max(0,i-1)].id;});};
  $('mergeLayer').onclick=mergeLayers;$('fitCanvasToPhoto').onclick=fitCanvasToActivePhoto;$('trimPhotoCanvas').onclick=()=>trimCanvasToActivePhoto();
  for(const [id,delta] of [['layerUp',1],['layerDown',-1]])$(id).onclick=()=>{const index=doc.layers.findIndex(l=>l.id===doc.activeId);if(doc.layers[index+delta])reorderLayer(doc.activeId,doc.layers[index+delta].id);};
  $('layerName').addEventListener('change',()=>transaction('Имя слоя',next=>{editable(active(next),true).name=$('layerName').value.trim().slice(0,100)||'Слой';}));
  $('layerOpacity').addEventListener('change',()=>transaction('Непрозрачность слоя',next=>{editable(active(next),true).opacity=Math.max(0,Math.min(1,Number($('layerOpacity').value)/100));}));
  $('layerBlend').addEventListener('change',()=>transaction('Смешивание слоя',next=>{editable(active(next),true).blend=$('layerBlend').value;}));
  for(const [id,field,factor] of [['layerX','x',1],['layerY','y',1],['layerScale','scale',.01],['layerRotation','rotation',1]])$(id).addEventListener('change',()=>geometryChange({[field]:Number($(id).value)*factor}));
  $('flipX').onclick=()=>geometryChange({flipX:!active().flipX});$('flipY').onclick=()=>geometryChange({flipY:!active().flipY});$('centerLayer').onclick=()=>geometryChange({x:doc.width/2,y:doc.height/2});$('fitLayer').onclick=()=>geometryChange({x:doc.width/2,y:doc.height/2,scale:Math.min(doc.width/active().width,doc.height/active().height),rotation:0});
  for(const [field,label,min,max] of adjustmentFields){const wrap=document.createElement('label'),title=document.createElement('span'),range=document.createElement('input'),out=document.createElement('output');title.textContent=label;range.type='range';range.id=`adjust-${field}`;range.min=min;range.max=max;range.step=1;range.value=C.DEFAULT_ADJUST[field];range.setAttribute('aria-label',label);out.id=`adjust-value-${field}`;out.htmlFor=range.id;out.textContent=range.value;wrap.append(title,range,out);$('adjustControls').append(wrap);range.addEventListener('input',()=>{out.textContent=range.value;});range.addEventListener('change',()=>transaction('Коррекция фотографии',next=>{const l=editable(active(next),true);l.adjust={...l.adjust,[field]:Number(range.value)};}));}
  $('resetAdjust').onclick=()=>transaction('Сброс коррекции',next=>{editable(active(next),true).adjust={...C.DEFAULT_ADJUST};});
  $('applyAdjust').title='Зафиксировать коррекцию в пикселях; отмена восстановит исходный растр';$('applyAdjust').onclick=()=>transaction('Фиксация коррекции',async next=>{const l=editable(active(next),true);if(!l.raster)return false;l.raster=C.cloneCanvas(await C.getAdjustedRaster(l));l.original=null;l.adjust={...C.DEFAULT_ADJUST};},{estimate:layerBytes(active())});
  $('maskFromSelection').onclick=()=>maskAction('selection');$('invertMask').onclick=()=>maskAction('invert');$('clearMask').onclick=()=>maskAction('clear');$('showMask').onchange=paintOverlay;
  $('deselectBtn').onclick=()=>{selection=null;paintOverlay();updateEnabled();};$('clearBtn').onclick=clearPixels;
  $('cutoutBtn').onclick=cutoutSelection;$('selectionPngBtn').onclick=exportSelection;
  $('cropBtn').onclick=async()=>{const sel=selection,b=selectionBounds(sel),rev=revision;if(!b?.width||!b?.height)return;if(await ask(`Кадрировать холст до ${b.width} × ${b.height} px по прямоугольным границам выделения? Пиксели вне контура лассо, но внутри прямоугольника останутся видимыми. Исходные растры сохраняются; маски переходят в новые координаты.`,'Кадрирование холста','Кадрировать')){if(revision!==rev||selection!==sel){status('Проект или выделение изменились. Повторите действие.','warning');return;}resizeCanvas(b.width,b.height,'preserve',b);}};
  $('canvasBtn').onclick=()=>openCanvasDialog('resize');$('canvasFromPhoto').onclick=()=>{$('canvasDialog').close();fitCanvasToActivePhoto();};$('canvasFromVisiblePhoto').onclick=()=>{$('canvasDialog').close();trimCanvasToActivePhoto();};
  $('canvasPreset').onchange=()=>{const m=$('canvasPreset').value.match(/(\d+)\D+(\d+)/);if(m){$('canvasWidth').value=m[1];$('canvasHeight').value=m[2];}};
  $('canvasForm').onsubmit=e=>{e.preventDefault();const w=Number($('canvasWidth').value),h=Number($('canvasHeight').value),p=$('canvasPlacement').value,mode=canvasDialogMode;$('canvasDialog').close();if(mode==='create')void createEmptyCanvas(w,h);else void resizeCanvas(w,h,p);};
  $('exportForm').onsubmit=e=>{e.preventDefault();exportComposition();};
  $('fitBtn').onclick=()=>review?.active?review.fit():fitView();$('oneToOne').onclick=$('zoomValue').onclick=()=>{if(review?.active){review.oneToOne();return;}const r=viewport.getBoundingClientRect();zoomAt(1/view.zoom,r.width/2,r.height/2);};
  $('zoomIn').onclick=()=>{if(review?.active){review.zoom(1.25);return;}const r=viewport.getBoundingClientRect();zoomAt(1.25,r.width/2,r.height/2);};$('zoomOut').onclick=()=>{if(review?.active){review.zoom(.8);return;}const r=viewport.getBoundingClientRect();zoomAt(.8,r.width/2,r.height/2);};
  viewport.addEventListener('pointerdown',pointerHandler(beginPointer));viewport.addEventListener('pointermove',pointerHandler(movePointer));viewport.addEventListener('pointerup',pointerHandler(e=>endPointer(e)));viewport.addEventListener('pointercancel',pointerHandler(e=>endPointer(e,true)));viewport.addEventListener('lostpointercapture',pointerHandler(e=>{if(stroke&&!stroke.ending)return endPointer(e,true);}));
  viewport.addEventListener('wheel',e=>{if(review?.active)return;e.preventDefault();if(stroke)return;const p=screenPoint(e);zoomAt(Math.exp(-Math.max(-120,Math.min(120,e.deltaY))*.0015),p.x,p.y);},{passive:false});
  document.addEventListener('dragover',e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();e.dataTransfer.dropEffect='copy';}});
  document.addEventListener('drop',e=>{if(!e.dataTransfer.files.length)return;e.preventDefault();if(busy||stroke||review?.active)return;const files=[...e.dataTransfer.files];if(files.length===1&&/\.shtrih(-lite)?$/i.test(files[0].name))openProjectFile(files[0]);else importFiles(files);});
  document.addEventListener('paste',e=>{if(isTextFocus()||document.querySelector('dialog[open]')||busy||stroke||review?.active)return;const items=[...e.clipboardData.items].filter(i=>i.kind==='file'&&i.type.startsWith('image/'));if(items.length){e.preventDefault();importFiles(items.map(i=>i.getAsFile()).filter(Boolean));}});
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&document.body.classList.contains('mobile-tools-open')){closeMobileTools(true);return;}keyDown(e);});document.addEventListener('keyup',e=>{review?.keyUp(e);if(e.code==='Space'){spaceHeld=false;refreshBrushCursor();}});window.addEventListener('blur',()=>{review?.blur();spaceHeld=false;brushCursor?.clear();if(stroke&&!stroke.ending)pointerHandler(e=>endPointer(e,true))({pointerId:stroke.pointer});});
  $('retryDraftBtn').onclick=inspectDraft;
  $('draftDecisionBtn').onclick=inspectDraft;
  $('draftRestore').onclick=restoreDraft;$('draftOverwrite').onclick=allowDraftOverwrite;$('draftLater').onclick=()=>{$('draftDialog').close();status('Прежний черновик сохранён. Новый черновик не будет записываться без разрешения.');updateDraftLabel();};
  new ResizeObserver(()=>{paintView();}).observe(viewport);
  brushCursor=mountBrushCursor({surface:viewport,id:'editorBrushCursor',getState:()=>({enabled:!review?.active&&!spaceHeld&&['brush','soft','eraser','mask','maskErase'].includes(tool)&&!!active()?.visible&&!active()?.locked&&(!stroke||['paint','mask'].includes(stroke.kind)&&!stroke.ending)&&(!busy||!!stroke),size:doc.settings.brushSize,zoom:view.zoom})});
  window.addEventListener('beforeunload',e=>{if(needsUnloadWarning({projectDirty:revision!==manualRevision,stroke:!!stroke,unsavedAI:ai?.hasUnsavedResults(),pendingAI:ai?.hasPendingRecovery()})){e.preventDefault();e.returnValue='';}});
  window.addEventListener('pagehide',()=>{draftScheduler?.pause();brushCursor?.dispose();ai?.dispose();review?.dispose();drafts?.close();for(const url of downloadURLs)URL.revokeObjectURL(url);});
}
function isTextFocus() {return isTextEntry(document.activeElement);}
function isMacPlatform(){return /Mac|iPhone|iPad/i.test(navigator.platform||'');}
function hasAltGraph(e){try{return Boolean(e.getModifierState?.('AltGraph'));}catch{return false;}}
function exactModifiers(e,entry){
  if(hasAltGraph(e)||e.altKey)return false;
  if(entry.mod){const mod=isMacPlatform()?e.metaKey&&!e.ctrlKey:e.ctrlKey&&!e.metaKey;return mod&&Boolean(e.shiftKey)===Boolean(entry.shift);}
  return !e.ctrlKey&&!e.metaKey&&!e.shiftKey;
}
function commandForEvent(e){return shortcutRegistry.find(entry=>!entry.native&&entry.code===e.code&&exactModifiers(e,entry))||null;}
function renderShortcutHelp(){
  const mod=isMacPlatform()?'Cmd':'Ctrl',names={KeyZ:'Z',KeyY:'Y',KeyS:'S',KeyO:'O',KeyE:'E',KeyB:'B',KeyV:'V',KeyI:'I',KeyM:'M',BracketLeft:'[',BracketRight:']',Space:'Пробел',Escape:'Esc',Delete:'Delete'};
  const lines=shortcutRegistry.filter(x=>!x.native).map(x=>`${x.mod?`${mod}+`:''}${x.shift?'Shift+':''}${names[x.code]||x.code} — ${x.label}`);
  lines.push('Ctrl/Cmd+V — нативная вставка: изображение импортируется на холст, текст остаётся в поле.');
  lines.push('В текстовых полях Undo/Redo и обычные сочетания остаются нативными. Alt, AltGraph и не назначенные сочетания не перехватываются.');
  $('shortcutHelp').textContent=lines.join('\n');
  $('openBtn').title=`Открыть проект · ${mod}+O`;$('saveBtn').title=`Скачать проект · ${mod}+S`;$('exportBtn').title=`Экспортировать изображение · ${mod}+E`;
  $('undoBtn').title=`Отменить · ${mod}+Z`;$('undoBtn').setAttribute('aria-label',`Отменить · ${mod}+Z`);
  $('redoBtn').title=`Повторить · ${mod}+Shift+Z или ${mod}+Y`;$('redoBtn').setAttribute('aria-label',`Повторить · ${mod}+Shift+Z или ${mod}+Y`);
}
async function applyFocusedField(){
  const el=document.activeElement,id=el?.id;if(!id)return true;
  const fail=message=>{status(message,'error');el.focus?.({preventScroll:true});return false;};
  if(el.checkValidity&&!el.checkValidity()){el.reportValidity?.();return fail('Проверьте значение поля перед файловой командой.');}
  if(id==='projectName'){
    const value=String(el.value).trim().slice(0,100)||'Без названия';
    if(value!==doc.name)return transaction('Имя проекта',next=>{next.name=value;});
  }else if(id==='layerName'){
    const value=String(el.value).trim().slice(0,100)||'Слой';
    if(value!==active().name)return transaction('Имя слоя',next=>{editable(active(next),true).name=value;});
  }else if(id==='layerBlend'){
    if(!['source-over','multiply','screen'].includes(el.value))return fail('Недопустимый режим смешивания.');
    if(el.value!==active().blend)return transaction('Смешивание слоя',next=>{editable(active(next),true).blend=el.value;});
  }else{
    const settings={brushSize:['brushSize',1,512],hardness:['hardness',0,100],brushOpacity:['brushOpacity',1,100],feather:['feather',0,30]};
    if(settings[id]){const [field,min,max]=settings[id],value=Number(el.value);if(!Number.isFinite(value)||value<min||value>max)return fail(`Введите значение от ${min} до ${max}.`);return settingsChange({[field]:Math.round(value)});}
    if(id==='layerOpacity'){const value=Number(el.value);if(!Number.isFinite(value)||value<0||value>100)return fail('Непрозрачность должна быть от 0 до 100%.');return transaction('Непрозрачность слоя',next=>{editable(active(next),true).opacity=value/100;});}
    if(['layerX','layerY','layerScale','layerRotation'].includes(id)){
      const value=Number(el.value);if(!Number.isFinite(value))return fail('Введите корректное число.');
      if(id==='layerScale'&&(value<.0001||value>1000000))return fail('Масштаб должен быть от 0,0001% до 1 000 000%.');
      const field={layerX:'x',layerY:'y',layerScale:'scale',layerRotation:'rotation'}[id];return geometryChange({[field]:id==='layerScale'?value*.01:value});
    }
    if(id.startsWith('adjust-')){const field=id.slice(7),value=Number(el.value);if(!adjustmentFields.some(([key])=>key===field)||!Number.isFinite(value))return fail('Некорректное значение коррекции.');return transaction('Коррекция фотографии',next=>{editable(active(next),true).adjust[field]=value;});}
  }
  return true;
}
async function executeCommand(name){
  if(name==='undo'||name==='redo'){
    if(busy||stroke||colorDocumentChange||review?.active){status('История сейчас недоступна. Завершите текущую операцию.','warning');return false;}
    undoRedo(name==='redo');return true;
  }
  if(name.startsWith('tool:')){
    if(busy||stroke){status('Инструмент сейчас недоступен. Завершите текущую операцию.','warning');return false;}
    if(review?.active){const selected=name.slice(5);if((selected==='mask'||selected==='maskErase')&&!review.editing){ai?.refineMask(selected);return true;}if(['mask','maskErase','hand','zoom'].includes(selected)){review.chooseTool(selected);return true;}status('Этот инструмент недоступен в предпросмотре AI.','warning');return false;}
    setTool(name.slice(5));return true;
  }
  if(name==='brush-smaller'||name==='brush-larger'){
    if(busy||stroke||review?.active){status('Размер кисти сейчас нельзя изменить.','warning');return false;}
    const factor=name==='brush-smaller'?.8:1.25;return settingsChange({brushSize:Math.max(1,Math.min(512,Math.round(doc.settings.brushSize*factor)))});
  }
  if(name==='deselect'){
    if(busy||stroke||review?.active){status('Сначала завершите текущую операцию.','warning');return false;}
    if(selection){selection=null;paintOverlay();updateEnabled();}return true;
  }
  if(name==='delete-selection'){
    if(busy||stroke||review?.active){status('Удаление сейчас недоступно. Завершите текущую операцию.','warning');return false;}
    if(!selection){status('Сначала создайте выделение. Слой целиком не очищен.','warning');return false;}
    await clearPixels();return true;
  }
  if(['save','open','export'].includes(name)){
    if(busy||stroke||colorDocumentChange||review?.active){status('Файловая команда сейчас недоступна. Завершите текущую операцию или выйдите из предпросмотра AI.','warning');return false;}
    if(!finishBrushColor())return false;
    if(!await applyFocusedField())return false;
    const invoker=document.activeElement;
    if(name==='save')await saveProject();
    else if(name==='open')chooseProjectFile(invoker);
    else openExport();
    return true;
  }
  return false;
}
function keyDown(e) {
  if(e.defaultPrevented||e.isComposing||e.keyCode===229)return;
  if(document.querySelector('dialog[open]'))return;
  const command=commandForEvent(e);
  if(command&&['save','open','export'].includes(command.id)){
    e.preventDefault();if(!e.repeat)void executeCommand(command.id);return;
  }
  if(review?.active){
    if(!isTextFocus()&&!isTextEntry(e.target)&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey&&!hasAltGraph(e)){
      if(e.code==='KeyM'){e.preventDefault();if(!e.repeat)setTool('mask');}
      else if(e.code==='KeyE'&&review.editing){e.preventDefault();if(!e.repeat)setTool('maskErase');}
    }
    review.keyDown(e);return;
  }
  if(command&&['undo','redo'].includes(command.id)){
    if(isTextFocus()||isTextEntry(e.target))return;
    e.preventDefault();void executeCommand(command.id);return;
  }
  if(isTextFocus()||isTextEntry(e.target))return;
  if(document.activeElement?.matches('button,summary')&&(e.code==='Space'||e.code==='Enter'))return;
  if(command){
    if(command.id==='hand-hold'){
      const inViewport=e.target===viewport||Boolean(e.target?.closest?.('#viewport'))||document.activeElement===viewport;
      if(!inViewport)return;e.preventDefault();spaceHeld=true;refreshBrushCursor();return;
    }
    if(['tool:brush','tool:eraser','tool:move','tool:picker','tool:mask'].includes(command.id)){
      e.preventDefault();if(!e.repeat)void executeCommand(command.id);return;
    }
    if(command.id==='brush-smaller'||command.id==='brush-larger'){
      e.preventDefault();void executeCommand(command.id);return;
    }
    if(command.id==='deselect'||command.id==='delete-selection'){
      e.preventDefault();if(!e.repeat)void executeCommand(command.id);return;
    }
  }
}

wireUI();
review=mountReview({host:viewport,onActiveChange:reviewMode,onEditChange:()=>{updateEnabled();ai?.refresh();},onToolChange:reviewTool,onZoom:z=>{$('zoomValue').textContent=`${Math.round(z*100)}%`;$('pointerInfo').textContent='Предпросмотр AI · колесо: масштаб';},onError:e=>status(errorMessage(e),'error')});
ai=mountAI({root:$('aiPanel'),review,getDocument,getRevision,status,commitResult:applyAIResult,commitFrame:applyAIFrameLayer,onFrameAdded:()=>{setMobileView('layers');Array.from($('layerList').children).find(row=>row.dataset.id===doc.activeId)?.focus({preventScroll:true});},download,onSettingsChange:changeAISettings,isBusy:()=>busy||!!stroke,onMaskTool:revealMaskTool,onPreservationChange:()=>updateDraftLabel(),onResultCount:n=>{$('aiTabCount').hidden=!n;$('aiTabCount').textContent=String(n);}});
drafts=new DraftStore({onConflict:()=>{},onError:()=>{}});
draftScheduler=new DraftScheduler(autosave,{onError:()=>{}});
setInterval(()=>{if(initialized)updateDraftLabel();},1000);
$('extensionWarning').hidden=location.protocol==='chrome-extension:' && !!globalThis.chrome?.runtime?.id;
initialized=true;document.querySelector('.workspace').dataset.mobileView='canvas';updateToolContext();safeRefresh();requestAnimationFrame(()=>{fitView();requestRender();});inspectDraft();
