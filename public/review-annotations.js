const finite = value => typeof value === 'number' && Number.isFinite(value);
const unit = value => finite(value) && value >= 0 && value <= 1;

export function normalizeAnnotation(value) {
  if (value == null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.type === 'point' && unit(value.x) && unit(value.y)) return { type: 'point', x: value.x, y: value.y };
  if (value.type === 'rect' && unit(value.x) && unit(value.y) && unit(value.width) && unit(value.height)
      && value.width > 0 && value.height > 0 && value.x + value.width <= 1 && value.y + value.height <= 1) {
    return { type: 'rect', x: value.x, y: value.y, width: value.width, height: value.height };
  }
  if (value.type === 'freehand' && Array.isArray(value.points) && value.points.length >= 2 && value.points.length <= 500
      && value.points.every(point => Array.isArray(point) && point.length === 2 && unit(point[0]) && unit(point[1]))) {
    return { type: 'freehand', points: value.points.map(point => [point[0], point[1]]) };
  }
  return null;
}

export function annotationToSvg(value) {
  const annotation = normalizeAnnotation(value);
  if (!annotation) return '';
  if (annotation.type === 'point') return `<circle cx="${annotation.x * 100}" cy="${annotation.y * 100}" r="1.8"/>`;
  if (annotation.type === 'rect') return `<rect x="${annotation.x * 100}" y="${annotation.y * 100}" width="${annotation.width * 100}" height="${annotation.height * 100}" rx="1"/>`;
  return `<polyline points="${annotation.points.map(point => point.map(value => value * 100).join(',')).join(' ')}"/>`;
}

export function videoContentRect(container, videoWidth, videoHeight) {
  const width = Number(container?.width);
  const height = Number(container?.height);
  const mediaWidth = Number(videoWidth);
  const mediaHeight = Number(videoHeight);
  if (![width, height, mediaWidth, mediaHeight].every(value => Number.isFinite(value) && value > 0)) return null;
  const scale = Math.min(width / mediaWidth, height / mediaHeight);
  const contentWidth = mediaWidth * scale;
  const contentHeight = mediaHeight * scale;
  const clean = value => Math.abs(value) < 1e-10 ? 0 : Number(value.toFixed(10));
  return { x: clean((width - contentWidth) / 2), y: clean((height - contentHeight) / 2), width: clean(contentWidth), height: clean(contentHeight) };
}

export function normalizedVideoPoint(point, rect) {
  if (!point || !rect || ![point.x, point.y, rect.x, rect.y, rect.width, rect.height].every(finite) || rect.width <= 0 || rect.height <= 0) return null;
  if (point.x < rect.x || point.y < rect.y || point.x > rect.x + rect.width || point.y > rect.y + rect.height) return null;
  return { x: (point.x - rect.x) / rect.width, y: (point.y - rect.y) / rect.height };
}
