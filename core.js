/* SHtrih Studio Lite HD 1.3 — local graphics, validation and immutable history. */
import {featherInward, featherSteps} from './feather.js';
export {featherInward};

const MiB = 1048576;
export const LIMITS = Object.freeze({
  maxSide: 4096, layerPixels: 16777216, totalRasterPixels: 134217728,
  maskPixels: 33554432, layers: 8, importBytes: 32 * MiB,
  importBatchBytes: 128 * MiB, originalBytes: 192 * MiB,
  projectBytes: 192 * MiB, jsonBytes: 128 * 1024, partBytes: 80 * MiB,
  legacyBytes: 96 * MiB, historyEntries: 80, historyBytes: 96 * MiB,
  aiInputs: 8, aiInputBytes: 8 * MiB, aiInputPixels: 48000000,
  aiBodyBytes: 30 * MiB, aiResults: 4, aiCandidates: 8,
  aiResultBytes: 20 * MiB, aiSide: 8192, aiPixels: 32000000
});
export const DEFAULT_ADJUST = Object.freeze({
  brightness: 0, contrast: 0, saturation: 0, temperature: 0, gamma: 100, sharpness: 0
});
export const DEFAULT_SETTINGS = Object.freeze({
  prompt: '', mode: 'generate', aspect: '1:1', feather: 8,
  color: '#22252C', brushSize: 32, hardness: 100, brushOpacity: 100
});
export const ASPECTS = Object.freeze(['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16']);
export const BLENDS = Object.freeze(['source-over', 'multiply', 'screen']);

export function yieldTask() { return new Promise(resolve => setTimeout(resolve, 0)); }
function fail(message, code = 'INVALID_DATA') {
  const error = new Error(message);
  error.code = code;
  error.isShtrihError = true;
  throw error;
}
function bounded(value, minimum, maximum, label, integer = false) {
  if (!Number.isFinite(value) || value < minimum || value > maximum || (integer && !Number.isInteger(value))) {
    fail(`Некорректное значение «${label}».`);
  }
  return value;
}
export function checkDimensions(width, height, maxSide = LIMITS.maxSide, maxPixels = LIMITS.layerPixels) {
  bounded(width, 1, maxSide, 'ширина', true);
  bounded(height, 1, maxSide, 'высота', true);
  if (width * height > maxPixels) fail('Размер изображения превышает допустимое число пикселей.', 'PIXEL_LIMIT');
  return width * height;
}
function checkText(value, maximum, label, nonempty = false) {
  if (typeof value !== 'string' || value.length > maximum || (nonempty && !value.trim()) || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(value)) {
    fail(`Некорректное поле «${label}».`);
  }
}
export function validateAdjust(adjust) {
  if (!adjust || typeof adjust !== 'object' || Array.isArray(adjust)) fail('Некорректная коррекция фотографии.');
  for (const key of ['brightness', 'contrast', 'saturation', 'temperature']) bounded(adjust[key], -100, 100, key);
  bounded(adjust.gamma, 50, 200, 'gamma');
  bounded(adjust.sharpness, 0, 100, 'sharpness');
  return adjust;
}
export function validateSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) fail('Некорректные настройки проекта.');
  checkText(settings.prompt, 11000, 'промт');
  if (!['generate', 'sketch', 'edit', 'mask', 'merge'].includes(settings.mode) || !ASPECTS.includes(settings.aspect)) fail('Неизвестный режим AI или пропорции.');
  if (!/^#[0-9a-f]{6}$/iu.test(settings.color)) fail('Некорректный цвет кисти.');
  bounded(settings.feather, 0, 30, 'растушёвка', true);
  bounded(settings.brushSize, 1, 512, 'размер кисти');
  bounded(settings.hardness, 0, 100, 'жёсткость');
  bounded(settings.brushOpacity, 1, 100, 'непрозрачность кисти');
  return settings;
}
export function createLayer(width, height, name = 'Рисунок') {
  checkDimensions(width, height);
  const token = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return {
    id: `layer-${token}`, name: String(name).slice(0, 100), width, height,
    x: width / 2, y: height / 2, scale: 1, rotation: 0, flipX: false, flipY: false,
    opacity: 1, blend: 'source-over', visible: true, locked: false, aiSend: true,
    adjust: {...DEFAULT_ADJUST}, raster: null, original: null, mask: null
  };
}
export function createDocument(width = 1920, height = 1080, name = 'Без названия') {
  checkDimensions(width, height);
  const layer = createLayer(width, height);
  return {name: String(name).slice(0, 100), width, height, activeId: layer.id, layers: [layer], settings: {...DEFAULT_SETTINGS}};
}
export function cloneDocument(doc) {
  return {...doc, settings: {...doc.settings}, layers: doc.layers.map(layer => ({...layer, adjust: {...layer.adjust}}))};
}
export function validateDocument(doc) {
  if (!doc || typeof doc !== 'object') fail('Отсутствует документ.');
  const pixels = checkDimensions(doc.width, doc.height);
  checkText(doc.name, 100, 'имя проекта');
  if (!Array.isArray(doc.layers) || doc.layers.length < 1 || doc.layers.length > LIMITS.layers) fail('Проект должен содержать от 1 до 8 слоёв.', 'LAYER_LIMIT');
  const ids = new Set();
  let rasterPixels = 0, maskPixels = 0, originalBytes = 0;
  for (const layer of doc.layers) {
    if (!layer || typeof layer !== 'object') fail('Некорректный слой.');
    checkText(layer.id, 100, 'id слоя', true);
    if (ids.has(layer.id)) fail('Идентификаторы слоёв повторяются.');
    ids.add(layer.id);
    checkText(layer.name, 100, 'имя слоя');
    const size = checkDimensions(layer.width, layer.height);
    bounded(layer.x, -1e7, 1e7, 'X'); bounded(layer.y, -1e7, 1e7, 'Y');
    bounded(layer.scale, 1e-6, 1e4, 'масштаб'); bounded(layer.rotation, -1e9, 1e9, 'поворот');
    bounded(layer.opacity, 0, 1, 'непрозрачность');
    if (!BLENDS.includes(layer.blend)) fail('Неизвестный режим смешивания.');
    for (const flag of ['visible', 'locked', 'aiSend', 'flipX', 'flipY']) if (typeof layer[flag] !== 'boolean') fail(`Некорректный флаг ${flag}.`);
    // An absent value makes no identity claim. false explicitly distinguishes
    // an archived source Blob from a changed raster (for example an alpha crop).
    if (layer.blobMatchesRaster !== undefined && typeof layer.blobMatchesRaster !== 'boolean') fail('Некорректный флаг соответствия оригинала текущему растру.');
    validateAdjust(layer.adjust);
    if (layer.raster != null) {
      if (layer.raster.width !== layer.width || layer.raster.height !== layer.height || typeof layer.raster.getContext !== 'function') fail('Размер растра не соответствует слою.');
      rasterPixels += size;
    }
    if (layer.mask != null) {
      if (!(layer.mask instanceof Uint8Array || layer.mask instanceof Uint8ClampedArray) || layer.mask.length !== pixels) fail('Размер маски не соответствует холсту.');
      maskPixels += layer.mask.length;
    }
    if (layer.original != null) {
      if (!(layer.original instanceof Blob) || layer.original.size > LIMITS.partBytes) fail('Недопустимый оригинал слоя.');
      originalBytes += layer.original.size;
    }
  }
  if (!ids.has(doc.activeId)) fail('Активный слой отсутствует.');
  if (rasterPixels > LIMITS.totalRasterPixels) fail('Превышен бюджет растров.', 'RASTER_LIMIT');
  if (maskPixels > LIMITS.maskPixels) fail('Превышен общий бюджет масок: 33 554 432 пикселя.', 'MASK_LIMIT');
  if (originalBytes > LIMITS.originalBytes) fail('Оригиналы занимают больше 192 МиБ.', 'ORIGINAL_LIMIT');
  validateSettings(doc.settings);
  return {rasterPixels, maskPixels, originalBytes, rasterBytes: rasterPixels * 4, maskBytes: maskPixels};
}

export function makeCanvas(width, height) {
  checkDimensions(width, height, LIMITS.aiSide, LIMITS.aiPixels);
  try {
    let canvas;
    if (typeof document !== 'undefined') canvas = document.createElement('canvas');
    else if (typeof OffscreenCanvas !== 'undefined') canvas = new OffscreenCanvas(width, height);
    else fail('В этой среде недоступен Canvas 2D.');
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d', {willReadFrequently: true});
    if (!ctx) fail('Браузер не выделил память для холста.', 'MEMORY');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    return canvas;
  } catch (error) {
    if (error?.isShtrihError) throw error;
    fail('Не удалось создать растр. Сохраните проект и освободите память.', 'MEMORY');
  }
}
export function cloneCanvas(canvas) {
  if (!canvas) return null;
  const output = makeCanvas(canvas.width, canvas.height);
  try {
    const ctx = output.getContext('2d');
    ctx.imageSmoothingEnabled = false; ctx.drawImage(canvas, 0, 0); ctx.imageSmoothingEnabled = true;
  }
  catch { output.width = output.height = 1; fail('Не удалось скопировать растр. Исходник не изменён.', 'MEMORY'); }
  return output;
}
export async function canvasBlob(canvas, mime = 'image/png', quality) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) fail('Неизвестный формат экспорта.');
  try {
    const blob = typeof canvas.convertToBlob === 'function'
      ? await canvas.convertToBlob({type: mime, quality})
      : await new Promise((resolve, reject) => {
        canvas.toBlob(value => value ? resolve(value) : reject(new Error('Пустой результат кодирования.')), mime, quality);
      });
    if (!blob || !blob.size) fail('Браузер не смог закодировать изображение.', 'ENCODE');
    return blob;
  } catch (error) {
    if (error?.isShtrihError) throw error;
    fail('Не удалось закодировать изображение. Сохраните проект и освободите память.', 'ENCODE');
  }
}

let crcTable;
function crc32(bytes, start, end) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let value = n;
      for (let k = 0; k < 8; k++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      crcTable[n] = value >>> 0;
    }
  }
  let value = 0xffffffff;
  for (let i = start; i < end; i++) value = crcTable[(value ^ bytes[i]) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}
function tag(bytes, offset, count = 4) { return String.fromCharCode(...bytes.subarray(offset, offset + count)); }
function inspectPNG(bytes, view) {
  let offset = 8, width = 0, height = 0, data = false, end = false, chunks = 0;
  while (offset + 12 <= bytes.length) {
    if (++chunks > 100000) fail('Слишком много блоков PNG.');
    const size = view.getUint32(offset), type = tag(bytes, offset + 4);
    const finish = offset + 12 + size;
    if (finish > bytes.length || !/^[A-Za-z]{4}$/u.test(type)) fail('PNG повреждён: неверная длина блока.');
    if (chunks === 1 && (type !== 'IHDR' || size !== 13)) fail('PNG повреждён: отсутствует IHDR.');
    if (type === 'IHDR') {
      if (chunks !== 1 || size !== 13) fail('PNG содержит повторный или неверный IHDR.');
      width = view.getUint32(offset + 8); height = view.getUint32(offset + 12);
      if (!width || !height) fail('PNG имеет нулевые размеры.');
      const depth = bytes[offset + 16], color = bytes[offset + 17];
      const depths = {0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16]};
      if (!depths[color]?.includes(depth) || bytes[offset + 18] !== 0 || bytes[offset + 19] !== 0 || bytes[offset + 20] > 1) fail('PNG содержит неподдерживаемые параметры.');
    }
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') fail('Анимированный PNG не поддерживается.');
    if (type === 'IDAT' && size) data = true;
    if (crc32(bytes, offset + 4, offset + 8 + size) !== view.getUint32(offset + 8 + size)) fail('PNG повреждён: контрольная сумма блока не совпадает.');
    offset = finish;
    if (type === 'IEND') {
      if (size !== 0 || !data || offset !== bytes.length) fail('PNG повреждён: неверный завершающий блок.');
      end = true; break;
    }
  }
  if (!end || !width || !height) fail('PNG усечён или не содержит полное изображение.');
  return {mime: 'image/png', width, height, rawWidth: width, rawHeight: height, orientation: 1};
}
function exifOrientation(bytes, offset, end) {
  if (end - offset < 14 || tag(bytes, offset, 6) !== 'Exif\0\0') return 1;
  const base = offset + 6;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const byteOrder = tag(bytes, base, 2), little = byteOrder === 'II';
  if (!little && byteOrder !== 'MM') fail('Повреждён EXIF: порядок байтов.');
  if (view.getUint16(base + 2, little) !== 42) fail('Повреждён EXIF: неверный TIFF.');
  const relative = view.getUint32(base + 4, little), ifd = base + relative;
  if (relative < 8 || ifd + 2 > end) fail('Повреждён EXIF: смещение.');
  const count = view.getUint16(ifd, little);
  if (count > 4096 || ifd + 2 + count * 12 > end) fail('Повреждён EXIF: длина каталога.');
  for (let i = 0; i < count; i++) {
    const at = ifd + 2 + i * 12;
    if (view.getUint16(at, little) !== 0x0112) continue;
    if (view.getUint16(at + 2, little) !== 3 || view.getUint32(at + 4, little) !== 1) fail('Повреждена EXIF-ориентация.');
    const value = view.getUint16(at + 8, little);
    if (value < 1 || value > 8) fail('Недопустимая EXIF-ориентация.');
    return value;
  }
  return 1;
}
function inspectJPEG(bytes, view) {
  let offset = 2, rawWidth = 0, rawHeight = 0, orientation = 1, scanned = false, ended = false, segments = 0;
  while (offset < bytes.length) {
    if (++segments > 100000) fail('Слишком много сегментов JPEG.');
    if (bytes[offset++] !== 255) fail('JPEG повреждён: неверный маркер.');
    while (offset < bytes.length && bytes[offset] === 255) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0xd9) { ended = true; break; }
    if (marker === 0xd8 || marker === 0 || (marker >= 0xd0 && marker <= 0xd7)) fail('JPEG повреждён: неожиданный маркер.');
    if (marker === 0x01) continue;
    if (offset + 2 > bytes.length) break;
    const size = view.getUint16(offset);
    if (size < 2 || offset + size > bytes.length) fail('JPEG усечён: неверная длина сегмента.');
    const dataAt = offset + 2, end = offset + size;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (size < 8 || bytes[dataAt] !== 8) fail('Поддерживаются обычные 8-битные JPEG.');
      if (rawWidth) fail('JPEG содержит несколько кадров.');
      rawHeight = view.getUint16(dataAt + 1); rawWidth = view.getUint16(dataAt + 3);
      const channels = bytes[dataAt + 5];
      if (![1, 3, 4].includes(channels) || size !== 8 + 3 * channels || !rawWidth || !rawHeight) fail('JPEG содержит неверный заголовок кадра.');
    } else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      fail('Этот вариант JPEG не поддерживается.');
    }
    if (marker === 0xe1 && tag(bytes, dataAt, 6) === 'Exif\0\0') orientation = exifOrientation(bytes, dataAt, end);
    offset = end;
    if (marker === 0xda) {
      if (!rawWidth || size < 6) fail('JPEG содержит неверное начало данных.');
      scanned = true;
      // Scan entropy bytes, skipping byte stuffing and restart markers; leave the next marker to the outer loop.
      while (offset < bytes.length) {
        if (bytes[offset] !== 255) { offset++; continue; }
        const first = offset;
        while (offset < bytes.length && bytes[offset] === 255) offset++;
        if (offset >= bytes.length) break;
        if (bytes[offset] === 0 || (bytes[offset] >= 0xd0 && bytes[offset] <= 0xd7)) { offset++; continue; }
        offset = first; break;
      }
    }
  }
  if (!ended || !scanned || !rawWidth || offset !== bytes.length) fail('JPEG усечён, повреждён или содержит лишние данные.');
  const swapped = orientation >= 5;
  return {mime: 'image/jpeg', width: swapped ? rawHeight : rawWidth, height: swapped ? rawWidth : rawHeight, rawWidth, rawHeight, orientation};
}
function inspectWebP(bytes, view) {
  if (view.getUint32(4, true) + 8 !== bytes.length) fail('WebP усечён или содержит лишние данные.');
  let offset = 12, declaredW = 0, declaredH = 0, width = 0, height = 0, images = 0, chunks = 0;
  while (offset + 8 <= bytes.length) {
    if (++chunks > 100000) fail('Слишком много блоков WebP.');
    const type = tag(bytes, offset), size = view.getUint32(offset + 4, true), p = offset + 8;
    const end = p + size, paddedEnd = end + (size & 1);
    if (paddedEnd > bytes.length) fail('WebP повреждён: неверная длина блока.');
    if (type === 'ANIM' || type === 'ANMF') fail('Анимированный WebP не поддерживается.');
    if (type === 'VP8X') {
      if (chunks !== 1 || size !== 10) fail('Неверный заголовок WebP VP8X.');
      if (bytes[p] & 2) fail('Анимированный WebP не поддерживается.');
      declaredW = 1 + bytes[p + 4] + (bytes[p + 5] << 8) + (bytes[p + 6] << 16);
      declaredH = 1 + bytes[p + 7] + (bytes[p + 8] << 8) + (bytes[p + 9] << 16);
    }
    if (type === 'VP8 ') {
      if (++images > 1 || size < 10 || bytes[p] & 1 || bytes[p + 3] !== 0x9d || bytes[p + 4] !== 1 || bytes[p + 5] !== 0x2a) fail('Повреждён кадр WebP VP8.');
      width = view.getUint16(p + 6, true) & 0x3fff;
      height = view.getUint16(p + 8, true) & 0x3fff;
    }
    if (type === 'VP8L') {
      if (++images > 1 || size < 5 || bytes[p] !== 0x2f || (bytes[p + 4] >>> 5) !== 0) fail('Повреждён кадр WebP VP8L.');
      width = 1 + bytes[p + 1] + ((bytes[p + 2] & 0x3f) << 8);
      height = 1 + (bytes[p + 2] >>> 6) + (bytes[p + 3] << 2) + ((bytes[p + 4] & 0x0f) << 10);
    }
    offset = paddedEnd;
  }
  if (offset !== bytes.length || images !== 1 || !width || !height || (declaredW && (width !== declaredW || height !== declaredH))) fail('WebP не содержит корректного статического кадра.');
  return {mime: 'image/webp', width, height, rawWidth: width, rawHeight: height, orientation: 1};
}
export function inspectImage(input) {
  const bytes = input instanceof Uint8Array ? input : input instanceof ArrayBuffer ? new Uint8Array(input) : null;
  if (!bytes || bytes.length < 12) fail('Файл слишком короткий или не является изображением.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] === 137 && tag(bytes, 1, 3) === 'PNG' && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) return inspectPNG(bytes, view);
  if (bytes[0] === 255 && bytes[1] === 216) return inspectJPEG(bytes, view);
  if (tag(bytes, 0) === 'RIFF' && tag(bytes, 8) === 'WEBP') return inspectWebP(bytes, view);
  fail('Поддерживаются PNG, JPEG и статический WebP. SVG, HTML и анимация не принимаются.', 'IMAGE_FORMAT');
}
async function validatePNGStream(bytes, info, signal) {
  // Image decoders may accept a partially damaged PNG and return a partial bitmap.
  // Validate the entire zlib stream, exact scanline lengths and row filters first.
  if (typeof DecompressionStream === 'undefined') fail('Для полной проверки PNG нужен актуальный Chromium с DecompressionStream.', 'IMAGE_DECODE');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), ranges = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = view.getUint32(offset);
    if (tag(bytes, offset + 4) === 'IDAT') ranges.push([offset + 8, offset + 8 + size]);
    offset += size + 12;
  }
  const channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[bytes[25]], bits = bytes[24] * channels;
  const passes = [];
  if (bytes[28] === 0) passes.push({span: 1 + Math.ceil(info.width * bits / 8), rows: info.height});
  else {
    for (const [x, y, dx, dy] of [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]]) {
      if (info.width <= x || info.height <= y) continue;
      passes.push({span: 1 + Math.ceil(Math.ceil((info.width - x) / dx) * bits / 8), rows: Math.ceil((info.height - y) / dy)});
    }
  }
  const expected = passes.reduce((sum, pass) => sum + pass.span * pass.rows, 0);
  let part = 0, total = 0, passIndex = 0, rowOffset = 0, rowsDone = 0;
  const compressed = new ReadableStream({pull(controller) {
    if (part === ranges.length) { controller.close(); return; }
    const [start, end] = ranges[part++]; controller.enqueue(bytes.subarray(start, end));
  }});
  const reader = compressed.pipeThrough(new DecompressionStream('deflate')).getReader();
  try {
    while (true) {
      signal?.throwIfAborted();
      const {value, done} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > expected) fail('PNG содержит больше данных пикселей, чем указано в размерах.', 'IMAGE_DECODE');
      let offset = 0;
      while (offset < value.length) {
        const pass = passes[passIndex];
        if (!pass) fail('PNG содержит лишние строки.', 'IMAGE_DECODE');
        if (!rowOffset && value[offset] > 4) fail('PNG содержит неверный фильтр строки.', 'IMAGE_DECODE');
        const count = Math.min(value.length - offset, pass.span - rowOffset);
        offset += count; rowOffset += count;
        if (rowOffset === pass.span) {
          rowOffset = 0; rowsDone++;
          if (rowsDone === pass.rows) { passIndex++; rowsDone = 0; }
        }
      }
    }
    if (total !== expected || passIndex !== passes.length || rowOffset) fail('PNG содержит неполный поток пикселей.', 'IMAGE_DECODE');
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error?.name === 'AbortError' || error?.isShtrihError) throw error;
    fail('PNG повреждён: поток пикселей не декодируется полностью.', 'IMAGE_DECODE');
  } finally { reader.releaseLock(); }
}
export async function decodeImage(blob, {maxBytes = LIMITS.importBytes, maxSide = LIMITS.maxSide, maxPixels = LIMITS.layerPixels, signal} = {}) {
  if (!(blob instanceof Blob) || !blob.size) fail('Пустой или недопустимый файл изображения.');
  if (blob.size > maxBytes) fail(`Размер файла превышает предел ${Math.round(maxBytes / MiB)} МиБ.`, 'FILE_LIMIT');
  signal?.throwIfAborted();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const info = inspectImage(bytes);
  checkDimensions(info.width, info.height, maxSide, maxPixels);
  if (info.mime === 'image/png') await validatePNGStream(bytes, info, signal);
  const original = blob.type === info.mime ? blob : new Blob([blob], {type: info.mime});
  let bitmap = null, canvas = null;
  try {
    signal?.throwIfAborted();
    bitmap = await createImageBitmap(original, {imageOrientation: 'from-image'});
    signal?.throwIfAborted();
    if (bitmap.width !== info.width || bitmap.height !== info.height) fail('Декодированные размеры не совпадают с заголовком изображения.');
    checkDimensions(bitmap.width, bitmap.height, maxSide, maxPixels);
    canvas = makeCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(bitmap, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.getImageData(0, 0, 1, 1);
    return {canvas, blob: original, ...info};
  } catch (error) {
    if (canvas) canvas.width = canvas.height = 1;
    if (error?.name === 'AbortError' || error?.isShtrihError) throw error;
    fail('Изображение повреждено, не декодируется полностью или не хватает памяти.', 'IMAGE_DECODE');
  } finally {
    bitmap?.close();
  }
}

export function matrixValues(layer) {
  const angle = layer.rotation * Math.PI / 180;
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  const sx = layer.scale * (layer.flipX ? -1 : 1), sy = layer.scale * (layer.flipY ? -1 : 1);
  const a = cosine * sx, b = sine * sx, c = -sine * sy, d = cosine * sy;
  return {a, b, c, d, e: layer.x - a * layer.width / 2 - c * layer.height / 2,
    f: layer.y - b * layer.width / 2 - d * layer.height / 2};
}
export function matrixFor(layer) {
  const {a, b, c, d, e, f} = matrixValues(layer);
  return new DOMMatrix([a, b, c, d, e, f]);
}
function applyMatrix(ctx, matrix) {
  const values = [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f];
  const rounded = values.map(value => Math.round(value));
  const exactGrid = values.every((value, i) => Math.abs(value - rounded[i]) < 1e-9) &&
    Math.abs(rounded[0]) + Math.abs(rounded[1]) === 1 && Math.abs(rounded[2]) + Math.abs(rounded[3]) === 1 &&
    Math.abs(rounded[0] * rounded[3] - rounded[1] * rounded[2]) === 1;
  // Grid-aligned 1:1 moves, quarter turns and flips must copy pixels without a resampling filter.
  ctx.imageSmoothingEnabled = !exactGrid;
  ctx.imageSmoothingQuality = 'high';
  ctx.setTransform(...(exactGrid ? rounded : values));
}
function isNeutral(adjust) { return Object.keys(DEFAULT_ADJUST).every(key => adjust[key] === DEFAULT_ADJUST[key]); }
const adjustmentCache = new Map();
let adjustmentCacheBytes = 0;
const CACHE_LIMIT = 64 * MiB;
export function clearAdjustmentCache() { adjustmentCache.clear(); adjustmentCacheBytes = 0; }
function cacheAdjustment(raster, key, canvas) {
  const old = adjustmentCache.get(raster);
  if (old) { adjustmentCacheBytes -= old.bytes; adjustmentCache.delete(raster); }
  const bytes = canvas.width * canvas.height * 4;
  while (adjustmentCache.size && adjustmentCacheBytes + bytes > CACHE_LIMIT) {
    const oldest = adjustmentCache.keys().next().value;
    adjustmentCacheBytes -= adjustmentCache.get(oldest).bytes;
    adjustmentCache.delete(oldest);
  }
  if (bytes <= CACHE_LIMIT) { adjustmentCache.set(raster, {key, canvas, bytes}); adjustmentCacheBytes += bytes; }
}

/** Color correction is computed once from the untouched source, then optional alpha-aware sharpening. */
export function correctPixels(input, width, height, adjust) {
  validateAdjust(adjust);
  if (input.length !== width * height * 4) fail('Неверный размер массива коррекции.');
  const output = new Uint8ClampedArray(input.length);
  const brightness = adjust.brightness * 2.55;
  const contrast = Math.pow((adjust.contrast + 100) / 100, 2);
  const saturation = 1 + adjust.saturation / 100;
  const temperature = adjust.temperature * .6;
  const exponent = 100 / adjust.gamma;
  const gamma = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) gamma[i] = Math.round(255 * Math.pow(i / 255, exponent));
  const clamp = value => Math.min(255, Math.max(0, Math.round(value)));
  for (let i = 0; i < input.length; i += 4) {
    let r = (input[i] - 127.5) * contrast + 127.5 + brightness + temperature;
    let g = (input[i + 1] - 127.5) * contrast + 127.5 + brightness;
    let b = (input[i + 2] - 127.5) * contrast + 127.5 + brightness - temperature;
    const luminance = .2126 * r + .7152 * g + .0722 * b;
    r = luminance + (r - luminance) * saturation;
    g = luminance + (g - luminance) * saturation;
    b = luminance + (b - luminance) * saturation;
    output[i] = gamma[clamp(r)]; output[i + 1] = gamma[clamp(g)]; output[i + 2] = gamma[clamp(b)]; output[i + 3] = input[i + 3];
  }
  if (!adjust.sharpness) return output;
  const sharpened = new Uint8ClampedArray(output);
  const amount = adjust.sharpness * .015;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    if (!output[i + 3]) continue;
    const left = (y * width + Math.max(0, x - 1)) * 4;
    const right = (y * width + Math.min(width - 1, x + 1)) * 4;
    const top = (Math.max(0, y - 1) * width + x) * 4;
    const bottom = (Math.min(height - 1, y + 1) * width + x) * 4;
    const totalAlpha = output[i + 3] * 4 + output[left + 3] + output[right + 3] + output[top + 3] + output[bottom + 3];
    for (let channel = 0; channel < 3; channel++) {
      const mean = (output[i + channel] * output[i + 3] * 4 + output[left + channel] * output[left + 3] +
        output[right + channel] * output[right + 3] + output[top + channel] * output[top + 3] + output[bottom + channel] * output[bottom + 3]) / totalAlpha;
      sharpened[i + channel] = Math.round(output[i + channel] + amount * (output[i + channel] - mean));
    }
  }
  return sharpened;
}
export async function getAdjustedRaster(layer) {
  if (!layer.raster) return null;
  validateAdjust(layer.adjust);
  if (isNeutral(layer.adjust)) return layer.raster;
  const key = Object.keys(DEFAULT_ADJUST).map(name => layer.adjust[name]).join(',');
  const cached = adjustmentCache.get(layer.raster);
  if (cached?.key === key) {
    adjustmentCache.delete(layer.raster); adjustmentCache.set(layer.raster, cached);
    return cached.canvas;
  }
  const {width, height} = layer.raster;
  const canvas = makeCanvas(width, height), source = layer.raster.getContext('2d'), target = canvas.getContext('2d');
  try {
    for (let y = 0; y < height; y += 128) {
      const rows = Math.min(128, height - y), first = Math.max(0, y - 1), last = Math.min(height, y + rows + 1);
      const image = source.getImageData(0, first, width, last - first);
      const corrected = correctPixels(image.data, width, last - first, layer.adjust);
      const output = target.createImageData(width, rows);
      output.data.set(corrected.subarray((y - first) * width * 4, (y - first + rows) * width * 4));
      target.putImageData(output, 0, y);
      await yieldTask();
    }
    cacheAdjustment(layer.raster, key, canvas);
    return canvas;
  } catch (error) {
    canvas.width = canvas.height = 1;
    if (error?.isShtrihError) throw error;
    fail('Не удалось вычислить коррекцию. Исходный растр сохранён.', 'MEMORY');
  }
}
export async function renderComposite(doc) {
  validateDocument(doc);
  const canvas = makeCanvas(doc.width, doc.height), ctx = canvas.getContext('2d');
  try {
    for (const layer of doc.layers) {
      if (!layer.visible || !layer.raster || !layer.opacity) continue;
      const raster = await getAdjustedRaster(layer);
      ctx.save();
      applyMatrix(ctx, matrixFor(layer));
      ctx.globalAlpha = layer.opacity; ctx.globalCompositeOperation = layer.blend;
      ctx.drawImage(raster, 0, 0); ctx.restore();
    }
    return canvas;
  } catch (error) { canvas.width = canvas.height = 1; throw error; }
}
export async function renderTarget(doc, layer) {
  checkDimensions(doc.width, doc.height);
  const canvas = makeCanvas(doc.width, doc.height), ctx = canvas.getContext('2d');
  try {
    const raster = await getAdjustedRaster(layer);
    if (raster) { applyMatrix(ctx, matrixFor(layer)); ctx.drawImage(raster, 0, 0); }
    ctx.resetTransform();
    return canvas;
  } catch (error) { canvas.width = canvas.height = 1; throw error; }
}
export async function renderReference(layer) { return getAdjustedRaster(layer); }
export function fitImage(source, width, height, mode = 'contain') {
  if (!['contain', 'cover', 'stretch'].includes(mode)) fail('Неизвестный способ совмещения.');
  if (!source || !Number.isFinite(source.width) || !Number.isFinite(source.height) || source.width < 1 || source.height < 1) fail('Отсутствует растр для совмещения.');
  const canvas = makeCanvas(width, height), ctx = canvas.getContext('2d');
  if (mode === 'stretch') {
    ctx.imageSmoothingEnabled = source.width !== width || source.height !== height;
    ctx.drawImage(source, 0, 0, width, height);
  }
  else {
    const scale = mode === 'contain' ? Math.min(width / source.width, height / source.height) : Math.max(width / source.width, height / source.height);
    const w = source.width * scale, h = source.height * scale;
    const x = (width - w) / 2, y = (height - h) / 2;
    ctx.imageSmoothingEnabled = !(scale === 1 && Number.isInteger(x) && Number.isInteger(y));
    ctx.drawImage(source, x, y, w, h);
  }
  return canvas;
}

function checkMaskArray(mask, width, height) {
  checkDimensions(width, height);
  if (!(mask instanceof Uint8Array || mask instanceof Uint8ClampedArray) || mask.length !== width * height) fail('Неверный массив маски.');
}
export function maskBounds(mask, width, height) {
  if (mask == null) return null;
  checkMaskArray(mask, width, height);
  let left = width, right = -1, top = height, bottom = -1;
  for (let y = 0; y < height; y++) {
    let first = -1, last = -1;
    for (let x = 0; x < width; x++) if (mask[y * width + x]) { if (first < 0) first = x; last = x; }
    if (first >= 0) { left = Math.min(left, first); right = Math.max(right, last); top = Math.min(top, y); bottom = y; }
  }
  return right < 0 ? null : {x: left, y: top, width: right - left + 1, height: bottom - top + 1};
}
/** Forward affine map in document coordinates; bilinear coverage uses pixel centers. */
export async function transformMask(mask, width, height, matrix, newWidth = width, newHeight = height) {
  if (mask == null) return null;
  checkMaskArray(mask, width, height); checkDimensions(newWidth, newHeight);
  const {a, b, c, d, e, f} = matrix;
  if (![a, b, c, d, e, f].every(Number.isFinite)) fail('Некорректное преобразование маски.');
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-16) fail('Невозможно обратить преобразование маски.');
  if (a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0 && width === newWidth && height === newHeight) return new Uint8Array(mask);
  const output = new Uint8Array(newWidth * newHeight);
  if (a === 1 && b === 0 && c === 0 && d === 1 && Number.isInteger(e) && Number.isInteger(f)) {
    const fromX = Math.max(0, -e), toX = Math.min(width, newWidth - e);
    if (toX <= fromX) return output;
    for (let y = Math.max(0, -f); y < Math.min(height, newHeight - f); y++) {
      output.set(mask.subarray(y * width + fromX, y * width + toX), (y + f) * newWidth + fromX + e);
      if (y % 128 === 0) await yieldTask();
    }
    return output;
  }
  const ia = d / determinant, ib = -b / determinant, ic = -c / determinant, id = a / determinant;
  const ie = (c * f - d * e) / determinant, iff = (b * e - a * f) / determinant;
  const at = (x, y) => x < 0 || y < 0 || x >= width || y >= height ? 0 : mask[y * width + x];
  for (let y = 0; y < newHeight; y++) {
    for (let x = 0; x < newWidth; x++) {
      const sx = ia * (x + .5) + ic * (y + .5) + ie - .5, sy = ib * (x + .5) + id * (y + .5) + iff - .5;
      const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
      output[y * newWidth + x] = Math.round(at(x0, y0) * (1 - fx) * (1 - fy) + at(x0 + 1, y0) * fx * (1 - fy) +
        at(x0, y0 + 1) * (1 - fx) * fy + at(x0 + 1, y0 + 1) * fx * fy);
    }
    if ((y + 1) % 128 === 0) await yieldTask();
  }
  return output;
}
/**
 * v1 stores only the current canvas-sized mask. Until canonical masks have a
 * versioned representation, UI geometry may only permute exact pixel centers
 * without losing any nonzero coverage. This is a safety limit, not a canonical
 * mask implementation. The lower-level transformMask remains for legacy import.
 */
export function assertMaskTransformSafe(mask, width, height, matrix, newWidth = width, newHeight = height) {
  if (mask == null) return matrix;
  checkMaskArray(mask, width, height); checkDimensions(newWidth, newHeight);
  const values = [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f];
  if (!values.every(Number.isFinite)) fail('Некорректное преобразование маски.');
  const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-16) fail('Невозможно обратить преобразование маски.');
  const bounds = maskBounds(mask, width, height);
  if (!bounds) return matrix; // There are no original coverage bytes to lose.
  const rounded = values.map(Math.round);
  const [a,b,c,d,e,f] = rounded;
  const lattice = values.every((value,index) => Math.abs(value-rounded[index]) < 1e-8) &&
    Math.abs(a)+Math.abs(c) === 1 && Math.abs(b)+Math.abs(d) === 1 &&
    Math.abs(a)+Math.abs(b) === 1 && Math.abs(c)+Math.abs(d) === 1;
  const advice = 'Сначала сохраните проект с исходной маской. Для такой трансформации очистите маску и создайте её заново после изменения геометрии; исходник останется в сохранённом проекте.';
  if (!lattice) fail(`Преобразование пересэмплирует маску и может необратимо изменить её покрытие. ${advice}`, 'MASK_RESAMPLE_BLOCKED');
  const corners = [[bounds.x,bounds.y],[bounds.x+bounds.width-1,bounds.y],
    [bounds.x,bounds.y+bounds.height-1],[bounds.x+bounds.width-1,bounds.y+bounds.height-1]];
  for (const [x,y] of corners) {
    const nx=a*(x+.5)+c*(y+.5)+e-.5, ny=b*(x+.5)+d*(y+.5)+f-.5;
    if (nx<0 || ny<0 || nx>=newWidth || ny>=newHeight) {
      fail(`Часть исходной маски выйдет за холст и будет потеряна. ${advice}`, 'MASK_CROP_BLOCKED');
    }
  }
  // Normalize only floating-point trig noise around quarter-turns. The exact
  // signed permutation prevents a subsequent bilinear pass changing coverage.
  return {a,b,c,d,e,f};
}
export async function transformMaskSafe(mask, width, height, matrix, newWidth = width, newHeight = height) {
  const exact = assertMaskTransformSafe(mask, width, height, matrix, newWidth, newHeight);
  return transformMask(mask, width, height, exact, newWidth, newHeight);
}

export async function featherMask(mask, width, height, radius, {signal} = {}) {
  checkMaskArray(mask, width, height);
  bounded(radius, 0, 30, 'растушёвка', true);
  signal?.throwIfAborted();
  if (!radius) return new Uint8Array(mask);
  if (typeof Worker !== 'undefined') {
    try {
      return await new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./feather.js', import.meta.url), {type: 'module'});
        let finished = false;
        const finish = (error, value) => {
          if (finished) return;
          finished = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); worker.terminate();
          if (error) reject(error); else resolve(value);
        };
        const onAbort = () => finish(signal.reason ?? new DOMException('Отменено', 'AbortError'));
        const timer = setTimeout(() => finish(new Error('Worker не ответил.')), 45000);
        signal?.addEventListener('abort', onAbort, {once: true});
        worker.onmessage = event => {
          const data = event.data;
          if (data.error) finish(new Error(data.error));
          else if (!(data.buffer instanceof ArrayBuffer) || data.buffer.byteLength !== mask.length) finish(new Error('Неверный ответ worker.'));
          else finish(null, new Uint8Array(data.buffer));
        };
        worker.onerror = event => { event.preventDefault(); finish(new Error('Worker растушёвки недоступен.')); };
        try {
          const copy = new Uint8Array(mask);
          worker.postMessage({id: 1, width, height, radius, buffer: copy.buffer}, [copy.buffer]);
        } catch (error) { finish(error); }
      });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      // Same generator guarantees byte-identical output if worker creation/CSP/resources fail.
    }
  }
  const iterator = featherSteps(mask, width, height, radius);
  let step;
  do { signal?.throwIfAborted(); step = iterator.next(); if (!step.done) await yieldTask(); } while (!step.done);
  return step.value;
}
export async function blendMasked(before, after, mask, width, height, {signal} = {}) {
  checkMaskArray(mask, width, height);
  if (!(before instanceof Uint8Array || before instanceof Uint8ClampedArray) || !(after instanceof Uint8Array || after instanceof Uint8ClampedArray) ||
      before.length !== width * height * 4 || after.length !== before.length) fail('Размеры RGBA-кадров для маски не совпадают.');
  const output = new Uint8ClampedArray(before.length);
  for (let row = 0; row < height; row += 128) {
    signal?.throwIfAborted();
    const end = Math.min(height, row + 128) * width;
    for (let pixel = row * width; pixel < end; pixel++) {
      const i = pixel * 4, coverage = mask[pixel];
      if (coverage === 0 || coverage === 255) {
        const source = coverage === 0 ? before : after;
        output[i] = source[i]; output[i + 1] = source[i + 1]; output[i + 2] = source[i + 2]; output[i + 3] = source[i + 3];
      } else {
        const t = coverage / 255, a = before[i + 3] * (1 - t), b = after[i + 3] * t, alpha = a + b;
        output[i + 3] = Math.round(alpha);
        output[i] = alpha ? Math.round((before[i] * a + after[i] * b) / alpha) : 0;
        output[i + 1] = alpha ? Math.round((before[i + 1] * a + after[i + 1] * b) / alpha) : 0;
        output[i + 2] = alpha ? Math.round((before[i + 2] * a + after[i + 2] * b) / alpha) : 0;
      }
    }
    await yieldTask();
  }
  return output;
}

export function sanitizeFilename(value) {
  let name = String(value ?? '').replace(/[\u0000-\u001F\u007F<>:"/\\|?*\u202A-\u202E\u2066-\u2069]/gu, '_').replace(/\s+/gu, ' ').trim().replace(/[. ]+$/gu, '');
  const extension = name.match(/\.(?:shtrih-lite|shtrih|png|jpe?g|webp|txt|json|zip)$/iu)?.[0] ?? '';
  let base = extension ? name.slice(0, -extension.length) : name;
  base = Array.from(base).slice(0, 100).join('').replace(/[. ]+$/gu, '');
  if (!base || base === '.' || base === '..') base = 'ШТРИХ';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(base)) base = `_${base}`;
  return base + extension;
}

function snapshot(doc) {
  const copy = cloneDocument(doc);
  Object.freeze(copy.settings);
  for (const layer of copy.layers) { Object.freeze(layer.adjust); Object.freeze(layer); }
  Object.freeze(copy.layers);
  return Object.freeze(copy);
}
function resourceMap(doc) {
  const resources = new Map();
  for (const layer of doc.layers) {
    if (layer.raster) resources.set(layer.raster, layer.raster.width * layer.raster.height * 4);
    if (layer.mask) resources.set(layer.mask.buffer, layer.mask.buffer.byteLength);
    if (layer.original) resources.set(layer.original, layer.original.size);
  }
  return resources;
}
function metadataBytes(doc) {
  return 1024 + (doc.name?.length ?? 0) * 2 + (doc.settings?.prompt?.length ?? 0) * 2 + doc.layers.reduce((total, layer) => total + 512 + (layer.name?.length ?? 0) * 2, 0);
}
function retainedBytes(entries) {
  if (!entries.length) return 0;
  const resources = new Map();
  let minimumLive = Infinity, metadata = 0;
  for (const entry of entries) for (const doc of [entry.before, entry.after]) {
    const current = resourceMap(doc);
    let live = 0;
    for (const [resource, bytes] of current) { resources.set(resource, Math.max(bytes, resources.get(resource) ?? 0)); live += bytes; }
    minimumLive = Math.min(minimumLive, live);
    metadata += metadataBytes(doc);
  }
  let total = 0;
  for (const bytes of resources.values()) total += bytes;
  // The current document already owns one of these snapshots. Count the worst extra
  // resources at any undo position rather than charging all eight unchanged layers per edit.
  return Math.max(0, total - minimumLive) + metadata;
}
export class History {
  constructor({maxEntries = LIMITS.historyEntries, maxBytes = LIMITS.historyBytes} = {}) {
    bounded(maxEntries, 1, LIMITS.historyEntries, 'глубина истории', true);
    bounded(maxBytes, 1, LIMITS.historyBytes, 'бюджет истории', true);
    this.maxEntries = maxEntries; this.maxBytes = maxBytes; this.past = []; this.future = [];
  }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
  get undoLabel() { return this.past.at(-1)?.label ?? ''; }
  get redoLabel() { return this.future.at(-1)?.label ?? ''; }
  get bytes() { return retainedBytes([...this.past, ...this.future]); }
  estimate(before, after) { return retainedBytes([{before, after}]); }
  canRecord(before, after) { return this.estimate(before, after) <= this.maxBytes; }
  record(before, after, label = 'Правка', {allowUntracked = false} = {}) {
    if (!this.canRecord(before, after)) {
      if (!allowUntracked) fail('Эта операция превышает бюджет Undo 96 МиБ. Подтвердите выполнение без отмены до изменения проекта.', 'HISTORY_LIMIT');
      this.clear(); return false;
    }
    const entry = {before: snapshot(before), after: snapshot(after), label: String(label).slice(0, 200)};
    const next = [...this.past, entry];
    while (next.length > this.maxEntries || retainedBytes(next) > this.maxBytes) next.shift();
    this.past = next; this.future = [];
    return true;
  }
  undo() {
    const entry = this.past.pop();
    if (!entry) return null;
    this.future.push(entry);
    return cloneDocument(entry.before);
  }
  redo() {
    const entry = this.future.pop();
    if (!entry) return null;
    this.past.push(entry);
    return cloneDocument(entry.after);
  }
  clear() { this.past = []; this.future = []; }
}
