'use strict';

const MODES = {
  driving: ['DRIVE', 'en voiture'],
  walking: ['WALK', 'à pied'],
  bicycling: ['BICYCLE', 'à vélo'],
  transit: ['TRANSIT', 'en transports'],
};

function waypoint(value) {
  const coords = /^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/.exec(value);
  if (!coords) return { address: value };
  return { location: { latLng: { latitude: Number(coords[1]), longitude: Number(coords[2]) } } };
}

async function directions({ origin, destination, mode, departureAt, line }) {
  const key = process.env.GLYPHES_ROUTES_API_KEY;
  if (!origin) return { status: 'origin_required' };
  if (!key) return { status: 'not_configured' };

  const travelMode = MODES[mode][0];
  const body = { origin: waypoint(origin), destination: waypoint(destination), travelMode, languageCode: 'fr' };
  const fields = ['routes.duration', 'routes.distanceMeters'];
  if (mode === 'transit') {
    body.computeAlternativeRoutes = true;
    if (departureAt) body.departureTime = departureAt;
    fields.push('routes.legs.steps.transitDetails');
  }

  let response;
  try {
    response = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': fields.join(',') },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return { status: 'google_unavailable', httpStatus: response.status };
    response = await response.json();
  } catch {
    return { status: 'google_unavailable' };
  }

  const candidates = (response.routes || []).map(route => ({
    duration: route.duration,
    distanceMeters: route.distanceMeters,
    transit: (route.legs || []).flatMap(leg => (leg.steps || []).flatMap(({ transitDetails: step }) => step ? [{
      line: step.transitLine?.nameShort || step.transitLine?.name,
      direction: step.headsign,
      departureStop: step.stopDetails?.departureStop?.name,
      departureTime: step.stopDetails?.departureTime,
      arrivalStop: step.stopDetails?.arrivalStop?.name,
      arrivalTime: step.stopDetails?.arrivalTime,
    }] : [])),
  }));
  const routes = line ? candidates.filter(route => route.transit.some(step => step.line?.trim().toLowerCase() === line.toLowerCase())) : candidates;
  if (!routes.length) return { status: line ? 'line_not_returned' : 'no_route' };
  return { status: 'ok', source: 'Google Maps Routes API', routes };
}

module.exports = { MODES, directions };
