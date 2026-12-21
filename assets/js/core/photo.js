const MAX_SOURCE_BYTES = 25 * 1024 * 1024;

async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') {
    return await createImageBitmap(file);
  }
  return await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not decode image.')); };
    img.src = url;
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Could not encode image.'));
    }, type, quality);
  });
}

export async function processPhotoFile(file, { maxWidth = 1280, aspect = 16 / 10, quality = 0.82 } = {}) {
  if (!file) throw new Error('No image was selected.');
  if (!/^image\//i.test(file.type || '') || /svg/i.test(file.type || '')) throw new Error('Please choose a raster image file (JPEG, PNG, or WebP).');
  if (file.size > MAX_SOURCE_BYTES) throw new Error('Image is too large (25 MB maximum).');
  const image = await decodeImage(file);
  const sw = image.width || image.naturalWidth;
  const sh = image.height || image.naturalHeight;
  if (!sw || !sh) throw new Error('Image has invalid dimensions.');

  let cropW = sw;
  let cropH = Math.round(sw / aspect);
  if (cropH > sh) {
    cropH = sh;
    cropW = Math.round(sh * aspect);
  }
  const sx = Math.max(0, Math.floor((sw - cropW) / 2));
  const sy = Math.max(0, Math.floor((sh - cropH) / 2));
  const targetW = Math.min(maxWidth, Math.max(320, cropW));
  const targetH = Math.round(targetW / aspect);
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0f1117';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, sx, sy, cropW, cropH, 0, 0, targetW, targetH);
  if (typeof image.close === 'function') image.close();

  const mime = 'image/jpeg';
  const blob = await canvasToBlob(canvas, mime, quality);
  return { blob, mime, width: targetW, height: targetH, bytes: blob.size };
}
