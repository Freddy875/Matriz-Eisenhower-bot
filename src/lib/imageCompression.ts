export async function compressImageToDataUrl(
  file: File,
  maxBytes: number,
  maxDimension = 1400,
): Promise<{ dataUrl: string; base64: string; mimeType: string; sizeBytes: number }> {
  const img = await loadImageFromFile(file);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('No se pudo procesar la imagen en el navegador.');
  }

  let scale = Math.min(1, maxDimension / Math.max(img.width, img.height));
  let quality = 0.85;
  let dataUrl = '';
  let sizeBytes = Infinity;

  for (let attempt = 0; attempt < 8; attempt++) {
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));
    canvas.width = width;
    canvas.height = height;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    dataUrl = canvas.toDataURL('image/jpeg', quality);
    const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    sizeBytes = Math.floor((b64.length * 3) / 4);

    if (sizeBytes <= maxBytes) {
      return {
        dataUrl,
        base64: b64,
        mimeType: 'image/jpeg',
        sizeBytes,
      };
    }

    if (quality > 0.45) {
      quality -= 0.12;
    } else {
      scale *= 0.8;
    }
  }

  throw new Error('No se pudo comprimir la imagen por debajo del límite permitido.');
}

function loadImageFromFile(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('No se pudo leer el archivo de imagen.'));
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('El archivo seleccionado no es una imagen válida.'));
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}
