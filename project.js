/* Native binary projects and the explicitly supported legacy v5 subset.
 * No current document is mutated while a project is being parsed or decoded. */
import {
  LIMITS, DEFAULT_ADJUST, DEFAULT_SETTINGS, createLayer, makeCanvas,
  canvasBlob, decodeImage, validateDocument, matrixFor, transformMask
} from './core.js';
import { PROJECT_V2_MAX_BYTES, PROJECT_STRIP_ROWS } from './storage-limits.js';
import { readLegacyJSON } from './legacy-json.js';

const MAGIC = 'SHTLITE1';
const MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const BLENDS = new Set(['source-over', 'multiply', 'screen']);
const MODES = new Set(['generate', 'sketch', 'edit', 'mask', 'merge']);
const ASPECTS = new Set(['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16']);
const FLAGS = ['visible', 'locked', 'aiSend', 'flipX', 'flipY'];
const ADJUST_BOUNDS = {
  brightness: [-100, 100], contrast: [-100, 100], saturation: [-100, 100],
  temperature: [-100, 100], gamma: [50, 200], sharpness: [0, 100]
};
const encoder = new TextEncoder();
const originalMatches = new WeakMap();
const pause = () => new Promise(resolve => setTimeout(resolve, 0));
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

export const LEGACY_WARNING = 'Это частичный импорт .shtrih v5: исходники и штрихи будут растрированы на прозрачном холсте. Векторная история и отдельные исходные вложения не переносятся. Неподдерживаемые конструкции отклоняются; текущий проект при ошибке сохраняется.';

function invalid(message) { throw new Error(`Проект не открыт: ${message}`); }
function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${label}: ожидался объект.`);
  return value;
}
function number(value, min, max, label, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isSafeInteger(value))) {
    invalid(`${label}: недопустимое число.`);
  }
  return value;
}
function text(value, max, label, nonempty = false) {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(value) || (nonempty && !value.trim())) invalid(`${label}: недопустимая строка.`);
  return value;
}
function enumeration(value, values, label) {
  if (!values.has(value)) invalid(`${label}: неподдерживаемое значение.`);
  return value;
}
function boolean(value, label) {
  if (typeof value !== 'boolean') invalid(`${label}: ожидалось логическое значение.`);
  return value;
}
function dimensions(width, height, label) {
  number(width, 1, LIMITS.maxSide, `${label}, ширина`, true);
  number(height, 1, LIMITS.maxSide, `${label}, высота`, true);
  if (width * height > LIMITS.layerPixels) invalid(`${label}: превышен предел пикселей.`);
}
function sanitizeAdjust(value) {
  object(value, 'Коррекция');
  const adjust = {};
  for (const [key, [min, max]] of Object.entries(ADJUST_BOUNDS)) adjust[key] = number(value[key], min, max, `Коррекция ${key}`);
  return adjust;
}
function sanitizeSettings(value = {}) {
  object(value, 'Настройки');
  const settings = { ...DEFAULT_SETTINGS };
  if (own(value, 'prompt')) settings.prompt = text(value.prompt, 11000, 'Команда AI');
  if (own(value, 'mode')) settings.mode = enumeration(value.mode, MODES, 'Режим AI');
  if (own(value, 'aspect')) settings.aspect = enumeration(value.aspect, ASPECTS, 'Пропорции AI');
  if (own(value, 'color')) {
    if (typeof value.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(value.color)) invalid('Неверный цвет кисти.');
    settings.color = value.color;
  }
  for (const [key, min, max] of [['feather', 0, 30], ['brushSize', 1, 512], ['hardness', 0, 100], ['brushOpacity', 1, 100]]) {
    if (own(value, key)) settings[key] = number(value[key], min, max, `Настройка ${key}`, key === 'feather');
  }
  return settings;
}
function layerMetadata(value) {
  object(value, 'Слой');
  dimensions(value.width, value.height, 'Слой');
  const layer = {
    id: text(value.id, 100, 'ID слоя', true), name: text(value.name, 100, 'Имя слоя'),
    width: value.width, height: value.height,
    x: number(value.x, -1e7, 1e7, 'X слоя'), y: number(value.y, -1e7, 1e7, 'Y слоя'),
    scale: number(value.scale, 1e-6, 1e4, 'Масштаб слоя'), rotation: number(value.rotation, -1e9, 1e9, 'Поворот слоя'),
    opacity: number(value.opacity, 0, 1, 'Непрозрачность слоя'),
    blend: enumeration(value.blend, BLENDS, 'Смешивание слоя'), adjust: sanitizeAdjust(value.adjust)
  };
  for (const key of FLAGS) layer[key] = boolean(value[key], `Флаг ${key}`);
  return layer;
}

// V1 has a single encoded raster part and cannot preserve a different source.
// Keep its existing schema/bytes unchanged; V2 already has a separate original
// resource and can retain the explicit negative identity marker when necessary.
function layerMetadataV2(value) {
  const layer = layerMetadata(value);
  if (own(value, 'blobMatchesRaster')) layer.blobMatchesRaster = boolean(value.blobMatchesRaster, 'Соответствие оригинала текущему растру');
  return layer;
}

/** Validate the entire native manifest before allocating raster or mask memory.
 * Unknown metadata is not copied into the application model. */
export function validateManifest(value, binaryBytes) {
  object(value, 'Манифест');
  number(binaryBytes, 0, LIMITS.projectBytes, 'Размер бинарных частей', true);
  if (value.format !== 'shtrih-lite' || value.version !== 1) invalid('Неподдерживаемый формат или версия.');
  dimensions(value.width, value.height, 'Холст');
  if (!Array.isArray(value.layers) || value.layers.length < 1 || value.layers.length > LIMITS.layers) invalid('Должно быть от 1 до 8 слоёв.');
  const manifest = {
    format: 'shtrih-lite', version: 1, width: value.width, height: value.height,
    name: text(value.name, 100, 'Имя проекта'), activeId: text(value.activeId, 100, 'Активный слой', true),
    layers: [], settings: sanitizeSettings(value.settings)
  };
  const ids = new Set();
  let offset = 0, rasterPixels = 0, maskPixels = 0, originalBytes = 0;
  for (const entry of value.layers) {
    const layer = layerMetadata(entry);
    if (ids.has(layer.id)) invalid('Повторяющийся ID слоя.');
    ids.add(layer.id);
    for (const key of ['raster', 'mask']) {
      if (entry[key] === null) { layer[key] = null; continue; }
      const part = object(entry[key], `Часть ${key}`);
      number(part.offset, 0, LIMITS.projectBytes, 'Смещение части', true);
      number(part.length, 1, LIMITS.partBytes, 'Длина части', true);
      enumeration(part.mime, MIME_TYPES, 'Формат части');
      if (key === 'mask' && part.mime !== 'image/png') invalid('Маска должна быть PNG.');
      if (part.offset !== offset || part.length > binaryBytes - offset) invalid('Бинарные диапазоны повреждены, пересекаются или имеют пропуски.');
      layer[key] = { offset, length: part.length, mime: part.mime };
      offset += part.length;
      if (key === 'raster') { rasterPixels += layer.width * layer.height; originalBytes += part.length; }
      else maskPixels += manifest.width * manifest.height;
    }
    manifest.layers.push(layer);
  }
  if (!ids.has(manifest.activeId)) invalid('Активный слой не найден.');
  if (offset !== binaryBytes) invalid('Лишние байты после последней части.');
  if (rasterPixels > LIMITS.totalRasterPixels) invalid('Превышен суммарный бюджет растров.');
  if (maskPixels > LIMITS.maskPixels) invalid('Превышен суммарный бюджет масок.');
  if (originalBytes > LIMITS.originalBytes) invalid('Превышен бюджет оригиналов.');
  return manifest;
}

/** Reads only the 12-byte header and bounded UTF-8 JSON. */
export async function readProjectManifest(blob) {
  if (!(blob instanceof Blob) || blob.size < 12 || blob.size > LIMITS.projectBytes) invalid('Размер файла должен быть от 12 байт до 192 МиБ.');
  const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  for (let i = 0; i < 8; i++) if (header[i] !== MAGIC.charCodeAt(i)) invalid('Неверная сигнатура SHTLITE1.');
  const jsonLength = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(8, true);
  if (!jsonLength || jsonLength > LIMITS.jsonBytes || jsonLength > blob.size - 12) invalid('Неверная длина JSON-манифеста.');
  let parsed;
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(await blob.slice(12, 12 + jsonLength).arrayBuffer());
    parsed = JSON.parse(json);
  } catch { invalid('Манифест не является корректным UTF-8 JSON.'); }
  const binaryOffset = 12 + jsonLength;
  return { manifest: validateManifest(parsed, blob.size - binaryOffset), binaryOffset };
}

function rememberOriginal(canvas, blob, mime) {
  let cache = originalMatches.get(canvas);
  if (!cache) originalMatches.set(canvas, cache = new WeakMap());
  cache.set(blob, mime);
}
async function matchingOriginalType(canvas, blob) {
  if (!(blob instanceof Blob) || !blob.size || blob.size > LIMITS.partBytes) return null;
  const cached = originalMatches.get(canvas)?.get(blob);
  if (cached !== undefined) return cached;
  let decoded;
  let matches = false;
  let mime = null;
  try {
    decoded = await decodeImage(blob, { maxBytes: LIMITS.partBytes, maxSide: LIMITS.maxSide, maxPixels: LIMITS.layerPixels });
    if (decoded.width !== canvas.width || decoded.height !== canvas.height) return null;
    mime = decoded.mime;
    const a = canvas.getContext('2d', { willReadFrequently: true });
    const b = decoded.canvas.getContext('2d', { willReadFrequently: true });
    if (!a || !b) throw new Error('Не удалось прочитать пиксели.');
    matches = true;
    for (let y = 0; y < canvas.height; y += 128) {
      const height = Math.min(128, canvas.height - y);
      const p = a.getImageData(0, y, canvas.width, height).data;
      const q = b.getImageData(0, y, canvas.width, height).data;
      for (let i = 0; i < p.length; i++) if (p[i] !== q[i]) { matches = false; break; }
      if (!matches) break;
      await pause();
    }
  } catch { matches = false; }
  finally {
    if (decoded?.canvas) { decoded.canvas.width = 1; decoded.canvas.height = 1; }
    rememberOriginal(canvas, blob, matches ? mime : null);
  }
  return matches ? mime : null;
}
async function maskToPNG(mask, width, height) {
  const canvas = makeCanvas(width, height);
  try {
    const context = canvas.getContext('2d');
    for (let y = 0; y < height; y += 128) {
      const rows = Math.min(128, height - y);
      const image = context.createImageData(width, rows);
      for (let p = 0; p < width * rows; p++) image.data[p * 4 + 3] = mask[y * width + p];
      context.putImageData(image, 0, y);
      await pause();
    }
    return await canvasBlob(canvas);
  } finally { canvas.width = 1; canvas.height = 1; }
}
async function pngToMask(canvas) {
  const { width, height } = canvas;
  const mask = new Uint8Array(width * height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  for (let y = 0; y < height; y += 128) {
    const rows = Math.min(128, height - y);
    const data = context.getImageData(0, y, width, rows).data;
    for (let p = 0; p < width * rows; p++) mask[y * width + p] = data[p * 4 + 3];
    await pause();
  }
  return mask;
}

/** Stable immutable raster references are captured before any await. */
export async function encodeProjectV1(document) {
  validateDocument(document);
  if (document.layers.some(layer => layer.original && layer.blobMatchesRaster === false)) {
    throw Object.assign(new Error('Для сохранения исходного Blob отдельно от изменённого растра нужен проект v2. Формат v1 не может сохранить оба представления без потери оригинала.'), {code:'PROJECT_V1_ORIGINAL'});
  }
  const snapshot = {
    format: 'shtrih-lite', version: 1, width: document.width, height: document.height,
    name: text(document.name, 100, 'Имя проекта'), activeId: document.activeId,
    layers: document.layers.map(layer => ({ ...layerMetadata(layer), raster: layer.raster, original: layer.original, mask: layer.mask })),
    settings: sanitizeSettings(document.settings)
  };
  const parts = [], rasterParts = new Map(), maskParts = new Map();
  let offset = 0;
  const manifest = { ...snapshot, layers: [] };
  for (const layer of snapshot.layers) {
    const output = { ...layerMetadata(layer), raster: null, mask: null };
    if (layer.raster) {
      let cache = rasterParts.get(layer.raster);
      if (!cache) rasterParts.set(layer.raster, cache = new Map());
      let blob = cache.get(layer.original);
      if (!blob) {
        const originalMime = await matchingOriginalType(layer.raster, layer.original);
        blob = originalMime ? layer.original.slice(0, layer.original.size, originalMime) : await canvasBlob(layer.raster);
        cache.set(layer.original, blob);
      }
      const mime = blob.type.toLowerCase();
      if (!MIME_TYPES.has(mime) || blob.size < 1 || blob.size > LIMITS.partBytes) throw new Error('Не удалось сохранить растр: неподдерживаемый формат или больше 80 МиБ.');
      output.raster = { offset, length: blob.size, mime };
      parts.push(blob); offset += blob.size;
    }
    if (layer.mask) {
      let blob = maskParts.get(layer.mask);
      if (!blob) { blob = await maskToPNG(layer.mask, snapshot.width, snapshot.height); maskParts.set(layer.mask, blob); }
      if (blob.type !== 'image/png' || blob.size < 1 || blob.size > LIMITS.partBytes) throw new Error('Не удалось сохранить маску в PNG до 80 МиБ.');
      output.mask = { offset, length: blob.size, mime: 'image/png' };
      parts.push(blob); offset += blob.size;
    }
    if (offset + 12 > LIMITS.projectBytes) throw Object.assign(new Error('Для проекта нужен формат v2: больше 192 МиБ.'), {code:'PROJECT_V1_SIZE'});
    manifest.layers.push(output);
  }
  validateManifest(manifest, offset);
  const json = encoder.encode(JSON.stringify(manifest));
  if (json.byteLength > LIMITS.jsonBytes) throw new Error('Манифест проекта больше 128 КиБ.');
  if (12 + json.byteLength + offset > LIMITS.projectBytes) throw Object.assign(new Error('Для проекта нужен формат v2: больше 192 МиБ.'), {code:'PROJECT_V1_SIZE'});
  const header = new Uint8Array(12);
  header.set(encoder.encode(MAGIC));
  new DataView(header.buffer).setUint32(8, json.byteLength, true);
  return new Blob([header, json, ...parts], { type: 'application/octet-stream' });
}

async function decodeProjectV1(blob) {
  const { manifest, binaryOffset } = await readProjectManifest(blob);
  const layers = [];
  let transientCanvas = null;
  try {
    for (const entry of manifest.layers) {
      const layer = { ...layerMetadata(entry), raster: null, original: null, mask: null };
      layers.push(layer);
      if (entry.raster) {
        const part = entry.raster;
        const bytes = blob.slice(binaryOffset + part.offset, binaryOffset + part.offset + part.length, part.mime);
        const decoded = await decodeImage(bytes, { maxBytes: LIMITS.partBytes, maxSide: LIMITS.maxSide, maxPixels: LIMITS.layerPixels });
        transientCanvas = decoded.canvas;
        if (decoded.mime !== part.mime || decoded.width !== layer.width || decoded.height !== layer.height) invalid('Размер или формат растра не совпадает с манифестом.');
        layer.raster = decoded.canvas; layer.original = bytes;
        rememberOriginal(layer.raster, bytes, part.mime);
        transientCanvas = null;
      }
      if (entry.mask) {
        const part = entry.mask;
        const bytes = blob.slice(binaryOffset + part.offset, binaryOffset + part.offset + part.length, 'image/png');
        const decoded = await decodeImage(bytes, { maxBytes: LIMITS.partBytes, maxSide: LIMITS.maxSide, maxPixels: LIMITS.layerPixels });
        transientCanvas = decoded.canvas;
        if (decoded.mime !== 'image/png' || decoded.width !== manifest.width || decoded.height !== manifest.height) invalid('Размер или формат маски не совпадает с холстом.');
        layer.mask = await pngToMask(decoded.canvas);
        decoded.canvas.width = 1; decoded.canvas.height = 1;
        transientCanvas = null;
      }
      await pause();
    }
    const document = { name: manifest.name, width: manifest.width, height: manifest.height, activeId: manifest.activeId, settings: manifest.settings, layers };
    validateDocument(document);
    return document;
  } catch (error) {
    if (transientCanvas) { transientCanvas.width = 1; transientCanvas.height = 1; }
    for (const layer of layers) if (layer.raster) { layer.raster.width = 1; layer.raster.height = 1; }
    throw error;
  }
}

function knownKeys(value, keys, label) {
  object(value, label);
  const allowed = new Set(keys);
  for (const key of Object.keys(value)) if (!allowed.has(key)) invalid(`${label}: неподдерживаемое поле «${key.slice(0, 80)}».`);
}
function optionalNumber(value, fallback, min, max, label) { return value === undefined ? fallback : number(value, min, max, label); }
function optionalBool(value, fallback, label) { return value === undefined ? fallback : boolean(value, label); }
function base64Size(value, limit, label) {
  if (typeof value !== 'string' || value.length > Math.ceil(limit / 3) * 4 || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value)) invalid(`${label}: неверная Base64-строка или превышен размер.`);
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  if (value.slice(0, value.length - padding).includes('=')) invalid(`${label}: неверный Base64.`);
  const size = value.length / 4 * 3 - padding;
  if (size < 0 || size > limit) invalid(`${label}: превышен размер.`);
  return size;
}
async function decodeBase64(value, limit, label) {
  const size = base64Size(value, limit, label);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (let pos = 0; pos < value.length; pos += 262144) {
    let binary;
    try { binary = atob(value.slice(pos, pos + 262144)); } catch { invalid(`${label}: неверный Base64.`); }
    for (let i = 0; i < binary.length; i++) bytes[offset++] = binary.charCodeAt(i);
    await pause();
  }
  if (offset !== size) invalid(`${label}: неправильная длина Base64.`);
  return bytes;
}
function parseDataURL(value) {
  if (typeof value !== 'string') invalid('Старый исходник: ожидался data URL.');
  const comma = value.indexOf(',');
  if (comma < 0 || comma > 40 || !/^data:image\/(png|jpeg|webp);base64$/i.test(value.slice(0, comma))) invalid('Старый исходник: разрешены только Base64 PNG, JPEG и статический WebP.');
  const mime = value.slice(5, comma - 7).toLowerCase();
  const base64 = value.slice(comma + 1);
  base64Size(base64, LIMITS.importBytes, 'Старый исходник');
  return { mime, base64 };
}

/** Pure legacy structural preflight. Every stroke and point is bounded first. */
export function validateLegacy(value) {
  knownKeys(value, ['format', 'version', 'canvas', 'layers', 'activeLayerId', 'settings', 'name'], 'Старый проект');
  if (value.format !== 'shtrih-project' || value.version !== 5) invalid('Поддерживается только совместимое подмножество .shtrih v5.');
  knownKeys(value.canvas, ['width', 'height'], 'Старый холст');
  dimensions(value.canvas.width, value.canvas.height, 'Старый холст');
  if (!Array.isArray(value.layers) || value.layers.length < 1 || value.layers.length > LIMITS.layers) invalid('В старом проекте должно быть от 1 до 8 слоёв.');
  const width = value.canvas.width, height = value.canvas.height;
  const result = { width, height, name: value.name === undefined ? 'Импорт v5' : text(value.name, 100, 'Имя старого проекта'), activeId: text(value.activeLayerId, 100, 'Старый активный слой', true), settings: { ...DEFAULT_SETTINGS }, layers: [] };
  const settings = value.settings ?? {};
  knownKeys(settings, ['note', 'color', 'width'], 'Старые настройки');
  if (settings.note !== undefined) result.settings.prompt = text(settings.note, 11000, 'Старая заметка');
  if (settings.color !== undefined) {
    if (typeof settings.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(settings.color)) invalid('Неподдерживаемый цвет старой кисти.');
    result.settings.color = settings.color;
  }
  if (settings.width !== undefined) result.settings.brushSize = number(settings.width, 1, 512, 'Размер старой кисти');
  const ids = new Set();
  let pointCount = 0, maskPixels = 0, sourceBytes = 0, rasterPixels = 0;
  for (const valueLayer of value.layers) {
    knownKeys(valueLayer, ['type', 'id', 'name', 'x', 'y', 'scale', 'rotation', 'opacity', 'blend', 'visible', 'locked', 'aiSend', 'strokes', 'source', 'mask'], 'Старый слой');
    enumeration(valueLayer.type, new Set(['paint', 'image']), 'Тип старого слоя');
    const id = text(valueLayer.id, 100, 'ID старого слоя', true);
    if (ids.has(id)) invalid('Повторяющийся ID старого слоя.');
    ids.add(id);
    const layer = {
      id, name: valueLayer.name === undefined ? 'Слой v5' : text(valueLayer.name, 100, 'Имя старого слоя'),
      x: width / 2 + optionalNumber(valueLayer.x, 0, -1e7 + width / 2, 1e7 - width / 2, 'Старый X'),
      y: height / 2 + optionalNumber(valueLayer.y, 0, -1e7 + height / 2, 1e7 - height / 2, 'Старый Y'),
      scale: optionalNumber(valueLayer.scale, 1, 1e-6, 1e4, 'Старый масштаб'),
      rotation: optionalNumber(valueLayer.rotation, 0, -1e9, 1e9, 'Старый поворот'),
      opacity: optionalNumber(valueLayer.opacity, 1, 0, 1, 'Старая непрозрачность'),
      blend: valueLayer.blend === undefined || valueLayer.blend === 'normal' ? 'source-over' : enumeration(valueLayer.blend, BLENDS, 'Старое смешивание'),
      visible: optionalBool(valueLayer.visible, true, 'Старая видимость'), locked: optionalBool(valueLayer.locked, false, 'Старый замок'),
      aiSend: optionalBool(valueLayer.aiSend, true, 'Старый AI-флаг'), strokes: [], source: null, mask: null
    };
    const strokes = valueLayer.strokes ?? [];
    if (!Array.isArray(strokes) || strokes.length > 10000) invalid('Больше 10 000 штрихов в старом слое.');
    for (const stroke of strokes) {
      knownKeys(stroke, ['tool', 'color', 'width', 'points', 'legacyPaper'], 'Старый штрих');
      enumeration(stroke.tool, new Set(['pen', 'eraser']), 'Старый инструмент');
      if (typeof stroke.color !== 'string' || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(stroke.color)) invalid('Неподдерживаемый цвет старого штриха.');
      number(stroke.width, 0.1, 4096, 'Ширина старого штриха');
      if (stroke.legacyPaper !== undefined) boolean(stroke.legacyPaper, 'Старый бумажный ластик');
      if (!Array.isArray(stroke.points) || stroke.points.length < 1 || stroke.points.length > 20000) invalid('В старом штрихе должно быть от 1 до 20 000 точек.');
      pointCount += stroke.points.length;
      if (pointCount > 200000) invalid('Больше 200 000 точек в старом проекте.');
      const points = stroke.points.map(point => {
        if (!Array.isArray(point) || point.length !== 2) invalid('Неверная точка старого штриха.');
        return [number(point[0], -1e7, 1e7, 'X точки'), number(point[1], -1e7, 1e7, 'Y точки')];
      });
      layer.strokes.push({ tool: stroke.tool, color: stroke.color, width: stroke.width, points, legacyPaper: stroke.legacyPaper === true });
    }
    if (valueLayer.source != null) {
      knownKeys(valueLayer.source, ['dataURL', 'width', 'height', 'fit'], 'Старый исходник');
      const source = valueLayer.source;
      dimensions(source.width, source.height, 'Старый исходник');
      const data = parseDataURL(source.dataURL);
      sourceBytes += base64Size(data.base64, LIMITS.importBytes, 'Старый исходник');
      layer.source = { ...data, width: source.width, height: source.height, fit: enumeration(source.fit, new Set(['contain', 'cover']), 'Вписывание старого исходника') };
    }
    if (valueLayer.mask != null) {
      knownKeys(valueLayer.mask, ['width', 'height', 'encoding', 'data'], 'Старая маска');
      const mask = valueLayer.mask;
      dimensions(mask.width, mask.height, 'Старая маска');
      if (mask.encoding !== 'base64-u8' || base64Size(mask.data, LIMITS.layerPixels, 'Старая маска') !== mask.width * mask.height) invalid('Неверная длина или кодировка старой маски.');
      maskPixels += width * height;
      layer.mask = { width: mask.width, height: mask.height, data: mask.data };
    }
    if (layer.source || layer.strokes.length) rasterPixels += width * height;
    result.layers.push(layer);
  }
  if (!ids.has(result.activeId)) invalid('Старый активный слой не найден.');
  if (sourceBytes > LIMITS.originalBytes || rasterPixels > LIMITS.totalRasterPixels || maskPixels > LIMITS.maskPixels) invalid('Старый проект превышает бюджет исходников, растров или масок.');
  return result;
}

export async function importLegacy(blob) {
  if (!(blob instanceof Blob) || !blob.size || blob.size > LIMITS.legacyBytes) invalid('Старый проект больше 96 МиБ или пуст.');
  let parsed;
  try { parsed = await readLegacyJSON(blob); }
  catch (error) { if(error?.name==='AbortError')throw error;invalid(error?.code==='LEGACY_PREFLIGHT'?error.message:'Старый проект не является корректным UTF-8 JSON.'); }
  const legacy = validateLegacy(parsed);
  parsed = null;
  const document = { name: legacy.name, width: legacy.width, height: legacy.height, activeId: legacy.activeId, settings: legacy.settings, layers: [] };
  let transient = null;
  try {
    for (const old of legacy.layers) {
      const layer = { ...createLayer(document.width, document.height, old.name), id: old.id, x: old.x, y: old.y, scale: old.scale, rotation: old.rotation, opacity: old.opacity, blend: old.blend, visible: old.visible, locked: old.locked, aiSend: old.aiSend, adjust: { ...DEFAULT_ADJUST } };
      document.layers.push(layer);
      if (old.source || old.strokes.length) {
        layer.raster = makeCanvas(document.width, document.height);
        const context = layer.raster.getContext('2d');
        context.imageSmoothingEnabled = true; context.imageSmoothingQuality = 'high';
        if (old.source) {
          const source = old.source;
          const bytes = await decodeBase64(source.base64, LIMITS.importBytes, 'Старый исходник');
          const decoded = await decodeImage(new Blob([bytes], { type: source.mime }));
          transient = decoded.canvas;
          if (decoded.mime !== source.mime || decoded.width !== source.width || decoded.height !== source.height) invalid('Размер или формат старого исходника не совпадает с описанием.');
          const scale = (source.fit === 'cover' ? Math.max : Math.min)(document.width / decoded.width, document.height / decoded.height);
          const w = decoded.width * scale, h = decoded.height * scale;
          const x = (document.width - w) / 2, y = (document.height - h) / 2;
          context.imageSmoothingEnabled = !(scale === 1 && Number.isInteger(x) && Number.isInteger(y));
          context.drawImage(decoded.canvas, x, y, w, h);
          context.imageSmoothingEnabled = true;
          decoded.canvas.width = 1; decoded.canvas.height = 1; transient = null;
        }
        let processedPoints = 0;
        for (const stroke of old.strokes) {
          context.globalCompositeOperation = stroke.tool === 'eraser' && !stroke.legacyPaper ? 'destination-out' : 'source-over';
          context.strokeStyle = context.fillStyle = stroke.tool === 'eraser' ? '#fffdf6' : stroke.color;
          context.lineCap = context.lineJoin = 'round'; context.lineWidth = stroke.width;
          context.beginPath();
          if (stroke.points.length === 1) { context.arc(stroke.points[0][0], stroke.points[0][1], stroke.width / 2, 0, Math.PI * 2); context.fill(); }
          else {
            context.moveTo(stroke.points[0][0], stroke.points[0][1]);
            for (let p = 1; p < stroke.points.length; p++) context.lineTo(stroke.points[p][0], stroke.points[p][1]);
            context.stroke();
          }
          processedPoints += stroke.points.length;
          if (processedPoints >= 8192) { processedPoints = 0; await pause(); }
        }
      }
      if (old.mask) {
        const mask = old.mask;
        const bytes = await decodeBase64(mask.data, LIMITS.layerPixels, 'Старая маска');
        const mapping = matrixFor(layer).scale(document.width / mask.width, document.height / mask.height);
        layer.mask = await transformMask(bytes, mask.width, mask.height, mapping, document.width, document.height);
      }
      layer.original = null;
      await pause();
    }
    validateDocument(document);
    return document;
  } catch (error) {
    if (transient) { transient.width = 1; transient.height = 1; }
    for (const layer of document.layers) if (layer.raster) { layer.raster.width = 1; layer.raster.height = 1; }
    throw error;
  }
}

/** V2 is an explicit fallback for a model which cannot fit in lossless V1.
 * Raw pixels/masks are length-checked before allocation. Raster identity is
 * deduplicated; separate edited rasters remain separate. No JPEG re-encoding. */
export function projectStorageEstimate(document) {
  const r = validateDocument(document);
  return { ...r, v2UpperBytes: r.rasterBytes + r.maskBytes + r.originalBytes + LIMITS.jsonBytes + 12,
    stripeBytes: Math.min(PROJECT_STRIP_ROWS, Math.max(...document.layers.map(l => l.height))) *
      Math.max(document.width, ...document.layers.map(l => l.width)) * 4 };
}

export function validateManifestV2(value, binaryBytes) {
  object(value, 'Манифест v2'); number(binaryBytes, 0, PROJECT_V2_MAX_BYTES, 'Размер v2', true);
  if (value.format !== 'shtrih-lite' || value.version !== 2) invalid('Неподдерживаемый формат v2.');
  dimensions(value.width, value.height, 'Холст');
  if (!Array.isArray(value.layers) || value.layers.length < 1 || value.layers.length > LIMITS.layers ||
      !Array.isArray(value.resources) || value.resources.length > LIMITS.layers * 3) invalid('Недопустимое число слоёв или ресурсов v2.');
  const manifest = { format:'shtrih-lite', version:2, width:value.width, height:value.height,
    name:text(value.name,100,'Имя проекта'), activeId:text(value.activeId,100,'Активный слой',true),
    settings:sanitizeSettings(value.settings), layers:[], resources:[] };
  let offset=0;
  for (const entry of value.resources) {
    object(entry,'Ресурс v2'); dimensions(entry.width,entry.height,'Ресурс');
    const type=enumeration(entry.type,new Set(['rgba8','mask8','original']),'Тип ресурса');
    number(entry.offset,0,PROJECT_V2_MAX_BYTES,'Смещение',true);
    number(entry.length,1,LIMITS.partBytes,'Длина',true);
    if(entry.offset!==offset || entry.length>binaryBytes-offset)invalid('Бинарные диапазоны v2 повреждены, пересекаются или имеют пропуски.');
    if(type==='rgba8' && entry.length!==entry.width*entry.height*4 || type==='mask8' && entry.length!==entry.width*entry.height)invalid('Неверная длина пикселей v2.');
    const out={type,width:entry.width,height:entry.height,offset,length:entry.length};
    if(type==='original')out.mime=enumeration(entry.mime,MIME_TYPES,'Формат оригинала');
    if(!Array.isArray(entry.sha256)||entry.sha256.length!==Math.ceil(entry.length/1048576)||entry.sha256.some(x=>typeof x!=='string'||!/^[0-9a-f]{64}$/.test(x)))invalid('Некорректные контрольные суммы v2.');
    out.sha256=[...entry.sha256];manifest.resources.push(out);offset+=entry.length;
  }
  if(offset!==binaryBytes)invalid('Лишние байты после частей v2.');
  const used=new Set(),ids=new Set();let pixels=0,masks=0,originals=0;
  for(const entry of value.layers){
    const l=layerMetadataV2(entry);if(ids.has(l.id))invalid('Повторяющийся ID слоя.');ids.add(l.id);
    for(const [key,type] of [['raster','rgba8'],['mask','mask8'],['original','original']]){
      if(entry[key]===null){l[key]=null;continue;}
      const i=number(entry[key],0,manifest.resources.length-1,'Индекс ресурса',true),r=manifest.resources[i];
      if(!r || r.type!==type)invalid('Тип ссылки v2 не соответствует ресурсу.');
      const w=key==='mask'?manifest.width:l.width,h=key==='mask'?manifest.height:l.height;
      if ((key !== 'original' || l.blobMatchesRaster !== false) && (r.width!==w||r.height!==h)) invalid('Размер ресурса v2 не соответствует слою. Для отдельного оригинала требуется явное разделение с текущим растром.');
      l[key]=i;used.add(i);
      if(key==='raster')pixels+=w*h;else if(key==='mask')masks+=w*h;else originals+=r.length;
    }
    if(l.original!==null&&l.raster===null)invalid('Оригинал v2 без растра.');
    manifest.layers.push(l);
  }
  if(!ids.has(manifest.activeId)||used.size!==manifest.resources.length)invalid('Нет активного слоя или есть неиспользуемые ресурсы v2.');
  if(pixels>LIMITS.totalRasterPixels||masks>LIMITS.maskPixels||originals>LIMITS.originalBytes)invalid('Превышен бюджет модели v2.');
  return manifest;
}

export async function readProjectManifestV2(blob) {
  if(!(blob instanceof Blob)||blob.size<12||blob.size>PROJECT_V2_MAX_BYTES)invalid('Размер проекта v2 вне согласованного бюджета.');
  const header=new Uint8Array(await blob.slice(0,12).arrayBuffer());
  if(new TextDecoder().decode(header.subarray(0,8))!=='SHTLITE2')invalid('Неверная сигнатура SHTLITE2.');
  const n=new DataView(header.buffer).getUint32(8,true);
  if(!n||n>LIMITS.jsonBytes||n>blob.size-12)invalid('Неверная длина манифеста v2.');
  let parsed;try{parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await blob.slice(12,12+n).arrayBuffer()));}
  catch{invalid('Манифест v2 не является корректным UTF-8 JSON.');}
  return {manifest:validateManifestV2(parsed,blob.size-12-n),binaryOffset:12+n};
}

export async function encodeProjectV2(document,{signal}={}) {
  projectStorageEstimate(document);
  const snapshot={...document,settings:{...document.settings},layers:document.layers.map(l=>({...l,adjust:{...l.adjust}}))};
  const manifest={format:'shtrih-lite',version:2,width:snapshot.width,height:snapshot.height,
    name:snapshot.name,activeId:snapshot.activeId,settings:sanitizeSettings(snapshot.settings),layers:[],resources:[]};
  const parts=[],rasters=new Map(),masks=new Map(),originals=new Map();let offset=0;
  const add=(resource,blob)=>{const i=manifest.resources.length;manifest.resources.push({...resource,offset,length:blob.size});parts.push(blob);offset+=blob.size;return i;};
  for(const l of snapshot.layers){
    signal?.throwIfAborted();const out={...layerMetadataV2(l),raster:null,mask:null,original:null};
    if(l.raster){
      let i=rasters.get(l.raster);
      if(i===undefined){
        const stripes=[],ctx=l.raster.getContext('2d',{willReadFrequently:true});
        for(let y=0;y<l.height;y+=PROJECT_STRIP_ROWS){
          signal?.throwIfAborted();const rows=Math.min(PROJECT_STRIP_ROWS,l.height-y);
          stripes.push(new Blob([ctx.getImageData(0,y,l.width,rows).data]));await pause();
        }
        i=add({type:'rgba8',width:l.width,height:l.height},new Blob(stripes));stripes.length=0;rasters.set(l.raster,i);
      }
      out.raster=i;
      if(l.original){
        let j=originals.get(l.original);
        if(j===undefined){
          // Retain original metadata deliberately; never use it instead of current pixels.
          const decoded=await decodeImage(l.original,{maxBytes:LIMITS.partBytes,maxSide:LIMITS.maxSide,maxPixels:LIMITS.layerPixels,signal});
          try{if(l.blobMatchesRaster!==false&&(decoded.width!==l.width||decoded.height!==l.height))throw new Error('Размер сохраняемого оригинала отличается от слоя. Требуется явное разделение оригинала и текущего растра.');
            j=add({type:'original',mime:decoded.mime,width:decoded.width,height:decoded.height},l.original);originals.set(l.original,j);
          }finally{decoded.canvas.width=1;decoded.canvas.height=1;}
        }
        out.original=j;
      }
    }
    if(l.mask){let i=masks.get(l.mask);if(i===undefined){i=add({type:'mask8',width:snapshot.width,height:snapshot.height},new Blob([l.mask]));masks.set(l.mask,i);}out.mask=i;}
    manifest.layers.push(out);
  }
  for(let i=0;i<parts.length;i++)manifest.resources[i].sha256=await hashProjectPart(parts[i],signal);
  validateManifestV2(manifest,offset);
  const json=encoder.encode(JSON.stringify(manifest));
  if(json.length>LIMITS.jsonBytes||12+json.length+offset>PROJECT_V2_MAX_BYTES)throw new Error('Проект v2 превышает точный бюджет модели.');
  const header=new Uint8Array(12);header.set(encoder.encode('SHTLITE2'));new DataView(header.buffer).setUint32(8,json.length,true);
  signal?.throwIfAborted();return new Blob([header,json,...parts],{type:'application/octet-stream'});
}

export async function decodeProjectV2(blob,{signal}={}) {
  const {manifest,binaryOffset}=await readProjectManifestV2(blob),decoded=[];let transient=null;
  try{
    for(const r of manifest.resources){
      signal?.throwIfAborted();const bytes=blob.slice(binaryOffset+r.offset,binaryOffset+r.offset+r.length,r.mime||'application/octet-stream');
      const hashes=await hashProjectPart(bytes,signal);
      if(hashes.some((h,i)=>h!==r.sha256[i]))invalid('Контрольная сумма части v2 не совпадает.');
      if(r.type==='rgba8'){
        const canvas=makeCanvas(r.width,r.height);transient=canvas;const ctx=canvas.getContext('2d');
        for(let y=0;y<r.height;y+=PROJECT_STRIP_ROWS){
          signal?.throwIfAborted();const rows=Math.min(PROJECT_STRIP_ROWS,r.height-y),image=ctx.createImageData(r.width,rows);
          image.data.set(new Uint8Array(await bytes.slice(y*r.width*4,(y+rows)*r.width*4).arrayBuffer()));
          ctx.putImageData(image,0,y);await pause();
        }
        decoded.push(canvas);transient=null;
      }else if(r.type==='mask8')decoded.push(new Uint8Array(await bytes.arrayBuffer()));
      else{
        const d=await decodeImage(bytes,{maxBytes:LIMITS.partBytes,maxSide:LIMITS.maxSide,maxPixels:LIMITS.layerPixels,signal});transient=d.canvas;
        if(d.mime!==r.mime||d.width!==r.width||d.height!==r.height)invalid('Оригинал v2 не соответствует манифесту.');
        d.canvas.width=1;d.canvas.height=1;transient=null;decoded.push(bytes);
      }
    }
    const document={name:manifest.name,width:manifest.width,height:manifest.height,activeId:manifest.activeId,settings:manifest.settings,
      layers:manifest.layers.map(l=>({...layerMetadataV2(l),raster:l.raster===null?null:decoded[l.raster],mask:l.mask===null?null:decoded[l.mask],original:l.original===null?null:decoded[l.original]}))};
    validateDocument(document);signal?.throwIfAborted();return document;
  }catch(e){if(transient){transient.width=1;transient.height=1;}for(const r of decoded)if(r?.getContext){r.width=1;r.height=1;}throw e;}
}

export async function encodeProject(document,{version='auto',signal}={}) {
  validateDocument(document);signal?.throwIfAborted();
  const snapshot={...document,settings:{...document.settings},layers:document.layers.map(l=>({...l,adjust:{...l.adjust}}))};
  if(version===2)return encodeProjectV2(snapshot,{signal});
  if(version!==1&&version!=='auto')throw new Error('Неизвестная версия проекта.');
  try{const file=await encodeProjectV1(snapshot);signal?.throwIfAborted();return file;}
  catch(error){
    if(version===1||error?.name==='AbortError')throw error;
    // Raster encoding may fail independently of storage. Raw V2 avoids codecs
    // and compression-size assumptions; the current document stays untouched.
    signal?.throwIfAborted();await pause();return encodeProjectV2(snapshot,{signal});
  }
}
export async function decodeProject(blob,options={}) {
  if(!(blob instanceof Blob))invalid('Ожидался файл проекта.');
  const magic=new TextDecoder().decode(await blob.slice(0,8).arrayBuffer());
  return magic==='SHTLITE2'?decodeProjectV2(blob,options):decodeProjectV1(blob);
}

async function hashProjectPart(blob,signal){
  const hashes=[];
  for(let pos=0;pos<blob.size;pos+=1048576){signal?.throwIfAborted();const hash=await crypto.subtle.digest('SHA-256',await blob.slice(pos,pos+1048576).arrayBuffer());hashes.push(Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join(''));}
  return hashes;
}
