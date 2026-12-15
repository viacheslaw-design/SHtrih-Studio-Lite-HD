/* Shared, deterministic inward chamfer feather. This file is also an ES-module worker. */
function checkMask(mask, width, height, radius) {
  if (!(mask instanceof Uint8Array || mask instanceof Uint8ClampedArray) ||
      !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > 4096 || height > 4096 ||
      mask.length !== width * height || !Number.isInteger(radius) || radius < 0 || radius > 30) {
    throw new Error('Некорректная маска или радиус растушёвки (0–30 px).');
  }
}

/** Yields once per 128 rows, allowing an identical cooperative fallback in the page. */
export function* featherSteps(mask, width, height, radius) {
  checkMask(mask, width, height, radius);
  if (radius === 0) return new Uint8Array(mask);
  const count = mask.length;
  const distance = new Float32Array(count);
  const output = new Uint8Array(count);
  const diagonal = Math.SQRT2;
  const stripe = Math.max(width * 128, 1);
  for (let start = 0; start < count; start += stripe) {
    const end = Math.min(count, start + stripe);
    for (let i = start; i < end; i++) distance[i] = mask[i] ? radius + 1 : 0;
    yield;
  }
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      if (!mask[i]) continue;
      let d = distance[i];
      if (x > 0) d = Math.min(d, distance[i - 1] + 1);
      if (y > 0) {
        d = Math.min(d, distance[i - width] + 1);
        if (x > 0) d = Math.min(d, distance[i - width - 1] + diagonal);
        if (x + 1 < width) d = Math.min(d, distance[i - width + 1] + diagonal);
      }
      distance[i] = d;
    }
    if ((y + 1) % 128 === 0) yield;
  }
  for (let y = height - 1; y >= 0; y--) {
    const row = y * width;
    for (let x = width - 1; x >= 0; x--) {
      const i = row + x;
      if (!mask[i]) continue;
      let d = distance[i];
      if (x + 1 < width) d = Math.min(d, distance[i + 1] + 1);
      if (y + 1 < height) {
        d = Math.min(d, distance[i + width] + 1);
        if (x > 0) d = Math.min(d, distance[i + width - 1] + diagonal);
        if (x + 1 < width) d = Math.min(d, distance[i + width + 1] + diagonal);
      }
      distance[i] = d;
    }
    if (y % 128 === 0) yield;
  }
  for (let start = 0; start < count; start += stripe) {
    const end = Math.min(count, start + stripe);
    for (let i = start; i < end; i++) {
      output[i] = mask[i] ? Math.round(mask[i] * Math.min(1, distance[i] / radius)) : 0;
    }
    yield;
  }
  return output;
}

export function featherInward(mask, width, height, radius) {
  const iterator = featherSteps(mask, width, height, radius);
  let step = iterator.next();
  while (!step.done) step = iterator.next();
  return step.value;
}

if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {
  globalThis.onmessage = ({data}) => {
    try {
      const result = featherInward(new Uint8Array(data.buffer), data.width, data.height, data.radius);
      globalThis.postMessage({id: data.id, buffer: result.buffer}, [result.buffer]);
    } catch (error) {
      globalThis.postMessage({id: data?.id, error: error instanceof Error ? error.message : 'Ошибка растушёвки.'});
    }
  };
}
