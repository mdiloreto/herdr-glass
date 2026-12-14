# Plan de tareas: Integración duradera de `terminal-browser` en Herdr 2 (`herdr-glass`)

> **Especificación de referencia:** `docs/specs/terminal-browser-herdr2-spec.md`
> **Worktree / Rama:** `/home/mateod/vscode/herdr-glass/.worktrees/terminal-browser-herdr2` (`feat/terminal-browser-herdr2`)

---

## Fase 1: Revisión de especificación y ajustes (Unit 1 — `spec-author`)

- [x] **T1.1 — Redactar especificación técnica completa**
  - **Archivo:** `docs/specs/terminal-browser-herdr2-spec.md`
  - **Criterio de aceptación:** Documento autocontenido (sin referencias efímeras a `/tmp`); separa evidencia verificada (E1–E13) vs. hipótesis (H1–H5); define alcance/no-alcance, contratos CLI (`open`, `probe-exec`, `status`, `close`, `refresh`, `socket`), protocolo `TERMINAL_BROWSER_TERMINAL_SOCKET` v1 (`["getCurrentPane", "listPanes", "split"]`), contrato real de `hc ls`/`hc get`/`hc run --outlive-parent`, cambios en `mods/web-browser/`, seguridad/ciclo de vida, pruebas y despliegue/rollback alineado con `herdr-glass-deploy`.
- [x] **T1.2 — Redactar plan de tareas ejecutable por fases**
  - **Archivo:** `docs/specs/terminal-browser-herdr2-tasks.md`
  - **Criterio de aceptación:** Fases ordenadas con archivos objetivo disjuntos entre Units 2 y 3, comandos exactos y criterios de aceptación por tarea.
- [x] **T1.3 — Incorporar hallazgos de revisión adversarial del spec (Pass 1, Pass 2 y Pass 3)**
  - **Criterio de aceptación:** Todos los puntos de las tres rondas de revisión adversarial (esquema real `hc ls --json` y exclusión de remotos `machine/t7`, omisión de `sendText`/`pasteKey`, precedencia de `params.tty` y `listPanes` con `params.tty: null`, propagación explícita de `--cwd` y `--terminal-socket` en `hc run`, eliminación total de `--no-merge` por compatibilidad con `terminal-browser v0.19.0`, borrado explícito de `TERMINAL_BROWSER_TERMINAL_SOCKET` + `TERM_PROGRAM` cuando no hay socket vivo, `socket split` con `node`/`pixel` `.../cli/dist/main.js` y `BROWSER_FLAGS` single-token `=`, `--outlive-parent`, `probe-exec` con ID incremental `4207 + attempt`, parser APC estricto, remoción de listeners de sonda y `SIGKILL` tras 3 s, `refresh` con `process.kill(-pgid, "SIGWINCH")`, `mods/web-browser` `panes()` + `Set` en memoria + `isBrowserTerminal` con `pixel` y fallback `foreground.name` solo sin `foreground.argv`, `status` solo lectura + `--cleanup` exit `2` si ajeno, limpieza completa en fallo post-spawn de `open`, validación estricta de `<terminal>` y rutas TTY, `render.transport` en `auto`, y secuencia exacta `herdr-glass-deploy` con `--check` previo, `find -L` y `herdr-app status`) reflejados consistentemente en ambos documentos.

---

## Fase 2: Unit 2 — CLI `herdr-browser` y puente `TERMINAL_BROWSER_TERMINAL_SOCKET`

**Archivos objetivo (disjuntos de Unit 3):**
- `bin/herdr-browser` (nuevo, `0755`, wrapper `#!/bin/sh` → `scripts/herdr-browser.mjs`, mismo patrón que `bin/herdr-org`)
- `scripts/herdr-browser.mjs` (nuevo, `0755`, `#!/usr/bin/env node`, solo built-ins de Node.js)
- `docs/herdr-browser.md` (nuevo, guía de uso, contratos y seguridad al estilo `docs/herdr-org.md`)
- `README.md` (agregar mención de una línea para `herdr-browser` junto a `herdr-org`)
- `tests/herdr-browser.test.cjs` (nuevo, pruebas unitarias + integración PTY real + integración socket real)

### Tareas

- [ ] **T2.1 — Crear wrapper `bin/herdr-browser` y esqueleto ejecutable `scripts/herdr-browser.mjs`**
  - **Criterio de aceptación:** `bin/herdr-browser` y `scripts/herdr-browser.mjs` con permisos `0755` (`#!/usr/bin/env node` en `.mjs`); `bin/herdr-browser --help` imprime uso de `open`, `probe-exec`, `status`, `close`, `refresh`, `socket`; usa únicamente módulos built-in de Node (`node:*`); parseo estricto de flags con códigos de salida `0`/`1`/`2`/`3`/`4`/`130`.
- [ ] **T2.2 — Implementar validadores, helpers `hc` y resolución de TTY/binarios**
  - **Criterio de aceptación:**
    - Validador `<terminal>` (solo local): `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/` (prohíbe `-` inicial y `/` de terminales remotos `machine/t7`).
    - Validador estricto de ruta TTY (`--parent-tty` y `/proc/<pid>/fd/0`): `/^\/dev\/(?:pts\/\d+|tty[A-Za-z0-9._-]+)$/` (rechaza `/dev/null` y `..`).
    - Validador URL estricta (`http://`/`https://` sin espacios ni controles) y normalizador para `socket split` (`localhost:port`/host válido → `http(s)://...`, rechazando `file://`, `javascript:`, `data:`).
    - Wrapper de `hc` que entiende el esquema real de `hc ls --json` (`{ hidden_finished, terminals: [{ address, ... }] }`), excluye direcciones remotas (`address.includes("/")`), usa `hc ls --label k=v --json` + llamadas acotadas `hc get <addr> --json` para obtener `labels`/`pid`/`foreground`/`argv`, lee `address` de `hc run --json`, y parsea `{ error: { kind } }` distinguiendo `kind === "not_found"` (`exit 1`) de `hc` inaccesible (`exit 3`).
    - Invocación de `terminal-browser ls`/`action` siempre elimina tanto `TERM_PROGRAM` como `TERMINAL_BROWSER_TERMINAL_SOCKET` del entorno hijo.
    - Resolución de TTY vía `/proc/<pid>/fd/0` validado contra la regex TTY en Linux, con fallback a `term.pid` y `ps -o tty= -p <pid>`.
- [ ] **T2.3 — Implementar `probe-exec`**
  - **Criterio de aceptación:**
    - Acepta 0 o 1 URL posicional opcional más `--terminal-socket <path>` (validado como socket existente) y flags seguros reenviados (`--split-dir=right|left|down|up`, `--parent-tty` cumpliendo `/^\/dev\/(?:pts\/\d+|tty[A-Za-z0-9._-]+)$/`, `--allow-clipboard-read`, `--transparent`) antes de `-- [url]`.
    - Registra `restoreTty()` idempotente llamado en `finally` y en handlers de `SIGINT`/`SIGTERM`/`SIGHUP`; maneja byte `0x03` en modo raw restaurando TTY y saliendo `130`.
    - Escribe `\x1b7` antes de sondear y `\x1b8\x1b[J` al fallar; mantiene buffer de sonda acotado (`16 KiB`).
    - Incrementa el ID de sonda por intento (`id = 4207 + attempt`), consumiendo secuencias DA1 emparejadas antes de reintentar y descartando respuestas APC con IDs obsoletos; parsea APC completo `\x1b_G([^\x1b]*)\x1b\\`, divide en el primer `;` en `[header, payload]`, exige `header.split(",").includes("i=" + id)` y `payload === "OK"` (drenando hasta `50 ms` un DA1 tardío); cualquier `payload !== "OK"` sobre APC completo para ese `id` falla cerrado inmediatamente (`exit 4`); timeout `--attach-wait-ms` (default `5000`) con gracia DA1 `--grace-ms` (default `400`) falla cerrado (`exit 4`).
    - Solo tras `i=${id};OK` positivo restaura TTY, **remueve los listeners de señal de la fase de sonda**, fija `PIXEL_SKIP_GRAPHICS_CHECK=1`, `TERMINAL_BROWSER_FRAMES=inline` (o `delete env.TERMINAL_BROWSER_FRAMES` en `--frames auto`), fija `TERMINAL_BROWSER_TERMINAL_SOCKET` si se pasó `--terminal-socket`, y si `--terminal-socket` fue omitido ejecuta explícitamente **`delete childEnv.TERMINAL_BROWSER_TERMINAL_SOCKET`** **y** **`delete childEnv.TERM_PROGRAM`**.
    - Emite **siempre** formato single-token `=` (`--split-dir=<dir>`, `--parent-tty=<tty>`) al invocar `terminal-browser open ...` (sin `--no-merge`, eliminado en `v0.19.0`).
    - **No** reenvía `SIGWINCH` al hijo; en fase hijo deduplica `SIGINT`/`SIGTERM`/`SIGHUP`, reenvía la señal al hijo, limpia/desreferencia el timer de `3000 ms` en salida normal y envía `SIGKILL` al hijo si expira el timer de `3000 ms`.
- [ ] **T2.4 — Implementar `open`, `status`, `close` y `refresh`**
  - **Criterio de aceptación:**
    - `open`: lee `herdr.space`/`herdr.tab` de `hc get $HC_TERMINAL_ID --json`; con `--reuse` omite reúso si faltan ambos labels, de lo contrario filtra locales (`!address.includes("/")`) con `hc ls --label ... --label tb.managed=1 --json` + `hc get` + `terminal-browser ls`/`action` (sin `TERM_PROGRAM` ni `TERMINAL_BROWSER_TERMINAL_SOCKET`); si `TERMINAL_BROWSER_TERMINAL_SOCKET` está definido en el entorno, verifica primero que el socket responde antes de pasar `--terminal-socket <path>` a `probe-exec`; lanza directo vía `hc run --json --bg --no-notify --outlive-parent --cwd <process.cwd()> --parent <caller> --name tb-<hex> --label tb.managed=1 --label tb.owner=<caller>` ejecutando `herdr-browser probe-exec` (con `systemd-run --user --scope --slice=<slice> --` opcional, sin `zsh` ni `hc send`); ante fallo post-spawn habiendo creado terminal, ejecuta la secuencia completa `hc keep --off` → `hc kill` → wait → `hc rm`; devuelve `{ terminal: <address>, status: "starting" }`.
    - `status`: **solo lectura por defecto** (sin `--cleanup` no elimina terminales finalizados ni borra `hc read`); pasar `--cleanup` sobre un terminal no administrado o no propio (incluso con `--any`) rechaza mutación y sale **`2`**; verifica ownership salvo `--any`; en `live` resuelve TTY validado y empareja de forma única en `terminal-browser ls --all --json` (`"starting"` vs `"ready"` con `browser` y `tabs`).
    - `close`: rechaza siempre terminales sin `tb.managed=1` incluso con `--force` (`exit 2`), y ajenos sin `--force` (`exit 2`); maneja tanto terminales `live` (`hc keep --off` solo si live/tolerando carrera no-live → `hc kill` → wait → `hc rm`) como `finished` (`hc rm`); jamás llama `terminal-browser shutdown`.
    - `refresh`: valida formato local y ownership (`exit 2`), toma `pgid = term.foreground?.pid ?? term.pid`, verifica UID en `/proc/<pgid>`, y envía **`process.kill(-pgid, "SIGWINCH")`** al grupo de procesos en primer plano.
- [ ] **T2.5 — Implementar servidor `socket` (`TERMINAL_BROWSER_TERMINAL_SOCKET` v1)**
  - **Criterio de aceptación:**
    - Crea y verifica directorio padre `0700` (real, no symlink, UID propio) **antes** de `server.listen(sockPath)`; antes de desvincular un socket obsoleto en `ECONNREFUSED`, comprueba `lstatSync(sockPath).isSocket()`; aplica `chmodSync(sockPath, 0o600)`.
    - `hello` valida `protocol === 1` y anuncia únicamente `["getCurrentPane", "listPanes", "split"]`; cualquier método no anunciado o desconocido (`sendText`, `pasteKey`, `neighbor`, `focusPane`, etc.) responde con error JSON-RPC limpio `{ id, error: { message } }`.
    - `getCurrentPane` prioriza siempre `params.tty` cuando es no vacío (usando `hc ls --json` filtrando locales `!address.includes("/")` + `hc get` acotado) y solo cae a `/proc/<caller.pid>/environ` (verificando UID de `/proc/<pid>`) cuando `params.tty` es `null`/vacío.
    - `listPanes`: si `params.tty` es no vacío y resuelve `herdr.space`, usa `hc ls --label herdr.space=<S> --json`; si `params.tty` es `null`/vacío, escanea todos los terminales **locales** (`!address.includes("/")`) `live` sin usar el `caller.pid` obsoleto, devolviendo `{ id: term.address, tab: labels["herdr.tab"] ?? labels["herdr.space"] ?? term.address, tty, command }` dentro del presupuesto de `8000 ms`.
    - `split` acepta `terminal-browser open` y `[node|pixel, ".../cli/dist/main.js", "open", ...]`, 0 o 1 target normalizado, y `BROWSER_FLAGS` vigentes en lista blanca (`--split-dir=right|left|down|up`, `--parent-tty=<tty>` validado contra la regex TTY, `--allow-clipboard-read`, `--transparent`), rechazando `--ssh=`, `--no-merge` y flags desconocidos; pasa `--cwd <caller.cwd || fromTerm.foreground?.cwd || fromTerm.cwd>` a `hc run --bg --no-notify --outlive-parent ...` y `--terminal-socket <sockPath>` a `probe-exec`, devolviendo `{}` inmediatamente.
- [ ] **T2.6 — Documentar `docs/herdr-browser.md`, enlazar en `README.md` y crear `tests/herdr-browser.test.cjs`**
  - **Comandos de verificación:**
    ```bash
    node --test tests/herdr-browser.test.cjs
    ```
  - **Criterio de aceptación:** 100% de tests unitarios e integración (PTY real: DA1-antes-de-OK, OK-antes-de-DA1 con drenaje, negativo ST, timeout, `0x03`, `SIGTERM` ≤3 s, `termios`; Unix socket real: `0700`/`0600`, `isSocket()`, roundtrip completo y errores en `sendText`/`pasteKey`) en verde; `docs/herdr-browser.md` completo y enlazado desde `README.md`.

---

## Fase 3: Unit 3 — Integración en `mods/web-browser`

**Archivos objetivo (disjuntos de Unit 2):**
- `mods/web-browser/open.js`
- `mods/web-browser/main.js`
- `tests/web-browser.test.cjs`

### Tareas

- [ ] **T3.1 — Actualizar `mods/web-browser/open.js`**
  - **Cambios:**
    - Extraer y exportar `isBrowserTerminal(term)` reconociendo únicamente: `labels["tb.managed"] === "1"`, `argv`/`foreground.argv` desenvueltos (`systemd-run ... --`, `env [-u VAR | KEY=VAL]...`, `node` o `pixel`) que invoquen específicamente `terminal-browser open` (o `node|pixel .../cli/dist/main.js open`) o `herdr-browser probe-exec` (o `node .../herdr-browser.mjs probe-exec`), o `foreground.name` `/^terminal-browse(?:r)?$/` **solo cuando `!(foreground?.argv?.length > 0)`**. Excluir explícitamente otros subcomandos (`herdr-browser socket`, `herdr-browser status`, `terminal-browser ls`, incluso con `foreground.name: "terminal-browse"` si `foreground.argv` está presente).
    - Usar `isBrowserTerminal(term)` en `browserPids(term)` para que `reuse()` reutilice panes lanzados por agentes.
    - En `reuse()`, pasar `-u TERM_PROGRAM -u TERMINAL_BROWSER_TERMINAL_SOCKET` a `env` al llamar `terminal-browser ls` y `terminal-browser action`.
    - En `openUrl()` → `run("pane.split", ...)`: incluir `"-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET"` (local y remoto), omitir `--no-merge` (eliminado en `v0.19.0`), preservar `PIXEL_SKIP_GRAPHICS_CHECK=1` y `argv.at(-1) === target`, y agregar `"TERMINAL_BROWSER_FRAMES=inline"` cuando `machine !== null`.
  - **Criterio de aceptación:** Splits remotos llevan `TERMINAL_BROWSER_FRAMES=inline`; splits locales no fuerzan `inline`; ambos limpian `TERM_PROGRAM` y `TERMINAL_BROWSER_TERMINAL_SOCKET`, no pasan `--no-merge` y mantienen la URL en `argv.at(-1)`; `reuse()` desactiva ambas env vars y reutiliza panes de agentes sin falsos positivos.
- [ ] **T3.2 — Actualizar `mods/web-browser/main.js` (daemon `terminal.right_click`)**
  - **Cambios:**
    - Importar `run`, `terminals` desde `"herdr"` e `isBrowserTerminal` desde `"./open.js"`.
    - En el modo daemon (`this.isDaemon && !checking()`), mantener `this.rightClickApplied = new Set()` en memoria del daemon (no en `shared()`).
    - En `render(cx)`, requerir `panes().some((p) => p.terminal === t.address)` **y** `t.state !== "finished"` **y** `isBrowserTerminal(t)`, ejecutar `run("terminal.right_click", { to: "program", terminal: t.address })`, y agregar `t.address` al `Set` **solo después de que `run()` tenga éxito**; olvidar direcciones que desaparecen de `terminals()`.
  - **Criterio de aceptación:** Activa `terminal.right_click` una sola vez por pane montado (Web-panel y `tb.managed=1`); reintenta si `run()` falló antes de marcar; no toca `setSharedCalls`; no sobrescribe toggle manual a `"menu"`; olvida al cerrar el terminal; no hace nada en `checking()`.
- [ ] **T3.3 — Actualizar y ampliar `tests/web-browser.test.cjs` y validar gates del pack**
  - **Comandos de verificación:**
    ```bash
    node --test tests/web-browser.test.cjs
    node --test tests/requirements.test.cjs
    node --test tests/install.test.cjs
    herdr-app check mods/web-browser
    ```
  - **Criterio de aceptación:** Todos los tests existentes actualizados y nuevos tests (frames remotos vs locales, sin `--no-merge`, `-u TERMINAL_BROWSER_TERMINAL_SOCKET` en `pane.split` y `reuse()`, `argv.at(-1) === url`, casos positivos incluyendo `pixel .../cli/dist/main.js open` y **negativos** de `isBrowserTerminal` como `herdr-browser socket`/`status` y `terminal-browser ls` con `foreground.name: "terminal-browse"` + `foreground.argv`, `terminal.right_click` exigiendo pane montado en `panes()`, `Set` en memoria sin `setSharedCalls`, reintento tras error, olvido al cerrar, y `checking()` silencioso) pasan; `tests/requirements.test.cjs`, `tests/install.test.cjs` y `herdr-app check mods/web-browser` salen `0`.

---

## Fase 4: Verificación independiente (writer ≠ verifier)

- [ ] **T4.1 — Ejecutar verificación completa en subagente verificador limpio**
  - **Aislamiento obligatorio (si corre pruebas pesadas en Arch Linux):** `systemd-run --user --scope --slice=agent-verification.slice` / `heavy.sh`, `HC_SESSION`, `XDG_STATE_HOME` y `TERMINAL_BROWSER_APPDATA` temporales.
  - **Comandos de verificación:**
    ```bash
    node --test tests/herdr-browser.test.cjs
    node --test tests/web-browser.test.cjs
    node --test tests/requirements.test.cjs
    node --test tests/install.test.cjs
    herdr-app check mods/web-browser
    ```
  - **Criterio de aceptación:** Subagente verificador independiente confirma todos los criterios de aceptación de `docs/specs/terminal-browser-herdr2-spec.md`, cero regresiones, cero archivos fuera de alcance, `probe-exec` fail-closed verificado en PTY real y permisos `0700`/`0600` + `isSocket()` verificados.

---

## Fase 5: PR, Merge, Release y Despliegue (`herdr-glass-deploy`)

- [ ] **T5.1 — Abrir PR y validar CI en `mdiloreto/herdr-glass`**
  - **Comandos:** Confirmar rama y destino (`mdiloreto/herdr-glass` base `main`), crear PR con título Conventional Commit (`feat: durable terminal-browser integration for Herdr 2`), revisar comentarios y checks automatizados.
  - **Criterio de aceptación:** Checks de CI en verde y revisión aprobada.
- [ ] **T5.2 — Aprobación del usuario, Merge y Release Tag**
  - **Compuerta obligatoria:** Obtener confirmación explícita del usuario antes de crear el release tag (`gh release create`) y antes de desplegar en cada máquina.
  - **Comandos:**
    ```bash
    gh pr merge <pr-number> --squash
    gh release create vX.Y.Z --title "vX.Y.Z" --notes "..."
    ```
  - **Criterio de aceptación:** Tag de release publicado en `mdiloreto/herdr-glass`.
- [ ] **T5.3 — Desplegar siguiendo `herdr-glass-deploy` en macOS y Arch Linux**
  - **Secuencia estricta (en checkout gestionado de `herdr-glass`):**
    1. **(a)** Confirmar `HERDR_LAYOUT_ROOT` y `HERDR_APP_HOME` sin definir (`unset`) y `git status --short` limpio.
    2. **(b)** `git fetch origin --tags`
    3. **(c)** Confirmar que `git rev-parse vX.Y.Z` coincide con `git ls-remote origin refs/tags/vX.Y.Z`.
    4. **(d)** `git -c advice.detachedHead=false checkout vX.Y.Z`
    5. **(e)** Ejecutar primero `scripts/install.sh --check --link --no-keys` e inspeccionar la salida.
    6. **(f)** Ejecutar `scripts/install.sh --apply --link --no-keys` **solo si** el paso (e) listó líneas `install` o `update`.
    7. **(g)** Re-ejecutar `scripts/install.sh --check --link --no-keys` y confirmar por su salida que no lista nada por instalar/actualizar y cero `failed`.
    8. **(h)** Verificación explícita del mod, symlinks y app:
       ```bash
       herdr-app check ~/.config/herdr-app/mods/web-browser
       find -L ~/.config/herdr-app/mods -maxdepth 1 -type l
       ```
       *(Cuando haya una ventana de Herdr App corriendo, ej. macOS, ejecutar también `herdr-app status` y remontar el layout: `herdr-app do layout.switch --name main` → `herdr-app do layout.switch --name glass-insights`.)*
  - **En Arch Linux adicionalmente:** Enlazar `~/.local/bin/herdr-browser -> <checkout>/bin/herdr-browser` (y levantar `herdr-browser socket` + exportar `TERMINAL_BROWSER_TERMINAL_SOCKET` si se usa el puente nativo).
  - **Criterio de aceptación:** Salida de `install.sh --check --link --no-keys` sin `install`/`update`/`failed`; `herdr-app check ~/.config/herdr-app/mods/web-browser` sale `0`; `find -L ~/.config/herdr-app/mods -maxdepth 1 -type l` imprime vacío; `herdr-app status` sano y layout remontado donde corre Herdr App; `which herdr-browser` resuelve en Arch Linux.
- [ ] **T5.4 — Retirar prototipos temporales en `/tmp/opencode`**
  - **Archivos a retirar (solo tras confirmar despliegue y smoke test):** `/tmp/opencode/tb_launcher.py`, `/tmp/opencode/tb_graphics_probe.py` y pruebas temporales asociadas.
  - **Criterio de aceptación:** Cero dependencias restantes en `/tmp/opencode/tb_*`.

---

## Fase 6: Validación en vivo (Arch Linux + macOS)

- [ ] **T6.1 — Prerrequisitos operativos en Arch Linux (Fase 0, si siguen pendientes)**
  - **Acciones:** Ventana controlada para `hc server restart` (`herdr-core` `0.1.20` → `0.1.23`, verificando `hc server status --json`), `terminal-browser upgrade` (`v0.16.4` → `v0.19.0`), mantener `render.transport` global en **`auto`** (para que `TERMINAL_BROWSER_FRAMES=inline` por sesión y `--frames auto` funcionen sin ser sobrescritos por `settings.json`), configurar `terminal-browser config set render.fps 20` y `render.imageRate 6`, y aplicar `chmod 700 ~/.config/terminal-browser* ~/.local/state/terminal-browser* ~/.local/state/pixel`.
  - **Criterio de aceptación:** `hc server status --json` reporta `>= 0.1.23`, `render.transport` permanece en `auto`, y nuevos terminales tienen `TERM_PROGRAM_VERSION` poblado (base para **H1** y `Presenter::Patched`).
- [ ] **T6.2 — Smoke test agente → macOS con `herdr-browser`**
  - **Comandos en Arch Linux (dentro de un pane de Herdr 2 visto desde macOS):**
    ```bash
    herdr-browser open https://example.com --slice terminal-browser.slice
    herdr-browser status <terminal>
    herdr-browser refresh <terminal>
    herdr-browser close <terminal>
    ```
  - **Criterio de aceptación:** Pane adoptado en macOS renderiza `example.com` sin basura APC; `status` es solo lectura y transiciona `"starting"` → `"ready"`; el panel Web en macOS reconoce y reutiliza el pane (`reuse()`); `close` remueve el pane sin resucitar shell vacía ni afectar otros tabs.
- [ ] **T6.3 — Validación de `TERMINAL_BROWSER_TERMINAL_SOCKET` en vivo**
  - **Comandos en Arch Linux con `herdr-browser socket` activo y `TERMINAL_BROWSER_TERMINAL_SOCKET` exportado:**
    ```bash
    terminal-browser open https://example.com --split right
    terminal-browser ls --json
    terminal-browser action -- snapshot
    ```
  - **Nota de comportamiento real:** Al ejecutar `terminal-browser open <url> --split right` desde un **TTY interactivo**, `terminal-browser` corre `probeGraphics` en el pane invocador **antes** de llamar a `socket.split`, por lo que en TTY interactivo requiere haber completado T6.1 (`herdr-core >= 0.1.23` con RTT < `HC_IMAGE_ANSWER_MS`). Cuando se invoca desde un contexto **no-TTY** (como una invocación de herramienta de agente), salta el probe del invocador y llama directo a `socket.split` (donde `probe-exec` realiza el preflight en el pane nuevo).
  - **Criterio de aceptación:** `ls --json` reporta `inCurrentTab: true`; `action -- snapshot` funciona sin `--browser <key>` manual.
- [ ] **T6.4 — Validación interactiva humana en macOS (H2, H3, H4, H5)**
  - **Checklist humano:**
    - [ ] Render HiDPI nítido en Retina, sin artefactos ni texto base64 filtrado.
    - [ ] Click derecho abre menú contextual de la página automáticamente tras adopción (sin `herdr-app do` manual); Shift+click derecho abre menú Herdr; cambiar manualmente a `"menu"` se mantiene mientras viva el pane (**H2**).
    - [ ] Mouse (click, drag, scroll), teclado (acentos/IME, `Ctrl+L`/`Ctrl+T`/`Ctrl+W`) y copy/paste Mac ↔ Arch funcionan correctamente (**H2**).
    - [ ] Login interactivo manual en un sitio real funciona y persiste en el perfil de Arch; cero secretos en logs o `hc read` (**H3**).
    - [ ] Reconexión SSH / `herdr-browser refresh` recupera la imagen (**H5**) y sesión de 15–30 min mantiene memoria GPU/RAM acotada sin caída por `MAX_PENDING` (**H4**).
