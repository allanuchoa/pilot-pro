// Conversao Geografica <-> UTM (SIRGAS 2000 / GRS80; equivale a WGS84 no nivel centimetrico).
// Porte do conversorCoordenadasUTM.py (EPSG:319xx) sem dependencias: serie de Kruger padrao.

const A = 6378137;
const F = 1 / 298.257222101; // GRS80 (SIRGAS 2000)
const K0 = 0.9996;
const E2 = F * (2 - F);
const EP2 = E2 / (1 - E2);
const DEG = Math.PI / 180;

function centralMeridian(zone) {
  return (zone - 1) * 6 - 180 + 3;
}

function meridianArc(phi) {
  return A * (
    (1 - E2 / 4 - 3 * E2 ** 2 / 64 - 5 * E2 ** 3 / 256) * phi -
    (3 * E2 / 8 + 3 * E2 ** 2 / 32 + 45 * E2 ** 3 / 1024) * Math.sin(2 * phi) +
    (15 * E2 ** 2 / 256 + 45 * E2 ** 3 / 1024) * Math.sin(4 * phi) -
    (35 * E2 ** 3 / 3072) * Math.sin(6 * phi)
  );
}

/**
 * Converte latitude/longitude (graus decimais) para UTM.
 * @param {number} lat
 * @param {number} lon
 * @param {number} [forceZone] Zona fixa (ex.: manter todos os pontos de uma missao na mesma zona)
 * @returns {{zone: number, hemisphere: 'N'|'S', easting: number, northing: number, epsg: number|null}}
 */
export function latLonToUtm(lat, lon, forceZone) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -80 || lat > 84 || lon < -180 || lon > 180) {
    throw new Error('Latitude/longitude fora da faixa UTM (-80 a 84 graus de latitude).');
  }
  const zone = forceZone || Math.min(60, Math.floor((lon + 180) / 6) + 1);
  const phi = lat * DEG;
  const dLon = (lon - centralMeridian(zone)) * DEG;

  const sin = Math.sin(phi);
  const cos = Math.cos(phi);
  const tan = Math.tan(phi);
  const N = A / Math.sqrt(1 - E2 * sin * sin);
  const T = tan * tan;
  const C = EP2 * cos * cos;
  const Aa = cos * dLon;
  const M = meridianArc(phi);

  const easting = K0 * N * (
    Aa + (1 - T + C) * Aa ** 3 / 6 +
    (5 - 18 * T + T * T + 72 * C - 58 * EP2) * Aa ** 5 / 120
  ) + 500000;

  let northing = K0 * (M + N * tan * (
    Aa * Aa / 2 + (5 - T + 9 * C + 4 * C * C) * Aa ** 4 / 24 +
    (61 - 58 * T + T * T + 600 * C - 330 * EP2) * Aa ** 6 / 720
  ));

  const hemisphere = lat < 0 ? 'S' : 'N';
  if (hemisphere === 'S') northing += 10000000;

  // EPSG SIRGAS 2000 / UTM zona xxS (31978..31985 = zonas 18S..25S), mesma regra do script Python
  const epsg = hemisphere === 'S' && zone >= 18 && zone <= 25 ? 31983 + zone - 23 : null;
  return { zone, hemisphere, easting, northing, epsg };
}

/**
 * Converte UTM para latitude/longitude (graus decimais).
 * @param {number} zone 1..60
 * @param {'N'|'S'} hemisphere
 * @param {number} easting
 * @param {number} northing
 * @returns {{lat: number, lon: number}}
 */
export function utmToLatLon(zone, hemisphere, easting, northing) {
  const z = Number(zone);
  const hemi = String(hemisphere || 'S').toUpperCase();
  if (!Number.isInteger(z) || z < 1 || z > 60) throw new Error('Zona UTM deve ser um inteiro entre 1 e 60.');
  if (hemi !== 'N' && hemi !== 'S') throw new Error('Hemisferio UTM deve ser N ou S.');
  if (!Number.isFinite(easting) || easting < 100000 || easting > 900000) throw new Error('UTM X (Este) fora da faixa 100000 a 900000.');
  if (!Number.isFinite(northing) || northing < 0 || northing > 10000000) throw new Error('UTM Y (Norte) fora da faixa 0 a 10000000.');

  const x = easting - 500000;
  const y = hemi === 'S' ? northing - 10000000 : northing;
  const M = y / K0;
  const mu = M / (A * (1 - E2 / 4 - 3 * E2 ** 2 / 64 - 5 * E2 ** 3 / 256));
  const e1 = (1 - Math.sqrt(1 - E2)) / (1 + Math.sqrt(1 - E2));

  const phi1 = mu +
    (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu) +
    (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu) +
    (151 * e1 ** 3 / 96) * Math.sin(6 * mu) +
    (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);

  const sin1 = Math.sin(phi1);
  const cos1 = Math.cos(phi1);
  const tan1 = Math.tan(phi1);
  const N1 = A / Math.sqrt(1 - E2 * sin1 * sin1);
  const R1 = A * (1 - E2) / (1 - E2 * sin1 * sin1) ** 1.5;
  const T1 = tan1 * tan1;
  const C1 = EP2 * cos1 * cos1;
  const D = x / (N1 * K0);

  const lat = phi1 - (N1 * tan1 / R1) * (
    D * D / 2 - (5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * EP2) * D ** 4 / 24 +
    (61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * EP2 - 3 * C1 * C1) * D ** 6 / 720
  );
  const lon = (
    D - (1 + 2 * T1 + C1) * D ** 3 / 6 +
    (5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * EP2 + 24 * T1 * T1) * D ** 5 / 120
  ) / cos1;

  return { lat: lat / DEG, lon: centralMeridian(z) + lon / DEG };
}

/**
 * Interpreta texto UTM no formato "24S 548123 9561234" (zona+hemisferio, Este, Norte).
 * @param {string} text
 * @returns {{lat: number, lon: number}|null} null quando o texto nao e UTM
 */
export function parseUtmText(text) {
  if (typeof text !== 'string') return null;
  const m = text.trim().match(/^(\d{1,2})\s*([NS])[\s,;]+(\d+(?:\.\d+)?)[\s,;]+(\d+(?:\.\d+)?)$/i);
  if (!m) return null;
  return utmToLatLon(Number(m[1]), m[2], Number(m[3]), Number(m[4]));
}

/**
 * Gera lista de waypoints em UTM (CSV com ponto decimal). Todos na zona do primeiro ponto.
 * Colunas: Ponto,X,Y,H_rel (altura relativa ao ponto de decolagem, a mesma gravada no WPML).
 * @param {Array<{lat: number, lon: number, executeHeightM?: number, relativeAltM?: number}>} waypoints
 * @param {number} defaultHeightM Altura usada quando o waypoint nao traz altura propria
 * @returns {string}
 */
export function buildUtmTxt(waypoints, defaultHeightM) {
  if (!Array.isArray(waypoints) || waypoints.length === 0) {
    throw new Error('Nenhum waypoint para exportar em UTM.');
  }
  const first = latLonToUtm(waypoints[0].lat, waypoints[0].lon);
  const header = [
    `# Pilot Pro - waypoints em UTM SIRGAS 2000 zona ${first.zone}${first.hemisphere}${first.epsg ? ` (EPSG:${first.epsg})` : ''}`,
    '# H_rel = altura relativa ao ponto de decolagem (m)',
    'Ponto,X,Y,H_rel'
  ];
  const rows = waypoints.map((wp, idx) => {
    const u = latLonToUtm(wp.lat, wp.lon, first.zone);
    const h = Number.isFinite(wp.executeHeightM) ? wp.executeHeightM
      : Number.isFinite(wp.relativeAltM) ? wp.relativeAltM
        : defaultHeightM;
    return `${idx + 1},${u.easting.toFixed(3)},${u.northing.toFixed(3)},${Number(h).toFixed(1)}`;
  });
  return header.concat(rows).join('\n') + '\n';
}
