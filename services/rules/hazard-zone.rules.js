import { fail } from './agency.rules.js';
import { COMMAND_CENTER } from './advisory.rules.js';

// Standing hazard zones (flood-prone, landslide-prone…): an outline drawn on the map that stays
// until archived. Unlike advisories they have no expiry.
const HAZARD_TYPES = ['FLOOD', 'LANDSLIDE', 'STORM_SURGE', 'OTHER'];
const RISK_LEVELS = ['HIGH', 'MODERATE', 'LOW'];
const MIN_POINTS = 3;
const MAX_POINTS = 200;
// Rough Philippine bounds, so a misplaced click far outside the country is rejected.
const inPhilippines = (latitude, longitude) => latitude >= 4 && latitude <= 22 && longitude >= 116 && longitude <= 127;
const round = value => Math.round(value * 1e6) / 1e6;

const text = (value, label, max, required) => {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string' || value.length > max) fail(`Invalid ${label}.`);
  const trimmed = value.trim();
  if (required && !trimmed) fail(`Enter the ${label}.`);
  return trimmed;
};

// Twice the signed area in squared degrees (shoelace formula); only compared with zero.
const doubledArea = points => points.reduce((sum, point, index) => {
  const next = points[(index + 1) % points.length];
  return sum + point.longitude * next.latitude - next.longitude * point.latitude;
}, 0);

// The outline as corner points in drawing order, without repeating the first point at the end.
// Drafts may have an unfinished outline; publishing needs a closed shape of at least 3 corners.
function boundaryInput(value, publishing) {
  if (value === undefined || value === null) value = [];
  if (!Array.isArray(value) || value.length > MAX_POINTS) fail(`Draw the zone with at most ${MAX_POINTS} points.`);
  const points = value.map(point => {
    const { latitude, longitude } = point || {};
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !inPhilippines(latitude, longitude)) fail('Draw the zone on the map.');
    return { latitude: round(latitude), longitude: round(longitude) };
  });
  const first = points[0]; const last = points[points.length - 1];
  if (points.length > 1 && first.latitude === last.latitude && first.longitude === last.longitude) points.pop();
  if (publishing && points.length < MIN_POINTS) fail(`Draw the zone with at least ${MIN_POINTS} points.`);
  if (points.length >= MIN_POINTS && doubledArea(points) === 0) fail('The zone outline has no area. Spread the points out.');
  return points;
}

// Drafts only need a name; publishing needs the outline citizens will see.
function hazardZoneInput(input, { publishing = false } = {}) {
  if (!input || typeof input !== 'object') fail('Hazard zone details are required.');
  const hazardType = input.hazardType || 'FLOOD';
  const riskLevel = input.riskLevel || 'MODERATE';
  if (!HAZARD_TYPES.includes(hazardType)) fail('Choose a valid hazard type.');
  if (!RISK_LEVELS.includes(riskLevel)) fail('Choose a valid risk level.');
  return {
    name: text(input.name, 'zone name', 120, true),
    hazardType, riskLevel,
    description: text(input.description, 'description', 1000, false),
    agencyId: text(input.agencyId || COMMAND_CENTER, 'issuing agency', 60, true),
    boundary: boundaryInput(input.boundary, publishing),
  };
}

// What the citizen app may read: no author IDs or internal status.
const publicHazardZone = zone => ({
  name: zone.name, hazardType: zone.hazardType, riskLevel: zone.riskLevel, description: zone.description || '',
  agencyName: zone.agencyName, boundary: zone.boundary || [], publishedAt: zone.publishedAt, updatedAt: zone.updatedAt,
});

export { HAZARD_TYPES, RISK_LEVELS, MIN_POINTS, MAX_POINTS, hazardZoneInput, publicHazardZone };
