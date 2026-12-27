# Changelog - Pilot Pro

Todas as mudancas relevantes do projeto Pilot Pro sao registradas neste arquivo.

## [1.3.0] - 2026-12-27

### Corrigido
* Gimbal nao se movia em voo: o WPML usava `gimbalPitchAngle`, ignorado pelo DJI Fly. Agora usa as acoes `gimbalRotate` e `gimbalEvenlyRotate`, no formato gravado pelo proprio DJI Fly.
* Removidas as acoes `startTimeIntervalShot` / `stopTimeIntervalShot`, ignoradas pelo DJI Fly em voo.
* Freadas no meio das linhas: o drone so para nas pontas de linha; amostras de terreno sao pontos de passagem.

### Modificado
* Fotos pelo temporizador do DJI Fly: sai o seletor "Modo de Disparo" e o app indica o intervalo a configurar. Na Dupla 3D as duas grades usam o mesmo intervalo.
* KMZ mais leve: sem pontos auxiliares e so com as amostras de terreno necessarias (tolerancia de 2 m na altura).
* Tempo de voo calculado por trecho entre paradas, na velocidade gravada em cada waypoint.
* `GIMBAL_YAW_LOGIC_VERSION` = 2: o selo "Validado em campo" volta a "Nao validado" ate novo voo de validacao.

### Adicionado
* `tests/fixtures/dji-fly-native.wpml` (missao criada no DJI Fly, coordenadas trocadas) como gabarito das acoes e tags exportadas.

## [1.2.0] - 2026-12-02

### Adicionado
* Dupla 3D Hibrida (`docs/specs/dupla-3d-hibrida.md`): seletor "Perfil 3D" (Hibrido padrao, Obliquo Completo, Nadir Cruzado) com frase de ajuda; em "Avancado", angulo obliquo (-45 a -75, padrao -60) e "Cobrir fachadas externas da borda" com a extensao `+NN m`. O slider global de gimbal some na Dupla 3D.
* Motor fotogrametrico por grade: leitura em duas colunas (Grade 1 / Grade 2: gimbal, GSD nadir/centro, espacamento, velocidade, intervalo, sobreposicao efetiva, fotos, dataset) com total.
* Painel "Comparar perfis" (recolhido) com fotos, dataset, tempo e baterias de Grade Simples, Hibrido, Nadir Cruzado e Obliquo Completo; clicar numa linha troca o perfil.
* Mapa: G1 continua e G2 tracejada (cor = bateria), setas de yaw no meio de cada linha obliqua (direcao da camera, mesma fonte `wp.headingDeg` do WPML), contorno estendido traco-ponto, numeros RC 2 no inicio das linhas, marcadores "Bat. N -> WP X", legenda compacta e filtro Ambas/G1/G2.
* Grafico de perfil com a faixa da G2 sombreada e trechos com alerta de relevo marcados.
* Alertas de extensao de borda > 50 m, relevo na direcao da camera (consulta abortavel do terreno no ponto de mira) e corte de bateria fora da fronteira G1/G2.
* Modal de exportacao: formato "Missao unica + plano de retomada" (padrao) ou "Uma missao por bateria", opcao "Incluir missao de validacao" (`00-validacao.kmz`) e aviso amarelo sem selo de validacao.
* Ficha de voo imprimivel/celular (bateria, arquivo, WP inicio/fim no RC, grade, gimbal esperado, tempo) com calculadora de retomada (ultimo WP concluido -> WP de retomada, tempo e baterias restantes).
* Selo "Validado em campo (vN)" por drone com botao "Validei em campo" e nota opcional (`ppr_drone_validations`); nunca bloqueia a exportacao.
* Campo opcional "Foto media (MB)" no perfil customizado; dataset usa `getAvgPhotoMb`.
* `tests/ui.test.mjs` (setas de yaw x heading do WPML) e `tests/all.mjs` para rodar todas as suites.

### Modificado
* Missoes `double_grid` salvas sem `doubleGridProfile` abrem como Nadir Cruzado (comportamento anterior).
* Tokens de motion (`--ease-out`, `--ease-in-out`), press `scale(0.97)`, entrada de modal com `scale(0.95)` + opacidade, hover so em ponteiro fino e `prefers-reduced-motion` so com fade.

## [1.1.0] - 2026-11-29

### Adicionado
* Velocidade maxima sem motion blur (`blurFreeSpeedMs`, tolerancia 0.7 px) em `js/photogrammetry.js`, com campo de obturador `1/x` s, alerta `MOTION_BLUR` e opcao "Limitar ao Anti-Blur" que trava a velocidade nesse limite.
* Conversor Geografica <-> UTM SIRGAS 2000 em `js/utm.js` (porte do conversor Python, sem dependencias), integrado ao popover de coordenadas com campos UTM X/Y/Zona, colagem de texto `24S 569074 9561734` e botao Limpar.
* Exportacao `TXT UTM` (`Ponto,X,Y,H_rel`, zona e EPSG no cabecalho) e copia das coordenadas UTM para a area de transferencia, disponiveis no popover Coordenadas da barra superior e no modal de exportacao.
* Importacao de area em `.kmz` (le o `.kml` interno via JSZip).
* Aeronaves DJI Mini 5 Pro (12/50 MP) e Air 3S 50 MP no catalogo nativo; Mini 4 Pro segue como padrao.
* Estimativa de armazenamento das fotos no painel de fotogrametria e dica de primeiro uso para escolha da aeronave.
* Modo de teste de interface local (`dev/mock-bridge.js`), ativo apenas em `localhost`/`127.0.0.1` com `?mock-bridge` na URL; sem o parametro, o redirecionamento ao portal continua igual.

### Modificado
* Satelite Esri com zoom ate 21: tiles pedidos com `blankTile=false` e, onde a Esri nao tem o nivel (404), a camada desenha o recorte ampliado do maior zoom disponivel em vez da imagem "Map data not yet available". Demais camadas ampliam acima do zoom nativo.
* Tempo de voo por parte de bateria passa a usar perfil trapezoidal de aceleracao (`segmentTimeS`, 4 m/s^2) em todos os segmentos, incluindo transito e retorno, no lugar do tempo fixo de 2.5 s por vertice.
* Catalogo: "DJI Mini 3 / 3 Pro" passa a ser "DJI Mini 3 Pro" (mesma chave) e Air 3S identifica a variante 12 MP.

## [1.0.1] - 2026-11-22

### Adicionado
* Camada satelite hibrida Esri composta por `World_Imagery`, `World_Boundaries_and_Places` e `World_Transportation`, com controle independente para exibir ou ocultar rotulos no menu de camadas.
* Parser de coordenadas (`parseCoordinatePair` e `parseSingleCoordinate`) com suporte a colagem direta de pares decimais e GMS/DMS no popover de navegacao, coberto por teste automatizado em `tests/run-tests.mjs`.
* Aviso operacional no topo do modal Guia Rapido DJI Fly reforçando o uso do modo foto 12 MP em proporcao 4:3 antes de iniciar a missao.
* Indicador visual de status de salvamento na base da barra lateral e opcao marcada por padrao para salvar ou atualizar a missao automaticamente ao exportar o pacote `.kmz`/`.zip`.

### Modificado
* Centro inicial padrao do mapa e placeholders de coordenadas ajustados para a regiao de Aquiraz-CE (`-3.964863, -38.377869`, zoom 12).
* Camada escura migrada do Carto Dark Matter para Esri Dark Gray Canvas (`World_Dark_Gray_Base` e `World_Dark_Gray_Reference`) sem necessidade de chave de API.
* Alternancia entre poligono e corredor ou clique em limpar area agora solicita confirmacao quando ha geometria desenhada, enquanto o modo de marcacao de decolagem preserva integralmente a geometria e a rota atuais.

### Corrigido
* Corrigido overflow horizontal no popover de coordenadas em `styles.css` e garantia de rastreamento de alteracoes pendentes (`markMissionDirty`) em todos os controles de parametrizacao em `app.js`.

## [1.0.0] - 2026-11-22

### Adicionado
* Catalogo oficial de aeronaves DJI Fly e validacao de perfis customizados em `js/drones.js`.
* Motor fotogrametrico puro em `js/photogrammetry.js` com calculo de footprint, GSD, espacamento lateral, passo frontal, acoplamento automatico/manual de intervalo `{2, 3, 4, 5}` s e alerta de rolling shutter.
* Motor geometrico em `js/geometry.js` com suporte a Grade Simples, Grade Dupla (3D), Corredor Linear, otimizacao de angulo pela maior aresta, overshoot configuravel, Straighten Flight Path e importacao de arquivos `.kml` e `.geojson`.
* Servico de elevacao em `js/elevation.js` com decodificacao de tiles AWS Terrarium (SRTM 30m), adensamento de waypoints, fallback automatico para Open-Meteo Elevation API e alerta critico de folga abaixo de 20 m.
* Grafico SVG interativo de perfil altimetrico em `js/profile-chart.js` sincronizado com o mapa.
* Estimador de telemetria e divisor multi-bateria em `js/battery-splitter.js` respeitando reserva de 20% e limite de 99 waypoints por arquivo `.kmz`.
* Serializador WPML/KMZ em `js/wpml-exporter.js` gerando `wpmz/template.kml` e `wpmz/waylines.wpml` compativeis com DJI Fly, com empacotamento individual `.kmz` ou multi-parte `.zip`.
* Controlador interativo de mapa Leaflet em `js/map-controller.js` com camadas Esri World Imagery, Carto Dark Matter e OpenStreetMap, edicao de vertices, marcador de decolagem e rotas coloridas por bateria.
* Interface Energy Dark responsiva (`index.html`, `styles.css` e `app.js`) integrada ao SSO e App Bridge (`workbench-bridge.js`), com modais de Minhas Missoes, Perfil Customizado de Drone, Guia Rapido DJI Fly e Exportacao.
* Suite automatizada de testes em `tests/run-tests.mjs` cobrindo toda a logica pura do MVP.

## [0.1.0] - 2026-11-22

### Adicionado
* Configuracao base do ecossistema em `config.js` e cliente singleton autenticado em `supabase.js`.
* Workflow de deploy estatico para GitHub Pages em `.github/workflows/deploy.yml`.
* Schema SQL re-executavel das tabelas `public.ppr_missions` e `public.ppr_drone_profiles` com triggers e politicas RLS em `sql/001_schema_ppr.sql`.
* Script de onboarding do aplicativo `pilot-pro` no Registry global em `sql/setup.sql`.
* Repositorio client-side de persistencia no Supabase em `js/storage.js` com filtro explicito por `user_id`.
* Documentacao operacional inicial em `README.md` e historico em `docs/CHANGELOG.md`.
