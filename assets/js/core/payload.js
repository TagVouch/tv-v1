function clean(value) {
  return value == null ? '' : String(value).trim();
}

function fromObject(obj) {
  const custom = obj.c || obj.custom || obj.custom_fields || {};
  return {
    serial: clean(obj.s ?? obj.sn ?? obj.serial ?? obj.serial_number),
    brand: clean(obj.b ?? obj.brand),
    model: clean(obj.m ?? obj.model),
    description: clean(obj.d ?? obj.desc ?? obj.description),
    custom: typeof custom === 'object' && custom ? custom : {}
  };
}

function decodeBase64Url(value) {
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
    return new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

function fromUrl(raw) {
  try {
    const url = new URL(raw);
    const params = url.searchParams;
    const data = params.get('data') || params.get('tv');
    if (data) {
      const decoded = decodeBase64Url(data);
      if (decoded) {
        const parsed = parseTagPayload(decoded);
        if (parsed.serial || parsed.brand || parsed.model) return parsed;
      }
    }
    const serial = params.get('s') || params.get('sn') || params.get('serial');
    const brand = params.get('b') || params.get('brand');
    const model = params.get('m') || params.get('model');
    const description = params.get('d') || params.get('desc') || params.get('description');
    if (serial || brand || model || description) {
      return {
        serial: clean(serial),
        brand: clean(brand),
        model: clean(model),
        description: clean(description),
        custom: {}
      };
    }
    if (url.hash && url.hash.length > 1) {
      const hashRaw = url.hash.slice(1);
      const routeMatch = hashRaw.match(/^\/?(?:scan|station|item|asset)\/([^/?#]+)/i);
      if (routeMatch && routeMatch[1]) {
        const targetSerial = clean(decodeURIComponent(routeMatch[1]));
        if (targetSerial) return { serial: targetSerial, brand: '', model: '', description: '', custom: {} };
      }
      const hash = decodeURIComponent(hashRaw);
      if (hash.startsWith('{')) return parseTagPayload(hash);
      const hashParsed = parseTagPayload(hash);
      if (hashParsed.serial) return hashParsed;
    }
    const pathParts = url.pathname.split('/').filter(Boolean);
    if (pathParts.length) return { serial: clean(decodeURIComponent(pathParts[pathParts.length - 1])), brand: '', model: '', description: '', custom: {} };
  } catch {
    return null;
  }
  return null;
}

export function parseTagPayload(input) {
  const raw = clean(input);
  const empty = { serial: '', brand: '', model: '', description: '', custom: {} };
  if (!raw) return { ...empty, raw, kind: 'empty' };

  if (raw.startsWith('{')) {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') return { ...fromObject(obj), raw, kind: 'json' };
    } catch {
      // fall through to other formats
    }
  }

  if (/^(https?:\/\/|tagvouch:\/\/)/i.test(raw)) {
    const parsed = fromUrl(raw);
    if (parsed) return { ...parsed, raw, kind: 'url' };
  }

  if (raw.includes('|')) {
    const parts = raw.split('|').map((part) => part.trim());
    return {
      serial: clean(parts[0]),
      brand: clean(parts[1]),
      model: clean(parts[2]),
      description: parts.slice(3).join('|').trim(),
      custom: {},
      raw,
      kind: 'pipe'
    };
  }

  return { ...empty, serial: raw, raw, kind: 'plain' };
}

function compactObject(asset) {
  const obj = {};
  if (clean(asset.serial_number)) obj.s = clean(asset.serial_number);
  if (clean(asset.brand)) obj.b = clean(asset.brand);
  if (clean(asset.model)) obj.m = clean(asset.model);
  if (clean(asset.description)) obj.d = clean(asset.description);
  const custom = asset.custom_fields && typeof asset.custom_fields === 'object' ? asset.custom_fields : {};
  if (Object.keys(custom).length) obj.c = custom;
  return obj;
}

function pipeSafe(value) {
  return clean(value).replace(/[|\r\n]+/g, ' ').trim();
}

export function buildTagPayload(asset, format = 'json') {
  const serial = clean(asset.serial_number ?? asset.serial);
  const brand = clean(asset.brand);
  const model = clean(asset.model);
  const description = clean(asset.description);

  if (format === 'url') {
    const params = new URLSearchParams();
    if (serial) params.set('s', serial);
    if (brand) params.set('b', brand);
    if (model) params.set('m', model);
    if (description) params.set('d', description);
    return `https://tagvouch.app/tag?${params.toString()}`;
  }

  if (format === 'pipe') {
    return [pipeSafe(serial), pipeSafe(brand), pipeSafe(model), pipeSafe(description)].join('|');
  }

  return JSON.stringify(compactObject({ serial_number: serial, brand, model, description, custom_fields: asset.custom_fields }));
}

export function payloadFormatFromSetting(value) {
  return ['json', 'pipe', 'url'].includes(value) ? value : 'json';
}

export function identifierFromPayload(parsed, rawInput = '') {
  if (parsed && parsed.serial) return parsed.serial;
  return clean(rawInput);
}
