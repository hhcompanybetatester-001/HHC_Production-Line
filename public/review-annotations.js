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
