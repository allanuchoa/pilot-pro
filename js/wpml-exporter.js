// Serializador WPML (DJI Fly) e empacotador .kmz / .zip multi-bateria.
// Gimbal e paradas seguem o arquivo gravado pelo proprio DJI Fly (tests/fixtures/dji-fly-native.wpml).
// As fotos ficam por conta do temporizador do DJI Fly: o KMZ nao comanda a camera.

import { isPassThroughWaypoint } from './geometry.js';

const WPML_NAMESPACE = 'http://www.uav.com/wpmz/1.0.2';

const VALID_FINISH_ACTIONS = new Set(['goHome', 'noAction', 'autoLand']);

/**
 * Versao da logica de gimbal/yaw por waypoint. Suba quando a serializacao de pitch/heading mudar:
 * o selo "validado em campo" (D7c) vale so para a versao atual.
 */
export const GIMBAL_YAW_LOGIC_VERSION = 2;

/** Numeracao exibida no RC 2 (1-based, por arquivo KMZ). Use em TODA exibicao de numero de WP. */
export function toRcNumber(fileWaypointIndex) {
  return Number(fileWaypointIndex) + 1;
}

function clampPitch(value) {
  return Math.max(-90, Math.min(0, Number(value)));
}

/** Azimute 0..360 (norte=0, horario) => faixa WPML [-180, 180). */
export function toWpmlHeadingAngle(headingDeg) {
  return ((((Number(headingDeg) % 360) + 540) % 360) - 180);
}

function isFixedHeading(wp) {
  return wp?.headingMode === 'fixedPerPoint' && Number.isFinite(wp.headingDeg);
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function fmtNum(value, decimals = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return Number(n.toFixed(decimals)).toString();
}

/**
 * Converte um nome de missao em slug seguro para nomes de arquivos .kmz/.zip.
 * @param {string} name
 * @returns {string}
 */
export function slugifyMissionName(name) {
  const base = String(name || 'missao-pilot-pro')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'missao-pilot-pro';
}

function normalizeConfig(config = {}) {
  const finishAction = VALID_FINISH_ACTIONS.has(config.finishAction)
    ? config.finishAction
    : 'goHome';
  const altitudeAglM = Math.max(5, Number(config.altitudeAglM ?? 100));
  const flightSpeedMs = Math.max(0.5, Number(config.flightSpeedMs ?? 8.0));
  const transitionSpeedMs = Math.max(flightSpeedMs, Number(config.transitionSpeedMs ?? Math.max(flightSpeedMs, 9.0)));
  const takeOffSecurityHeight = Math.max(
    10,
    Number(config.takeOffSecurityHeight ?? Math.min(Math.max(20, altitudeAglM * 0.5), 50))
  );
  const gimbalPitchDeg = clampPitch(config.gimbalPitchDeg ?? -90);
  const straightenFlightPath = config.straightenFlightPath !== false;
  const missionName = String(config.missionName || 'Missao Pilot Pro').trim() || 'Missao Pilot Pro';
  const timestampMs = Number.isFinite(config.timestampMs) ? Math.floor(config.timestampMs) : Date.now();

  return {
    missionName,
    finishAction,
    altitudeAglM,
    flightSpeedMs,
    transitionSpeedMs,
    takeOffSecurityHeight,
    gimbalPitchDeg,
    straightenFlightPath,
    timestampMs
  };
}

function buildMissionConfigXml(cfg) {
  return [
    '    <wpml:missionConfig>',
    '      <wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>',
    `      <wpml:finishAction>${cfg.finishAction}</wpml:finishAction>`,
    '      <wpml:exitOnRCLost>executeLostAction</wpml:exitOnRCLost>',
    '      <wpml:executeRCLostAction>goBack</wpml:executeRCLostAction>',
    `      <wpml:takeOffSecurityHeight>${fmtNum(cfg.takeOffSecurityHeight, 1)}</wpml:takeOffSecurityHeight>`,
    `      <wpml:globalTransitionalSpeed>${fmtNum(cfg.transitionSpeedMs, 2)}</wpml:globalTransitionalSpeed>`,
    '      <wpml:droneInfo>',
    '        <wpml:droneEnumValue>68</wpml:droneEnumValue>',
    '        <wpml:droneSubEnumValue>0</wpml:droneSubEnumValue>',
    '      </wpml:droneInfo>',
    '    </wpml:missionConfig>'
  ].join('\n');
}

/**
 * Gera o conteudo XML de wpmz/template.kml para uma parte de missao.
 * @param {object} part Parte da missao contendo waypoints e metricas
 * @param {object} [config={}] Configuracoes de exportacao
 * @returns {string}
 */
export function buildTemplateKml(part, config = {}) {
  if (!part || !Array.isArray(part.waypoints) || part.waypoints.length < 2) {
    throw new Error('Cada parte da missao precisa de pelo menos 2 waypoints para gerar template.kml.');
  }

  const cfg = normalizeConfig(config);
  const partSuffix = part.partIndex ? ` (Parte ${part.partIndex})` : '';
  const globalTurnMode = cfg.straightenFlightPath
    ? 'toPointAndStopWithDiscontinuityCurvature'
    : 'toPointAndPassWithContinuityCurvature';

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="${WPML_NAMESPACE}">`,
    '  <Document>',
    `    <name>${escapeXml(cfg.missionName + partSuffix)}</name>`,
    '    <wpml:author>Pilot Pro</wpml:author>',
    `    <wpml:createTime>${cfg.timestampMs}</wpml:createTime>`,
    `    <wpml:updateTime>${cfg.timestampMs}</wpml:updateTime>`,
    buildMissionConfigXml(cfg),
    '    <Folder>',
    '      <wpml:templateType>waypoint</wpml:templateType>',
    '      <wpml:templateId>0</wpml:templateId>',
    '      <wpml:waylineCoordinateSysParam>',
    '        <wpml:coordinateMode>WGS84</wpml:coordinateMode>',
    '        <wpml:heightMode>relativeToStartPoint</wpml:heightMode>',
    '      </wpml:waylineCoordinateSysParam>',
    `      <wpml:autoFlightSpeed>${fmtNum(cfg.flightSpeedMs, 2)}</wpml:autoFlightSpeed>`,
    `      <wpml:globalHeight>${fmtNum(cfg.altitudeAglM, 2)}</wpml:globalHeight>`,
    `      <wpml:globalWaypointTurnMode>${globalTurnMode}</wpml:globalWaypointTurnMode>`,
    '      <wpml:gimbalPitchMode>usePointSetting</wpml:gimbalPitchMode>',
    // Global coerente com o padrao; pontos fixedPerPoint sobrescrevem no waylines.wpml.
    // So emitido quando ha heading por ponto, para manter a saida nadir identica.
    ...(part.waypoints.some(isFixedHeading)
      ? [
          '      <wpml:globalWaypointHeadingParam>',
          '        <wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>',
          '        <wpml:waypointHeadingAngle>0</wpml:waypointHeadingAngle>',
          '        <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>',
          '      </wpml:globalWaypointHeadingParam>'
        ]
      : []),
    '    </Folder>',
    '  </Document>',
    '</kml>'
  ].join('\n');
}

function buildActionGroupXml(groupId, startIndex, endIndex, actions) {
  return [
    '        <wpml:actionGroup>',
    `          <wpml:actionGroupId>${groupId}</wpml:actionGroupId>`,
    `          <wpml:actionGroupStartIndex>${startIndex}</wpml:actionGroupStartIndex>`,
    `          <wpml:actionGroupEndIndex>${endIndex}</wpml:actionGroupEndIndex>`,
    '          <wpml:actionGroupMode>parallel</wpml:actionGroupMode>',
    '          <wpml:actionTrigger>',
    '            <wpml:actionTriggerType>reachPoint</wpml:actionTriggerType>',
    '          </wpml:actionTrigger>',
    ...actions.flatMap(({ id, func, params }) => [
      '          <wpml:action>',
      `            <wpml:actionId>${id}</wpml:actionId>`,
      `            <wpml:actionActuatorFunc>${func}</wpml:actionActuatorFunc>`,
      '            <wpml:actionActuatorFuncParam>',
      ...Object.entries(params).map(([key, value]) => `              <wpml:${key}>${value}</wpml:${key}>`),
      '            </wpml:actionActuatorFuncParam>',
      '          </wpml:action>'
    ]),
    '        </wpml:actionGroup>'
  ].join('\n');
}

const gimbalRotateParams = (pitchDeg) => ({
  gimbalHeadingYawBase: 'aircraft',
  gimbalRotateMode: 'absoluteAngle',
  gimbalPitchRotateEnable: 1,
  gimbalPitchRotateAngle: fmtNum(pitchDeg, 1),
  gimbalRollRotateEnable: 0,
  gimbalRollRotateAngle: 0,
  gimbalYawRotateEnable: 0,
  gimbalYawRotateAngle: 0,
  gimbalRotateTimeEnable: 0,
  gimbalRotateTime: 0,
  payloadPositionIndex: 0
});

const gimbalEvenlyRotateParams = (pitchDeg) => ({
  gimbalPitchRotateAngle: fmtNum(pitchDeg, 1),
  gimbalRollRotateAngle: 0,
  payloadPositionIndex: 0
});

/**
 * Gera o conteudo XML de wpmz/waylines.wpml para uma parte de missao.
 * @param {object} part Parte da missao contendo waypoints e metricas
 * @param {object} [config={}] Configuracoes de exportacao
 * @returns {string}
 */
export function buildWaylinesWpml(part, config = {}) {
  if (!part || !Array.isArray(part.waypoints) || part.waypoints.length < 2) {
    throw new Error('Cada parte da missao precisa de pelo menos 2 waypoints para gerar waylines.wpml.');
  }

  const cfg = normalizeConfig(config);
  const waypoints = part.waypoints;
  const distanceM = Number.isFinite(part.distanceM) ? part.distanceM : 0;
  const durationS = Number.isFinite(part.durationS) ? part.durationS : 0;

  const pitchOf = (wp) => (Number.isFinite(wp.gimbalPitchDeg) ? clampPitch(wp.gimbalPitchDeg) : cfg.gimbalPitchDeg);
  let nextActionId = 1;
  const action = (func, params) => {
    const entry = { id: nextActionId, func, params };
    nextActionId += 1;
    return entry;
  };

  const placemarks = waypoints.map((wp, idx) => {
    const lon = Number(wp.lon);
    const lat = Number(wp.lat);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
      throw new Error(`Coordenadas invalidas no waypoint ${idx}.`);
    }

    const executeHeight = Number.isFinite(wp.executeHeightM)
      ? wp.executeHeightM
      : Number.isFinite(wp.relativeAltM)
        ? wp.relativeAltM
        : Number.isFinite(wp.altitudeAglM)
          ? wp.altitudeAglM
          : cfg.altitudeAglM;

    const waypointSpeed = Number.isFinite(wp.speedMs) ? wp.speedMs : cfg.flightSpeedMs;
    const isEdge = idx === 0 || idx === waypoints.length - 1;
    const isStop = isEdge || (cfg.straightenFlightPath && !isPassThroughWaypoint(wp));
    const turnMode = !isStop
      ? 'toPointAndPassWithContinuityCurvature'
      : cfg.straightenFlightPath
        ? 'toPointAndStopWithDiscontinuityCurvature'
        : 'toPointAndStopWithContinuityCurvature';
    const useStraightLine = cfg.straightenFlightPath ? 1 : 0;

    const actionBlocks = [];
    // Angulo absoluto no primeiro ponto e em toda retomada possivel (inicio de linha ou de bateria).
    if (idx === 0 || wp.role === 'line_start' || wp.resumeShotStart === true) {
      actionBlocks.push(buildActionGroupXml(1, idx, idx, [action('gimbalRotate', gimbalRotateParams(pitchOf(wp)))]));
    }
    // Em cada perna o gimbal chega ao proximo ponto ja no angulo dele.
    if (idx < waypoints.length - 1) {
      actionBlocks.push(buildActionGroupXml(2, idx, idx + 1, [
        action('gimbalEvenlyRotate', gimbalEvenlyRotateParams(pitchOf(waypoints[idx + 1])))
      ]));
    }

    // fixedPerPoint => smoothTransition (doc DJI WPML common-element): yaw alvo em [-180, 180],
    // interpolado ate o yaw do proximo ponto pelo menor arco (followBadArc).
    const headingLines = isFixedHeading(wp)
      ? [
          '          <wpml:waypointHeadingMode>smoothTransition</wpml:waypointHeadingMode>',
          `          <wpml:waypointHeadingAngle>${fmtNum(toWpmlHeadingAngle(wp.headingDeg), 2)}</wpml:waypointHeadingAngle>`
        ]
      : [
          '          <wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>',
          '          <wpml:waypointHeadingAngle>0</wpml:waypointHeadingAngle>'
        ];

    const lines = [
      '      <Placemark>',
      '        <Point>',
      `          <coordinates>${fmtNum(lon, 7)},${fmtNum(lat, 7)}</coordinates>`,
      '        </Point>',
      `        <wpml:index>${idx}</wpml:index>`,
      `        <wpml:executeHeight>${fmtNum(executeHeight, 2)}</wpml:executeHeight>`,
      `        <wpml:waypointSpeed>${fmtNum(waypointSpeed, 2)}</wpml:waypointSpeed>`,
      '        <wpml:waypointHeadingParam>',
      ...headingLines,
      '          <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>',
      '        </wpml:waypointHeadingParam>',
      '        <wpml:waypointTurnParam>',
      `          <wpml:waypointTurnMode>${turnMode}</wpml:waypointTurnMode>`,
      '          <wpml:waypointTurnDampingDist>0</wpml:waypointTurnDampingDist>',
      '        </wpml:waypointTurnParam>',
      `        <wpml:useStraightLine>${useStraightLine}</wpml:useStraightLine>`,
      ...actionBlocks,
      '        <wpml:waypointGimbalHeadingParam>',
      '          <wpml:waypointGimbalPitchAngle>0</wpml:waypointGimbalPitchAngle>',
      '          <wpml:waypointGimbalYawAngle>0</wpml:waypointGimbalYawAngle>',
      '        </wpml:waypointGimbalHeadingParam>',
      '      </Placemark>'
    ];

    return lines.join('\n');
  });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="${WPML_NAMESPACE}">`,
    '  <Document>',
    buildMissionConfigXml(cfg),
    '    <Folder>',
    '      <wpml:templateId>0</wpml:templateId>',
    '      <wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>',
    '      <wpml:waylineId>0</wpml:waylineId>',
    `      <wpml:distance>${fmtNum(distanceM, 2)}</wpml:distance>`,
    `      <wpml:duration>${fmtNum(durationS, 1)}</wpml:duration>`,
    `      <wpml:autoFlightSpeed>${fmtNum(cfg.flightSpeedMs, 2)}</wpml:autoFlightSpeed>`,
    ...placemarks,
    '    </Folder>',
    '  </Document>',
    '</kml>'
  ].join('\n');
}

function toBlobIfSupported(uint8Array, mimeType) {
  if (typeof Blob !== 'undefined') {
    return new Blob([uint8Array], { type: mimeType });
  }
  return null;
}

/**
 * Gera um arquivo .kmz individual contendo wpmz/template.kml e wpmz/waylines.wpml.
 * @param {object} part Parte da missao
 * @param {object} [config={}] Configuracoes de exportacao
 * @param {Function} [JSZipImpl=globalThis.JSZip] Construtor JSZip
 * @returns {Promise<{filename: string, mimeType: string, data: Uint8Array, blob: Blob|null, templateKml: string, waylinesWpml: string}>}
 */
export async function exportSinglePartKmz(part, config = {}, JSZipImpl = globalThis.JSZip) {
  if (typeof JSZipImpl !== 'function') {
    throw new Error('JSZip nao disponivel para empacotamento .kmz.');
  }

  const cfg = normalizeConfig(config);
  const slug = slugifyMissionName(part.fileSlug || config.fileSlug || cfg.missionName);
  const isPartNumbered = !part.fileSlug && (Boolean(config.forcePartSuffix) || Number(config.totalParts ?? 1) > 1);
  const partNum = Number(part.partIndex ?? 1);
  const filename = isPartNumbered ? `${slug}_${config.partFileLabel || 'parte'}${partNum}.kmz` : `${slug}.kmz`;

  const templateKml = buildTemplateKml(part, cfg);
  const waylinesWpml = buildWaylinesWpml(part, cfg);

  const zip = new JSZipImpl();
  zip.file('wpmz/template.kml', templateKml);
  zip.file('wpmz/waylines.wpml', waylinesWpml);

  const data = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const mimeType = 'application/vnd.google-earth.kmz';

  return {
    filename,
    mimeType,
    data,
    blob: toBlobIfSupported(data, mimeType),
    templateKml,
    waylinesWpml
  };
}

/**
 * Exporta 1 parte diretamente como .kmz unico ou N partes como .zip contendo <slug>_parte1.kmz..N.
 * @param {Array<object>} parts Partes da missao (por bateria) ou `plan.files` de planSingleMission
 * @param {object} [config={}] Configuracoes de exportacao
 * @param {'per_battery'|'single'} [config.exportFormat='per_battery'] 'single' nomeia os arquivos <slug>_arquivoN.kmz
 * @param {object} [config.validationPart] Parte de buildValidationMission, incluida como 00-validacao.kmz
 * @param {Function} [JSZipImpl=globalThis.JSZip] Construtor JSZip
 * @returns {Promise<{filename: string, isMultiPart: boolean, partCount: number, mimeType: string, data: Uint8Array, blob: Blob|null, files: Array<object>}>}
 */
export async function exportMissionPackage(parts, config = {}, JSZipImpl = globalThis.JSZip) {
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new Error('Nenhuma parte de missao disponivel para exportacao.');
  }
  if (typeof JSZipImpl !== 'function') {
    throw new Error('JSZip nao disponivel para empacotamento da missao.');
  }

  const cfg = normalizeConfig(config);
  const slug = slugifyMissionName(config.fileSlug || cfg.missionName);
  const partFileLabel = config.exportFormat === 'single' ? 'arquivo' : 'parte';
  const validationPart = config.validationPart
    ? { ...config.validationPart, fileSlug: config.validationPart.fileSlug || '00-validacao' }
    : null;

  if (parts.length === 1 && !validationPart) {
    const single = await exportSinglePartKmz(
      parts[0],
      { ...cfg, fileSlug: slug, totalParts: 1, forcePartSuffix: false },
      JSZipImpl
    );

    return {
      filename: single.filename,
      isMultiPart: false,
      partCount: 1,
      mimeType: single.mimeType,
      data: single.data,
      blob: single.blob,
      files: [single]
    };
  }

  const bundleZip = new JSZipImpl();
  const files = [];

  if (validationPart) {
    const kmz = await exportSinglePartKmz(validationPart, { ...cfg, fileSlug: slug }, JSZipImpl);
    bundleZip.file(kmz.filename, kmz.data);
    files.push(kmz);
  }

  for (let i = 0; i < parts.length; i += 1) {
    const part = { ...parts[i], partIndex: parts[i].partIndex ?? (i + 1) };
    const kmz = await exportSinglePartKmz(
      part,
      {
        ...cfg,
        fileSlug: slug,
        totalParts: parts.length,
        forcePartSuffix: true,
        partFileLabel,
        // Missao unica: arquivo intermediario que termina em voo paira (noAction) ate o piloto carregar o proximo.
        ...(config.exportFormat === 'single' && i < parts.length - 1 && part.endsInFlight !== false
          ? { finishAction: 'noAction' }
          : {})
      },
      JSZipImpl
    );
    bundleZip.file(kmz.filename, kmz.data);
    files.push(kmz);
  }

  const data = await bundleZip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  const mimeType = 'application/zip';

  return {
    filename: `${slug}.zip`,
    isMultiPart: true,
    partCount: parts.length,
    mimeType,
    data,
    blob: toBlobIfSupported(data, mimeType),
    files
  };
}
