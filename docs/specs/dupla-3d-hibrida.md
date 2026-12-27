# Spec - Dupla 3D Hibrida (Nadir + Obliqua)

Status: aprovada em 2026-12-02. Fonte unica de verdade para a implementacao. Em caso de duvida, siga esta spec; se ela nao cobrir, escolha a opcao mais simples coerente com ela e registre a escolha no seu relatorio final.

Leia tambem `./AGENTS.md` (stack sem build, ES modules nativos, sem novas dependencias, sem acentos em codigo/docs seguindo o estilo do repo).

---

## 1. Decisoes do produto (D1..D14)

| # | Decisao |
|---|---|
| D1 | `mission_type` continua `double_grid`. Novo campo `flight_params.doubleGridProfile`: `'hybrid'` (padrao para missoes novas), `'full_oblique'`, `'cross_nadir'`. Missao salva SEM esse campo abre como `'cross_nadir'` (comportamento antigo). |
| D2 | Perfis: Hibrido = G1 -90 + G2 obliqua; Obliquo Completo = G1 e G2 obliquas (mesmo angulo); Nadir Cruzado = G1 e G2 -90. Angulo obliquo unico `flight_params.obliquePitchDeg`, padrao -60, faixa [-75, -45]. Na Dupla 3D o slider global `gimbalPitchDeg` some (continua em Grade Simples e Corredor). |
| D3 | Azimute da camera na obliqua: Hibrido = DIAGONAL, yaw = azimute de deslocamento da linha + 45 graus em TODAS as linhas da G2 (ida olha p/ NE, volta p/ SW quando a linha vai N/S). Obliquo Completo = FRENTE (yaw = azimute de deslocamento; exporta `followWayline`). |
| D4 | Extensao de borda: `d = 0.5 * H * tan(theta)`, `theta = 90 - |pitch|` (graus fora do nadir). Checkbox `flight_params.coverOuterFacades` (padrao true); false => d = 0. Frente: d soma ao overshoot nas cabeceiras, sem margem lateral. Diagonal: margem lateral de `0.71*d` (linhas extras cobrindo o poligono expandido) E `0.71*d` somado ao overshoot. Alerta se d > 50 m. Contorno estendido desenhado pontilhado no mapa. |
| D4b | Setas de yaw: uma seta no ponto medio de cada linha das grades obliquas, apontando para onde a camera olha (headingDeg), nao para onde o drone anda. Teste automatico: heading exportado no WPML == heading usado para a seta (mesma fonte: `wp.headingDeg`). |
| D5 | Grade obliqua usa a MESMA % de sobreposicao do usuario, com geometria corrigida pela distancia inclinada: footprint (largura e altura) multiplicado por `1/cos(theta)`. => lineSpacing e photoDistance ~15% maiores a -60. Painel mostra sobreposicao efetiva. |
| D6 | Velocidade e intervalo PROPRIOS por grade (motor fotogrametrico roda por grade). Motion blur da obliqua calculado com o GSD NADIR (pior caso, borda proxima). Teto de velocidade e trava anti-blur do usuario valem para as duas grades. |
| D7 | Troca de gimbal/yaw so por valor por waypoint (interpolacao do DJI Fly na perna de transicao, onde o disparo esta desligado). **Revisto em 2026-12-27 apos voo real:** o gimbal passou a usar as acoes `gimbalRotate`/`gimbalEvenlyRotate` (ver `AGENTS.md` 5.4); o yaw segue por waypoint. Todos os waypoints de uma linha (inicio, aux, terrain_sample, fim) tem o mesmo pitch e yaw; a rotacao acontece so nas pernas entre linhas e na transicao G1->G2. |
| D7b | Missao de validacao: KMZ curto (`00-validacao.kmz`, alvo <= ~3 min) com 2 linhas da G1, a transicao e 2 linhas da G2, perto da decolagem. Opcao "Incluir missao de validacao" no modal de exportacao. |
| D7c | Selo "validado em campo" por drone, NUNCA bloqueia exportacao. Sem selo: aviso amarelo no modal. Botao "Validei em campo" (funciona no celular). Selo vale para `GIMBAL_YAW_LOGIC_VERSION` atual; se a versao subir, volta a "nao validado". Persistido em `ppr_drone_validations` (sincroniza celular <-> PC). |
| D8 | Corte de bateria respeita a fronteira G1/G2 quando isso NAO aumenta o numero de baterias; senao corte livre + aviso. Cada segmento rotulado ("Bateria 2 - Grade 2 (Obliqua)" / "Grade 1 + 2"). |
| D9 | Exportacao com dois formatos; padrao = "Missao unica + plano de retomada", alternativa = "Uma missao por bateria" (comportamento atual). Retomada SEMPRE no inicio de uma linha (o disparo so inicia no `line_start`). Numeracao exibida = numeracao do RC 2 (1-based, por arquivo KMZ). Calculadora: ultimo WP concluido -> WP de retomada, tempo restante, baterias restantes. Ficha de voo imprimivel/mobile. |
| D10 | Tamanho do dataset: campo `avg_photo_mb` por drone (padrao = megapixels * 0.5, heuristica que o app ja usa; editavel em perfis customizados). Painel "Comparar perfis" (recolhido por padrao) com Grade Simples, Hibrido, Nadir Cruzado, Obliquo Completo: fotos, dataset (MB/GB), tempo, baterias; linha clicavel troca o perfil ativo. |
| D11 | Altura na obliqua = terrain follow sob o drone (logica atual). Alerta quando o terreno no ponto de mira (centro da foto, `H*tan(theta)` a frente no yaw) difere do terreno sob o drone em mais de 15% de H. |
| D12 | Persistencia: novos parametros dentro de `flight_params` (jsonb, sem migracao); coluna `avg_photo_mb` em `ppr_drone_profiles` (`ADD COLUMN IF NOT EXISTS`); nova tabela `ppr_drone_validations`. |
| D13 | Layout aprovado (secao 4). Motion segundo as skills emilkowalski (secao 5). |
| D14 | Entrega unica, sem fases. |

Constantes calibraveis (exportadas, com comentario de calibracao): `YAW_RATE_DEG_S = 45` (giro do nariz, entra no tempo de bateria), `DJI_ACCEL_MS2 = 4.0` (ja existe), `OBLIQUE_EDGE_FACTOR = 0.5`, `RELIEF_ALERT_RATIO = 0.15`.

Limite de waypoints: `maxWaypointsPerPart` (padrao 99) continua sendo limite por ARQUIVO KMZ. No formato "Missao unica", se a rota exceder o limite, ela vira o menor numero de arquivos possivel cortando apenas pelo limite de WP (cortes preferencialmente em inicio de linha), e as trocas de bateria viram marcadores de retomada dentro dos arquivos.

---

## 2. Geometria de referencia

- `theta = 90 - |pitch|` (pitch -60 => theta 30). Pitch -90 => theta 0, fator 1, nada muda (regressao zero para Grade Simples, Corredor e Nadir Cruzado).
- Distancia inclinada ao centro: `H / cos(theta)`. Footprint corrigido: `widthM/cos(theta)`, `heightM/cos(theta)`.
- GSD reportado: `gsdCm` (nadir, usado no blur) e `gsdCenterCm = gsdCm / cos(theta)`.
- Ponto de mira (centro da foto): deslocado `H * tan(theta)` a partir do drone na direcao `headingDeg`.
- Exemplo de sanidade (Mini 4 Pro, H=80, pitch -60): extensao d = 0.5*80*tan30 = 23.1 m; mira a 46.2 m.

---

## 3. Contrato de dados (congelado - todos os agentes constroem contra isto)

### 3.1 Waypoint (campos novos; os existentes continuam)
```js
{
  ...camposAtuais,          // lat, lon, lineIndex, passIndex, role, isMappingStart/End/Segment, isAuxiliary, turnMode...
  passIndex: 1 | 2,          // ja existe; Grade Simples/Corredor = 1
  gimbalPitchDeg: number,    // NOVO: -90 nadir, ou obliquePitchDeg
  headingDeg: number | null, // NOVO: azimute da camera 0..360 (graus, norte=0, horario). null = followWayline nadir
  headingMode: 'followWayline' | 'fixedPerPoint', // NOVO: forward/nadir => followWayline; diagonal => fixedPerPoint
  speedMs: number,           // NOVO: velocidade da grade deste waypoint (exportador ja le wp.speedMs)
  intervalS: number          // NOVO: intervalo de disparo da grade deste waypoint
}
```
Regras: todo waypoint gerado por `generateDoubleGrid` traz esses campos. Nas grades obliquas `headingDeg` e SEMPRE preenchido (inclusive frente, onde = azimute de deslocamento) para alimentar as setas. `densifyWaypointsForTerrain` ja copia `...current`, entao amostras herdam pitch/heading/speed/interval da linha (manter assim). Grade Simples e Corredor: `gimbalPitchDeg` = parametro global, `headingDeg` null, `headingMode` 'followWayline'; podem omitir speedMs/intervalS (fallback para config).

### 3.2 Rota (`generateDoubleGrid` retorno)
```js
{
  waypoints, lines,          // lines[i] ganha: passIndex, headingDeg (camera), travelAzimuthDeg, midpoint {lat, lon}
  passes: [                  // NOVO
    { passIndex: 1, role: 'nadir'|'oblique', gimbalPitchDeg, cameraMode: 'nadir'|'forward'|'diagonal',
      lineAngleDeg, lineSpacingM, overshootM, extensionM, extendedAreaGeoJson /* poligono expandido ou null */ },
    { passIndex: 2, ... }
  ],
  stats: { ...atuais, profile }
}
```

### 3.3 `generateDoubleGrid(polygon, options)` - opcoes novas
```js
{
  profile: 'hybrid'|'full_oblique'|'cross_nadir',  // padrao 'cross_nadir' se ausente (compat com chamadas antigas)
  obliquePitchDeg: -60, coverOuterFacades: true, altitudeM,
  pass1: { lineSpacingM, speedMs, intervalS },     // vindos do motor fotogrametrico por grade
  pass2: { lineSpacingM, speedMs, intervalS },
  angleDeg, overshootM, reverseDirection, straightenFlightPath  // atuais
}
```
`options.lineSpacingM` antigo continua aceito como fallback para as duas grades.

### 3.4 `calculatePhotogrammetry(drone, params)` - novo param opcional `gimbalPitchDeg` (padrao -90)
Retorno ganha: `thetaDeg`, `slantFactor`, `gsdCenterCm`, mantendo `gsdCm` = nadir. `lineSpacingM`, `photoDistanceM`, velocidade, intervalo e `effectiveFrontOverlapPct` calculados com o footprint corrigido; `blurFreeSpeedMs` com o GSD nadir. Com -90 o retorno e identico ao atual (testes existentes devem passar sem alteracao).

### 3.5 Exportador / bateria
- `buildWaylinesWpml`: `gimbalPitchAngle` = `wp.gimbalPitchDeg ?? cfg.gimbalPitchDeg`. Heading: `headingMode 'fixedPerPoint'` => modo por ponto do WPML (verifique na doc oficial DJI WPML qual enum - provavelmente `smoothTransition` com `waypointHeadingAngle` em [-180,180] e `waypointHeadingPathMode followBadArc`), template com `globalWaypointHeadingParam` coerente; demais => `followWayline` como hoje. Intervalo do `startTimeIntervalShot` = `wp.intervalS ?? cfg.intervalS`.
- Exportar `GIMBAL_YAW_LOGIC_VERSION = 1` de `js/wpml-exporter.js`.
- Helper exportado `toRcNumber(fileWaypointIndex) => index + 1` usado por TODA exibicao de numero de WP.
- `splitMissionByBattery`: usa `wp.speedMs`/`wp.intervalS` quando presentes; soma tempo de giro de yaw `|delta heading| / YAW_RATE_DEG_S` entre waypoints consecutivos com heading definido; regra D8 da fronteira; cada parte ganha `passIndexes: [1]|[2]|[1,2]` e `label` conforme D8.
- Nova funcao de plano de retomada (formato missao unica): arquivos cortados so pelo limite de WP + `batteryMarks: [{ batteryIndex, fileIndex, resumeRcNumber, lineIndex, passIndex, expectedGimbalPitchDeg, estDurationS }]`, retomada sempre em `line_start`.
- `resumeFromWaypoint(plan, fileIndex, lastCompletedRcNumber)` => `{ resumeRcNumber, remainingDurationS, remainingBatteries }`. Ultimo concluido no meio da linha => inicio da mesma linha; ultimo concluido = `line_end` => inicio da proxima linha.
- `buildValidationMission(route, takeoff, drone, config)` => parte pronta para `exportSinglePartKmz`, nome `00-validacao`.

### 3.6 Persistencia
- `flight_params`: `doubleGridProfile`, `obliquePitchDeg`, `coverOuterFacades`, `exportFormat` ('single'|'per_battery'), `includeValidationMission`.
- `ppr_drone_profiles.avg_photo_mb numeric(6,2) NULL`.
- `ppr_drone_validations(id uuid pk, user_id uuid not null fk profiles on delete cascade, drone_key text not null, logic_version int not null, validated_at timestamptz default now(), note text null, unique(user_id, drone_key, logic_version))`, RLS identica as outras tabelas `ppr_` (ver `sql/001_schema_ppr.sql`), script re-executavel em `sql/002_dupla_3d_hibrida.sql` (e refletido em `sql/setup.sql` se esse for o padrao do repo).
- `js/storage.js`: `listDroneValidations(client, userId)`, `saveDroneValidation(client, userId, { drone_key, logic_version, note })`, sempre com `.eq('user_id', ...)`.
- `js/drones.js`: `avg_photo_mb` nos builtins; helper `getAvgPhotoMb(drone)` (campo ou megapixels*0.5); `validateCustomDrone` aceita o campo opcional.

---

## 4. UI (aprovada)

Painel lateral com Dupla 3D ativa:
```
[Grade] [Dupla 3D] [Corredor]
Perfil 3D: [Hibrido] [Obliquo] [Cruzado]      <- segmentado, visivel (fora do avancado)
  frase de ajuda do perfil
> Avancado
    Angulo obliquo  [-60] ----o----  (-45 a -75)   <- so perfis com obliqua
    [x] Cobrir fachadas externas da borda (+23 m)
> Comparar perfis (recolhido)
```
- Leitura fotogrametrica em duas colunas (Grade 1 / Grade 2: GSD, velocidade, intervalo, sobreposicao efetiva, fotos, MB) + total. Grade Simples/Corredor seguem com uma coluna.
- Mapa: cor = bateria (como hoje), estilo = grade (G1 continua, G2 tracejada), setas de yaw no meio de cada linha obliqua, contorno estendido pontilhado, marcadores de troca de bateria ("Bat. 2 -> WP 85"), numeros RC 2 nos inicios de linha, legenda compacta, filtro [Ambas | G1 | G2].
- Grafico de perfil: faixa da G2 sombreada; trecho com alerta de relevo marcado.
- Alertas: extensao > 50 m; relevo na direcao da camera (D11); fronteira de bateria nao respeitada (D8).
- Modal de exportacao: formato (missao unica + plano de retomada [padrao] | uma por bateria), [x] Incluir missao de validacao, aviso amarelo sem selo, botao "Ficha de voo" (imprimir/abrir no celular, com calculadora de retomada).
- Ficha do drone: selo "Validado em campo (vN)" / "Nao validado" + botao "Validei em campo" com nota opcional.
- Carregar missao antiga `double_grid` sem `doubleGridProfile` => `'cross_nadir'` (NAO herdar o padrao 'hybrid' de DEFAULT_PARAMS).

## 5. Motion e design engineering (emilkowalski/skills)
- Easing: `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)` (entrada/saida), `--ease-in-out: cubic-bezier(0.77, 0, 0.175, 1)` (movimento na tela). Nunca ease-in.
- Duracoes: segmentado 150-200 ms; colapsaveis (Avancado, Comparar) <= 250 ms; modal/ficha 200-300 ms com saida mais rapida que entrada. Stagger 30-80 ms se houver lista.
- So `transform`/`opacity` (altura so em acordeao). Nunca `transition: all`. Press: `scale(0.97)` em `:active`, 160 ms ease-out. Entrada com `scale(0.95)`+opacity 0, nunca scale(0).
- Hover so em `@media (hover: hover) and (pointer: fine)`.
- Dado nao se mexe por estilo: numeros e rota trocam sem animacao de posicao (no maximo crossfade curto). Setas aparecem ja no angulo certo (sem girar). Slider e redesenho da rota: instantaneos.
- `@media (prefers-reduced-motion: reduce)`: so fades de opacidade.
- Tokens do `./AGENTS.md` secao 4 (Energy Dark). Acessibilidade: `aria-pressed` nos segmentados, labels, foco visivel.

## 6. Propriedade de arquivos (nao edite arquivos de outro agente)

| Agente | Arquivos |
|---|---|
| foundation | `sql/*`, `js/storage.js`, `js/drones.js`, `PRD.md`, `ARCHITECTURE.md`, `tests/foundation.test.mjs` |
| engine | `js/geometry.js`, `js/photogrammetry.js`, `js/elevation.js`, `tests/engine.test.mjs` |
| export | `js/wpml-exporter.js`, `js/battery-splitter.js`, `tests/export.test.mjs` |
| ui (onda 2) | `index.html`, `styles.css`, `app.js`, `js/map-controller.js`, `js/profile-chart.js`, `docs/CHANGELOG.md`, `tests/run-tests.mjs` (so para importar/rodar os novos arquivos de teste) |
| verifier | somente leitura; reporta problemas ao coordenador |

Testes: cada agente cria seu arquivo `tests/<area>.test.mjs` autoexecutavel (`node tests/<area>.test.mjs`, mesmo mini-harness de `tests/run-tests.mjs`, exit code != 0 em falha). `node tests/run-tests.mjs` (suite existente) deve continuar passando. Nao edite `tests/run-tests.mjs` na onda 1.

Ninguem faz commit, push, nem cria branch. Trabalho direto na arvore de trabalho atual.

## 7. Criterio de pronto (coordenador)
1. Todas as suites passando, incluindo testes: heading WPML == heading da seta; numeracao RC 2; sobreposicao obliqua corrigida; extensao de borda; corte de bateria na fronteira; retomada sempre em inicio de linha; -90 identico ao comportamento anterior.
2. KMZ Hibrido inspecionado: -90 em toda G1, -60 em toda G2, yaw alternando +-45 da linha a cada linha da G2.
3. App aberto no navegador: 3 perfis desenhados; missao antiga abre como Nadir Cruzado.
4. Verifier conferiu D1..D14 um a um.
5. Sem commit/push.
