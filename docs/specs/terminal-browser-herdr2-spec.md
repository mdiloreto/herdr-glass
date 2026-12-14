# Especificación: Integración duradera de `terminal-browser` en Herdr 2 (`herdr-glass`)

> **Estado:** Especificación técnica para implementación en `mdiloreto/herdr-glass`
> **Fecha:** 2026-12-13
> **Rama base:** `feat/terminal-browser-herdr2`

---

## 1. Contexto y problema

El objetivo es ejecutar `terminal-browser` en **Arch Linux** (donde corren los agentes y servicios locales) y visualizarlo/controlarlo de forma confiable desde **Herdr App** en **macOS** (así como en sesiones locales), eliminando prototipos ad-hoc en `/tmp`, inyecciones frágiles con `/usr/bin/zsh` + `hc send` y bypasses de verificación gráfica en contextos no confiables.

### 1.1 Evidencia verificada (entorno local y código fuente oficial)

| ID | Hecho verificado | Fuente / Evidencia |
|---|---|---|
| **E1** | El fallo original se capturó en Arch Linux con `terminal-browser v0.16.4`, `hc 0.1.23` y `herdr-app 0.1.18` (sin ventana local de Herdr App: `herdr-app status` reporta `herdr-app.sock: No such file or directory`). Arch Linux fue actualizado posteriormente a **`terminal-browser v0.19.0`** (que además **eliminó el flag `--no-merge`** de `BROWSER_FLAGS`, por lo que pasarlo hace fallar a `rejectUnknownFlags` con `unknown option --no-merge`). | Salida local de `--version`, `herdr-app status` y `cli/dist/main.js` (`v0.19.0`). |
| **E2** | El fallo original ocurrió mientras el daemon `herdr-core` en ejecución en Arch (`pid 9931`, uptime ~11,6 días) era **`v0.1.20`** sobre un binario eliminado (`/home/mateod/.local/bin/herdr-core (deleted)`), mientras `0.1.23` ya estaba en disco. Arch Linux ya fue actualizado a **`herdr-core 0.1.23`** en ejecución; sin embargo, los problemas estructurales **E5–E12** persisten incluso en `herdr-core 0.1.23` + `terminal-browser v0.19.0`. | `hc server status --json` y `/proc/9931/exe`. |
| **E3** | En `herdrdev/herdr-core` **`v0.1.20`**, `crates/herdr-core/src/relay.rs` **no retiene** la respuesta DA1 (`\x1b[?62;22c`) del `libghostty-vt` local detrás de consultas Kitty (`\x1b_Gi=...,a=q...`). La retención de DA1 se incorporó en `v0.1.21`, la deduplicación de respuestas Kitty y `TERM_PROGRAM_VERSION` en `v0.1.23`, y la retención de DSR `0n` en `master` post-`0.1.23` (`0c5908c1`). | `herdrdev/herdr-core` (`relay.rs`, `relay/graphics.rs`, `api/run.rs`). |
| **E4** | En medición cruda sobre Herdr 2 remoto (Arch Linux → macOS `herdr-app`), DA1 llegó a los **0,46 ms** desde `herdr-core`, mientras `Gi=4207;OK` del viewer en macOS llegó a los **48,884 ms**. | Captura de diagnóstico de sonda Kitty en PTY remoto. |
| **E5** | Incluso en `herdr-core >= 0.1.23` / `master`, `relay.rs` fija `HC_IMAGE_ANSWER_MS=100` (default de 100 ms) y **solo retiene DA1 si `answering(viewers_here) == true`** (al menos un viewer interactivo adjunto). Al lanzar un pane antes de que Herdr App lo adopte y haga `terminal.attach`, o con RTT > 100 ms, DA1 sigue llegando antes que `Gi=4207;OK`. | `herdrdev/herdr-core` `relay.rs:17-20,69-109` y `viewers.rs:217-227`. |
| **E6** | Tanto en `terminal-browser v0.16.4` como en `v0.19.0` (`main`), `pixel/packages/pixel/src/terminal/graphics.ts` **falla inmediatamente como `"unsupported"`** en cuanto recibe DA1 si `Gi=4207;OK` todavía no llegó. | `zenbu-labs/terminal-browser` `graphics.ts:74-78`. |
| **E7** | El adaptador `terminals/herdr.ts` en `terminal-browser` solo soporta **Herdr 1** (`HERDR_PANE_ID`, CLI `herdr`). En Herdr 2 (`HC_TERMINAL_ID`, `TERM_PROGRAM=ghostty`), `terminal-browser` cae en el adaptador `ghostty` (que en Linux falla en `--split` y deja `inCurrentTab: false`). | `cli/dist/main.js:652-663,947-1095`. |
| **E8** | `terminal-browser` **ya implementa** un protocolo genérico de terminal sobre Unix socket: `TERMINAL_BROWSER_TERMINAL_SOCKET` v1 (`shared/src/terminal-socket.ts`), líneas JSON con `hello`, `getCurrentPane`, `listPanes`, `split`, `neighbor`, `sendText`, `pasteKey` y `focusPane`, con timeout RPC `REQUEST_TIMEOUT_MS = 8000` ms y polling posterior de registro de 20 s en `launchInSplit`. Además, `browser/dist/main.js` no espera `prepare()` antes de invocar métodos del socket, por lo que el servidor debe devolver errores JSON-RPC limpios ante cualquier método no anunciado. | `cli/dist/main.js:22894-23004,25738-25765` y `browser/dist/main.js:127026`. |
| **E9** | `pixel-kitty` prueba transporte `Shared` (`t=s`) y `File` (`t=f`) antes de caer a `Inline` (`t=d`, RGBA + zlib `o=z`). Su heurística `over_ssh()` solo inspecciona `SSH_CONNECTION`/`SSH_TTY`/`SSH_CLIENT` (ausentes en terminales iniciados por `herdr-core` local en Arch). Acepta override vía `TERMINAL_BROWSER_FRAMES=inline`, pero **la clave global `render.transport` en `settings.json` tiene precedencia sobre `TERMINAL_BROWSER_FRAMES`** en `browser/dist/main.js`, por lo que `render.transport` global debe permanecer en `auto` para permitir control por sesión (`--frames inline|auto`). | `pixel-kitty/src/lib.rs:270-380`, `browser/dist/main.js:116622-116629`. |
| **E10** | `herdr-core` usa `WINDOW = 256 KiB` y `MAX_PENDING = 4 MiB` (`wire.rs`). Al superar 4 MiB o reconectar, repinta vía `first_paint`, que reconstruye solo texto (sin almacenamiento de imágenes Kitty). | `herdr-core` `wire.rs:28-32,276-291`, `relay.rs:202-220`. |
| **E11** | En `herdr-app`, `right_click_to_program` es `false` por defecto (`terminal.right_click --to program`, Shift+click derecho siempre abre el menú de Herdr); el almacenamiento Kitty es de `128 MiB` por pane; OSC 52 read está deshabilitado por diseño; y `adopt_layout` adopta terminales con labels `herdr.space`/`herdr.tab` haciendo split `Axis::Row` y **activando `terminal.keep = true`**. | `herdrdev/herdr-app` `src/vt.rs:766-773`, `src/terminal.rs:219,3410-3420`, `src/window.rs:2723-2776`, y `herdr-app commands`. |
| **E12** | Todas las sesiones de `terminal-browser` comparten un único daemon Electron (`IDLE_EXIT_MS = 15s`, perfil en `~/.config/terminal-browser*`, CDP sin auth en `127.0.0.1:<puerto>`). `terminal-browser shutdown` cierra todas las sesiones activas de todos los tabs. | `browser/dist/main.js:128466-128724`. |
| **E13** | En `hc 0.1.23`, `hc ls --json` devuelve `{ hidden_finished, terminals: [{ address, agent, cwd, state, turn, where, name?, parent?, status? }] }` y **no incluye** `labels`, `pid`, `foreground` ni `argv` (esos campos solo vienen en `hc get <addr> --json`). Además, `hc get` devuelve exit code `3` con payload JSON `{ error: { kind: "not_found", ... } }` cuando el terminal no existe, y `hc send` añade Enter y espera hasta 60 s (`draft_wait`). | Salida real de `hc ls --json`, `hc get --json` y `hc send --help`. |

### 1.2 Hipótesis pendientes de validación (aún no demostradas)

| ID | Hipótesis | Pendiente de comprobar |
|---|---|---|
| **H1** | Tras reiniciar `herdr-core` a `>= 0.1.23` con viewer adjunto, el probe nativo sin wrapper funciona si el RTT Mac ↔ Arch < `HC_IMAGE_ANSWER_MS`. | Reinicio del daemon `pid 9931` y medición p95/p99 de RTT real. |
| **H2** | La interacción humana en macOS `herdr-app` (clicks HiDPI, drag, scroll, click derecho con `to: "program"`, teclado IME/acentos, atajos `Cmd`/`Ctrl`) ofrece precisión y latencia usables. | Prueba interactiva humana en macOS. |
| **H3** | Flujos de autenticación complejos (OAuth, 2FA, formularios interactivos) funcionan sin bloqueos dentro de Electron offscreen en Arch renderizado hacia macOS (asumiendo sin passkeys/Touch ID del Mac). | Prueba humana real en macOS. |
| **H4** | Con `TERMINAL_BROWSER_FRAMES=inline`, `Presenter::Patched` (`TERM_PROGRAM_VERSION` poblado en `0.1.23`) y FPS acotados, el tráfico SSH se mantiene bajo `MAX_PENDING = 4 MiB` y la memoria GPU en Mac permanece estable en sesiones largas. | Soak test real Arch ↔ macOS (15–30 min). |
| **H5** | Enviar `SIGWINCH` (`herdr-browser refresh`) tras reconexión SSH o recuperación de `MAX_PENDING` provoca un redibujo completo usable en `pixel-kitty`. | Verificación visual en macOS tras reconexión real. |

---

## 2. Objetivos y No-Objetivos (Scope / Non-Goals)

### 2.1 En alcance (`mdiloreto/herdr-glass`)

#### A. Mejoras en `mods/web-browser/` (`mods/web-browser/open.js` y `mods/web-browser/main.js`)

1. **Transporte remoto seguro (`TERMINAL_BROWSER_FRAMES=inline`):** Al lanzar `terminal-browser` desde el panel Web o `handleLink` en una máquina remota (`machine !== null`), inyectar `TERMINAL_BROWSER_FRAMES=inline` en `argv` de `env`, evitando que `pixel-kitty` negocie `t=s`/`t=f` de Linux contra un viewer remoto en macOS.
2. **Limpieza de entorno y política explícita de `PIXEL_SKIP_GRAPHICS_CHECK=1`:** Mantener la URL como el último elemento de `argv` (`argv.at(-1)`) en `terminal-browser open` (sin `--no-merge`, flag eliminado en `terminal-browser v0.19.0`) y desactivar **ambas** variables `TERM_PROGRAM` y `TERMINAL_BROWSER_TERMINAL_SOCKET` (`-u TERM_PROGRAM -u TERMINAL_BROWSER_TERMINAL_SOCKET`) al lanzar `pane.split` para evitar fallos si existe un socket muerto en el entorno. `mods/web-browser/open.js` **mantiene** `PIXEL_SKIP_GRAPHICS_CHECK=1` en `pane.split` porque el mod corre dentro del propio `herdr-app` (donde el soporte Kitty del cliente está garantizado por diseño, según lo establecido en el PR #64). En contraste, `herdr-browser probe-exec` (que corre en Arch sin garantía de qué viewer está adjunto) **nunca** activa `PIXEL_SKIP_GRAPHICS_CHECK=1` sin antes verificar positivamente `Gi=4207;OK`.
3. **Activación automática y no intrusiva de click derecho (`terminal.right_click`):** En el daemon de `web-browser` (`mods/web-browser/main.js`, `props().daemon === true`), detectar panes de `terminal-browser` que ya estén montados en `panes()` (tanto lanzados desde el panel Web como lanzados por agentes con `tb.managed=1` o `herdr-browser probe-exec`) y ejecutar `run("terminal.right_click", { to: "program", terminal: term.address })` **una sola vez por dirección de terminal** (registrándola en un `Set` en memoria del daemon **solo después** de que `run()` tenga éxito). Cuando un terminal desaparezca de `terminals()`, olvidar su dirección sin sobrescribir nunca un cambio manual del usuario a `"menu"` mientras el terminal siga vivo.
4. **Reconocimiento preciso y reúso de browsers lanzados por agentes:** Unificar la detección en `mods/web-browser/open.js` (`isBrowserTerminal(term)` + `browserPids(term)`) para reconocer únicamente panes reales de navegador (`tb.managed === "1"`, `terminal-browser open`, `herdr-browser probe-exec`, o `foreground.name` `terminal-browse(r)`), excluyendo subcomandos administrativos (`herdr-browser socket`, `herdr-browser status`, `terminal-browser ls`, etc.). En `reuse()`, desactivar tanto `TERM_PROGRAM` como `TERMINAL_BROWSER_TERMINAL_SOCKET` al invocar `terminal-browser ls`/`action` para inmunizarlo ante sockets obsoletos.

#### B. Nueva herramienta CLI `herdr-browser` (`bin/herdr-browser`, `scripts/herdr-browser.mjs`, `docs/herdr-browser.md`, mención en `README.md`)

Implementada **exclusivamente con módulos built-in de Node.js** (`node:child_process`, `node:crypto`, `node:fs`, `node:net`, `node:os`, `node:path`, `node:url`), siguiendo la convención de `bin/herdr-org` + `scripts/herdr-org.mjs` (`0755`, `#!/usr/bin/env node`) + `docs/herdr-org.md`, reemplazando por completo los prototipos temporales:

1. `open <url> [--slice <name>] [--frames inline|auto] [--attach-wait-ms <ms>] [--grace-ms <ms>] [--reuse]`
2. `probe-exec [--attach-wait-ms <ms>] [--grace-ms <ms>] [--frames inline|auto] [--terminal-socket <path>] [--split-dir <dir>] [--parent-tty <tty>] [--allow-clipboard-read] [--transparent] [-- <url>]`
3. `status <terminal> [--any] [--cleanup]`
4. `close <terminal> [--force]`
5. `refresh <terminal>`
6. `socket [--path <sock>] [--slice <name>] [--frames inline|auto] [--attach-wait-ms <ms>] [--grace-ms <ms>]`

### 2.2 Fuera de alcance (No-Objetivos y seguimiento upstream)

- **No modificar repositorios upstream de terceros** en este cambio (`herdrdev/herdr-core`, `herdrdev/herdr-app`, `zenbu-labs/terminal-browser`). Sus mejoras definitivas (tolerancia a DA1 temprano en `graphics.ts`, adaptador nativo `herdr-core.ts`, `image_answer_wait_ms` en `herdr-core`, `tty`/`viewers` en `terminal.get`, labels de adopción en `herdr-app`, `chmod 0700` por defecto en `terminal-browser`) quedan documentadas como **Fase 2 (upstream follow-ups)** sujetas a confirmación explícita antes de abrir PRs externos.
- **No compartir cookies, contraseñas ni perfiles** entre los navegadores de macOS y el perfil de `terminal-browser` en Arch Linux.
- **No automatizar credenciales, logins, 2FA, CAPTCHAs ni WebAuthn/passkeys**.
- **No ejecutar el reinicio operativo de `herdr-core` ni `terminal-browser upgrade`** como parte del código del pack; se documentan como prerrequisitos operativos (Fase 0) y pasos de validación en vivo.

---

## 3. Contratos de interfaz

### 3.1 Contrato de labels y flags de `herdr-core`

Todo terminal de navegador gestionado por `herdr-browser` (tanto por `open` como por `socket` `split`) se lanza con `hc run --json --bg --no-notify --outlive-parent --cwd <dir> --parent <caller> --name tb-<hex>` y los siguientes labels:

| Label | Valor | Propósito |
|---|---|---|
| `herdr.space` | Heredado del terminal invocador (`hc get <caller> --json`) si existe | Permite que `herdr-app` adopte el pane en el mismo space. |
| `herdr.tab` | Heredado del terminal invocador (`hc get <caller> --json`) si existe | Permite que `herdr-app` adopte el pane en el mismo tab y que `getCurrentPane()` / `listPanes()` asocien `inCurrentTab: true`. |
| `tb.managed` | `"1"` | Marca inequívoca de pane gestionado para ownership, `close`, `status`, `refresh` y `mods/web-browser` (reúso + `terminal.right_click`). |
| `tb.owner` | `<caller-terminal-id>` (ej. `t1kn`) | Identifica al terminal creador/propietario (complementa `--parent <caller>`). |

- **`--outlive-parent` y `--cwd` obligatorios:** `--outlive-parent` garantiza que un pane de navegador abierto para el usuario sobreviva aunque el subagente o shell invocador termine (manteniendo `--parent <caller>`, `tb.managed=1` y `tb.owner=<caller>` para ownership). Como `hc run` no tiene flag `--env` y hereda el entorno de arranque de `herdr-core` (no el del invocador), se pasa siempre `--cwd <dir>` explícitamente y la propagación de `TERMINAL_BROWSER_TERMINAL_SOCKET` se realiza mediante el flag `--terminal-socket <path>` de `probe-exec`.
- **Nombre único:** `--name tb-<hex>` con 8 caracteres hexadecimales aleatorios de `randomBytes(4)`.
- **Identificador de salida de `hc run --json`:** `hc run --json` devuelve el campo `address` (ej. `"t9f"`), que `herdr-browser open` expone como `"terminal": "t9f"`.
- **Lectura del esquema real de `hc ls --json`, exclusión de remotos y errores de `hc`:**
  - `hc ls --json` devuelve `{ hidden_finished, terminals: [{ address, agent, cwd, state, turn, where, name?, parent?, status? }] }` y **no incluye** `labels`, `pid`, `foreground` ni `argv`, además de incluir terminales de máquinas remotas conectadas con direcciones `machine/t7` (cuyos `pid` pertenecen al host remoto).
  - Todo escaneo local de `hc ls --json` (`open --reuse`, `socket getCurrentPane`, `socket listPanes`) **debe filtrar y excluir** cualquier entrada con `address.includes("/")`.
  - Para filtrar por labels sin escanear todo el servidor, `herdr-browser` usa filtrado en servidor (`hc ls --label herdr.tab=<T> --json` o `hc ls --label herdr.space=<S> --json`) seguido de llamadas acotadas `hc get <address> --json` (en paralelo con concurrencia acotada y timeout corto) para obtener `labels`, `pid`, `foreground` y `argv`, manteniéndose muy por debajo del límite `REQUEST_TIMEOUT_MS = 8000` ms en `socket`.
  - Cuando un comando `hc` falla con salida no cero, `herdr-browser` intenta parsear stdout/stderr como JSON `{ error: { kind, message } }`: si `error.kind === "not_found"`, se trata como terminal inexistente (**exit `1`** en CLI, nunca confundido con `hc` inaccesible); si `hc` no existe (`ENOENT`), hace timeout o falla la conexión al daemon, se reporta transporte inaccesible (**exit `3`**).

### 3.2 CLI `herdr-browser`

- `bin/herdr-browser`: wrapper POSIX `0755` (`#!/bin/sh`, `exec node "$(dirname "$(readlink -f "$0")")/../scripts/herdr-browser.mjs" "$@"`).
- `scripts/herdr-browser.mjs`: `0755` con shebang `#!/usr/bin/env node` (mismo patrón que `scripts/herdr-org.mjs`), exportando funciones puras/inyectables para pruebas unitarias y ejecutando `main()` solo cuando es entrypoint directo.

#### Validación común de argumentos

- **`<terminal>` (solo direcciones locales):** Todo argumento de identificador/dirección de terminal (`status`, `close`, `refresh`, y `from.id` en `socket split`) debe cumplir `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/` (prohíbe `-` inicial para impedir inyección de opciones en `hc` y prohíbe `/` para impedir operar sobre terminales remotos `machine/t7`).
- **Rutas TTY (`--parent-tty` y `/proc/<pid>/fd/0`):** Toda ruta de dispositivo TTY debe cumplir estrictamente `/^\/dev\/(?:pts\/\d+|tty[A-Za-z0-9._-]+)$/` (rechaza `/dev/null`, pipes/sockets y path traversal). Al resolver el TTY de un terminal vivo en Linux vía `fs.readlinkSync(\`/proc/${pid}/fd/0\`)`, si el destino no cumple esta expresión regular se descarta y se hace fallback a `term.pid` y luego a `ps -o tty= -p <pid>`.
- **URL estricta (CLI `open` y `probe-exec`):** URL absoluta con esquema estrictamente `http:` o `https:`, sin espacios ni caracteres de control (`[\u0000-\u001f\u007f]`), y con `hostname` no vacío (`new URL(raw)`).
- **Target normalizable (solo `socket split`):** Acepta 0 targets (página inicial) o 1 target que sea URL `http(s)://...`, `localhost[:port]...` / `127.x.x.x[:port]...` / `[::1][:port]...` (normalizado a `http://...`), o host válido `example.com[:port]...` (normalizado a `https://...`), rechazando estrictamente `file://`, `javascript:`, `data:`, espacios y caracteres de control.
- **Invocación de `terminal-browser ls`/`action`:** Siempre que `herdr-browser` (`open --reuse`, `status`) ejecuta `terminal-browser ls --all --json` o `terminal-browser action --browser <key> ...`, elimina **ambas** variables `TERM_PROGRAM` y `TERMINAL_BROWSER_TERMINAL_SOCKET` del entorno hijo para que un socket caído/obsoleto no rompa la consulta directa por TTY/key.

#### Códigos de salida (deterministas)

| Código | Significado |
|---|---|
| `0` | Éxito (`open`, `status` live, `close`, `refresh`, `socket` cerrado limpiamente por señal, `probe-exec` propagando salida `0` de `terminal-browser`). |
| `1` | Error de uso, validación (URL/terminal/flag inválidos, falta `HC_TERMINAL_ID`), terminal `not_found`, o `status` sobre terminal no vivo (`exited`). |
| `2` | Violación de ownership o política de seguridad (p.ej. `close`/`status`/`refresh` sobre un terminal no administrado o ajeno sin permiso). |
| `3` | Dependencia o transporte inaccesible (`hc` ausente/no responde/timeout, `terminal-browser` no encontrado). |
| `4` | Fallo cerrado del preflight gráfico Kitty (`probe-exec`: respuesta negativa explícita completada con ST `\x1b\\` o expiración de `--attach-wait-ms` sin `Gi=4207;OK`). |
| `130` | Interrupción por `Ctrl+C` (`0x03` en modo raw o `SIGINT`) durante `probe-exec`. |

> Nota: Una vez que `probe-exec` supera el preflight y lanza `terminal-browser`, propaga el código de salida real del proceso hijo (o `128 + señal` si terminó por señal).

#### Subcomando `open`

```text
herdr-browser open <url> [--slice <name>] [--frames inline|auto] [--attach-wait-ms <ms>] [--grace-ms <ms>] [--reuse]
```

- **Validación:**
  - `<url>`: URL HTTP/HTTPS absoluta obligatoria.
  - `--frames`: `"inline"` (default) o `"auto"`.
  - `--attach-wait-ms`: entero positivo en ms, default `5000` (rango `100..60000`).
  - `--grace-ms`: entero positivo en ms, default `400` (rango `50..10000`).
  - `--slice`: nombre válido `/^[A-Za-z0-9._:-]+\.slice$/`; opcional.
  - Requiere `HC_TERMINAL_ID` presente y válido; consulta `hc get <HC_TERMINAL_ID> --json` para leer `labels["herdr.space"]` y `labels["herdr.tab"]`.
- **Comportamiento `--reuse`:**
  - Si el invocador **no** tiene ni `herdr.tab` ni `herdr.space`, **omite el reúso** inmediatamente y crea un pane nuevo (evita colisionar con browsers de otros espacios/tabs).
  - Si tiene `herdr.tab` (preferido) o `herdr.space`, lista candidatos locales (`!address.includes("/")`) con `hc ls --label herdr.tab=<T> --label tb.managed=1 --json` (o `herdr.space=<S>` si falta `herdr.tab`), consulta `hc get <addr> --json` en los candidatos `live`, resuelve su TTY (validando `/proc/<pid>/fd/0` contra la regex TTY, con fallback a `term.pid` y `ps -o tty=`) y busca coincidencia única en `terminal-browser ls --all --json` (con `TERM_PROGRAM` y `TERMINAL_BROWSER_TERMINAL_SOCKET` eliminados).
  - Si hay coincidencia única, ejecuta `terminal-browser action --browser <key> -- tab new <url>` (sin `TERM_PROGRAM` ni `TERMINAL_BROWSER_TERMINAL_SOCKET`) y emite:
    ```json
    { "terminal": "t42", "browser": "b1", "status": "reused" }
    ```
  - Si no hay coincidencia o falla `tab new`, continúa con la creación normal.
- **Lanzamiento directo (sin `/usr/bin/zsh` ni `hc send`):**
  - Si `process.env.TERMINAL_BROWSER_TERMINAL_SOCKET` está definido, verifica primero con un chequeo rápido de conexión (`net.connect` acotado, ej. 200 ms) que el socket esté **vivo**; **solo** si responde como listener activo añade `["--terminal-socket", sockPath]` al argv de `probe-exec` (porque `terminal-browser open` espera `terminal.prepare()` y crashea si recibe un socket muerto).
  - Construye argv hacia `herdr-browser`:
    `[<herdr-browser-bin>, "probe-exec", "--attach-wait-ms", "<ms>", "--grace-ms", "<ms>", "--frames", "<frames>", ...(liveSock ? ["--terminal-socket", liveSock] : []), "--", "<url>"]`
  - Si se especificó `--slice <name>`, antepone `["systemd-run", "--user", "--scope", "--slice=<name>", "--", ...]`.
  - Ejecuta `hc run --json --bg --no-notify --outlive-parent --cwd <process.cwd()> --parent <caller> --name tb-<hex> [--label herdr.space=<S>] [--label herdr.tab=<T>] --label tb.managed=1 --label tb.owner=<caller> -- <argv...>`.
  - Lee `address` de la respuesta JSON de `hc run`. Si ocurre un fallo posterior al spawn habiendo creado ya una dirección `addr`, ejecuta la **secuencia completa de cierre** (`hc keep <addr> --off` → `hc kill <addr>` → espera acotada hasta `state !== "live"` → `hc rm <addr>`), ya que `hc rm` falla con `kind: "live"` sobre terminales vivos.
  - En éxito, imprime JSON y sale `0`:
    ```json
    { "terminal": "t9f", "status": "starting" }
    ```

#### Subcomando `probe-exec`

```text
herdr-browser probe-exec [--attach-wait-ms <ms>] [--grace-ms <ms>] [--frames inline|auto] [--terminal-socket <path>] [--split-dir <dir>] [--parent-tty <tty>] [--allow-clipboard-read] [--transparent] [-- <url>]
```

Ejecutado directamente dentro del PTY del terminal recién creado (por `open` o `socket split`):

1. **Validación:** Valida 0 o 1 `<url>` (HTTP/HTTPS absoluta si está presente), flags de preflight, `--terminal-socket <path>` (si se especifica: ruta no vacía a un Unix socket existente validado con `lstatSync(path).isSocket()`), y flags seguros reenviados (`--split-dir=right|left|down|up`, `--parent-tty` cumpliendo `/^\/dev\/(?:pts\/\d+|tty[A-Za-z0-9._-]+)$/`, `--allow-clipboard-read`, `--transparent`). Exige `process.stdin.isTTY && process.stdout.isTTY`, fallando cerrado (`exit 4`) si no lo son.
2. **Restauración idempotente de TTY y protección de pantalla:**
   - Define `restoreTty()` idempotente que restaura `process.stdin.setRawMode(false)`, remueve listeners de sonda y pausa stdin.
   - Registra `restoreTty()` tanto en `finally` como en handlers explícitos de `SIGINT`, `SIGTERM` y `SIGHUP` durante la fase de sonda (antes de salir).
   - Escribe `\x1b7` (DECSC: guardar posición del cursor) antes de enviar la primera sonda; si la sonda falla por negativo explícito o timeout, escribe `\x1b8\x1b[J` (DECRC + borrar hasta fin de pantalla) antes de escribir el diagnóstico en stderr, limpiando cualquier eco residual de APC en terminales sin soporte Kitty.
3. **Preflight Kitty fail-closed (con ID incremental por intento):**
   - Activa `process.stdin.setRawMode(true)` y mantiene un buffer de lectura acotado (máximo **`16 KiB`**, descartando bytes más antiguos que no formen secuencia activa si se excede).
   - En bucle acotado por `--attach-wait-ms` (default `5000` ms), con contador `attempt = 0, 1, 2, ...` e ID de consulta **`id = 4207 + attempt`**:
     - Antes de reintentar, consume del buffer cualquier secuencia DA1 ya emparejada e ignora/drena respuestas APC con IDs obsoletos (`< id`) para que un DA1 o un `OK` tardío del intento anterior nunca corrompa el intento actual.
     - Envía por stdout: `\x1b_Gi=${id},a=q,t=d,f=24,s=1,v=1;AAAA\x1b\\\x1b[c`
     - Procesa bytes entrantes (soportando fragmentación byte-a-byte):
       - **Byte `0x03` (`Ctrl+C`) en modo raw:** llama `restoreTty()`, limpia con `\x1b8\x1b[J` y sale inmediatamente con código **`130`**.
       - **Parser estricto de APC Kitty:** Busca secuencias completas `\x1b_G([^\x1b]*)\x1b\\`. Divide el contenido en el **primer** `;` en `[header, payload]` y exige coincidencia de token exacto `header.split(",").includes(\`i=${id}\`)`:
         - **Éxito positivo estricto (`payload === "OK"`):** Si aún no se recibió DA1 (`\x1b[?...c`) para este intento, drena stdin brevemente (hasta **`50 ms`**) aún en modo raw para consumir el DA1 tardío y evitar que contamine el arranque de `terminal-browser`; luego marca **aprobado** y sale del bucle.
         - **Negativo explícito (`payload !== "OK"` sobre APC completo terminado en ST para `id`):** Restaura cursor/pantalla (`\x1b8\x1b[J`), llama `restoreTty()` y **falla cerrado de inmediato (`exit 4`)** sin reintentar.
         - APC con otro `i=` (obsoleto) se consume y descarta del buffer sin aprobar ni fallar.
       - **DA1 recibido antes de `OK` (`\x1b[?...c`):** Se consume del buffer y se considera **inconcluso** (típico cuando `herdr-app` aún no hizo `terminal.attach` o RTT > `HC_IMAGE_ANSWER_MS`). Espera durante `--grace-ms` (default `400` ms); si llega `i=${id};OK` en esa ventana → **aprobado**; si expira y resta presupuesto dentro de `--attach-wait-ms`, incrementa `attempt` y reintenta la sonda con `id + 1`.
     - Si vence `--attach-wait-ms` sin respuesta positiva → limpia pantalla (`\x1b8\x1b[J`), llama `restoreTty()`, imprime diagnóstico breve en stderr y **falla cerrado (`exit 4`)**, sin ejecutar jamás `terminal-browser`.
4. **Lanzamiento post-aprobación (único punto donde `herdr-browser` fija `PIXEL_SKIP_GRAPHICS_CHECK=1`):**
   - Llama `restoreTty()` y **remueve los listeners de `SIGINT`/`SIGTERM`/`SIGHUP` de la fase de sonda** antes de crear el proceso hijo.
   - Resuelve el binario `terminal-browser` (`PATH` o `$HOME/.local/bin/terminal-browser`).
   - Construye entorno del hijo:
     - `PIXEL_SKIP_GRAPHICS_CHECK=1` (habilitado **exclusivamente** tras verificar `i=${id};OK` en este PTY).
     - Si `--frames inline`: fija `TERMINAL_BROWSER_FRAMES=inline`. Si `--frames auto`: ejecuta `delete childEnv.TERMINAL_BROWSER_FRAMES` (para que `pixel-kitty` use su autodetección, asumiendo `render.transport` global en `auto`).
     - Si `--terminal-socket <path>` fue pasado: fija `childEnv.TERMINAL_BROWSER_TERMINAL_SOCKET = path`.
     - Si `--terminal-socket` fue omitido: ejecuta explícitamente **`delete childEnv.TERMINAL_BROWSER_TERMINAL_SOCKET`** **y** **`delete childEnv.TERM_PROGRAM`** (porque `terminal-browser open` espera `terminal.prepare()` y falla sobre un socket muerto antes incluso de revisar `PIXEL_SKIP_GRAPHICS_CHECK`).
   - Construye argv emitiendo **siempre formato single-token `=`** para los flags con valor (requisito estricto de `BROWSER_FLAGS` / `rejectUnknownFlags()` en `terminal-browser`, sin `--no-merge` ya que fue eliminado en `v0.19.0`):
     `["open", ...(splitDir ? [\`--split-dir=${splitDir}\`] : []), ...(parentTty ? [\`--parent-tty=${parentTty}\`] : []), ...(allowClipboardRead ? ["--allow-clipboard-read"] : []), ...(transparent ? ["--transparent"] : []), ...(url ? [url] : [])]` (manteniendo la URL al final si existe).
   - Lanza `child_process.spawn(browserBin, argv, { stdio: "inherit", env: childEnv })`.
   - **Manejo correcto de señales en Node.js (fase hijo):**
     - **NO reenviar `SIGWINCH`** desde `probe-exec` al hijo `stdio: "inherit"`: un redimensionamiento real del PTY (o `process.kill(-pgid, "SIGWINCH")` desde `refresh`) ya entrega `SIGWINCH` directamente al proceso `terminal-browser` en el grupo de procesos en primer plano; reenviarlo duplicaría cada evento de resize.
     - Ante `SIGINT`, `SIGTERM` o `SIGHUP`, deduplica el reenvío de señal al hijo (un único cierre en curso), reenvía la señal (`child.kill(sig)`) y programa un temporizador de seguridad de **`3000 ms` (`3 s`)**: si el hijo sale antes, cancela (`clearTimeout`) el temporizador y propaga su código/señal; si expira el temporizador de 3 s sin que el hijo haya salido, envía **`SIGKILL` al hijo** (`child.kill("SIGKILL")`) antes de salir con `128 + signo`. Al salir normalmente el hijo, limpia/desreferencia cualquier timer pendiente y propaga su `code` (o `128 + signal`).

#### Subcomando `status`

```text
herdr-browser status <terminal> [--any] [--cleanup]
```

- **Solo lectura por defecto:** Sin `--cleanup`, `status` **nunca** modifica ni elimina el terminal, preservando el terminal finalizado y su salida diagnóstica en `hc read <terminal>`.
- **Validación:** Valida formato local de `<terminal>`. Obtiene `hc get <terminal> --json` (distinguiendo `error.kind === "not_found"` → `exit 1` de transporte caído → `exit 3`). Sin `--any`, exige `HC_TERMINAL_ID` presente, `term.labels?.["tb.managed"] === "1"` y `(term.parent === caller || term.labels?.["tb.owner"] === caller)`; de lo contrario sale **`2`**. Si se pasa **`--cleanup`** sobre un terminal no administrado o no propio (incluso combinado con `--any`), rechaza toda mutación y sale **`2`**.
- **Si `term.state !== "live"`:**
  - Si `--cleanup` fue solicitado explícitamente (y el terminal ya pasó la verificación estricta de `tb.managed === "1"` y ownership), ejecuta `hc rm <terminal>` (sin requerir `hc keep --off` porque ya no está `live`, o tolerando error de `keep --off`) y reporta `"cleaned": true`.
  - Si no se pasó `--cleanup`, reporta `"cleaned": false` y deja el terminal intacto.
  - Emite JSON en stdout y sale **`1`**:
    ```json
    { "terminal": "t9f", "status": "exited", "state": "finished", "exitCode": 4, "cleaned": false, "reason": "process exited" }
    ```
- **Si `term.state === "live"`:**
  - Resuelve el TTY exacto del proceso en el PTY: en Linux lee `fs.readlinkSync(\`/proc/${pid}/fd/0\`)` (probando `term.foreground?.pid` y `term.pid`) y **valida** que el destino cumpla `/^\/dev\/(?:pts\/\d+|tty[A-Za-z0-9._-]+)$/` antes de aceptarlo; si falla o no coincide, hace fallback a `term.pid` y luego a `ps -o tty= -p <pid>` normalizado a `/dev/<tty>`.
  - Ejecuta `terminal-browser ls --all --json` con **`TERM_PROGRAM` y `TERMINAL_BROWSER_TERMINAL_SOCKET` eliminados** del entorno hijo.
  - Empareja de forma única por `b.tty === ttyPath`:
    - 0 coincidencias → `exit 0` con `{ "terminal": "t9f", "tty": "/dev/pts/12", "status": "starting" }`.
    - 1 coincidencia → `exit 0` con `{ "terminal": "t9f", "tty": "/dev/pts/12", "status": "ready", "browser": "b1", "tabs": [...] }`.
    - >1 coincidencias ambiguas → error en stderr y `exit 1`.

#### Subcomando `close`

```text
herdr-browser close <terminal> [--force]
```

- **Guardas de ownership:**
  - Valida formato de `<terminal>`. Obtiene `hc get <terminal> --json` (`not_found` → `exit 1`, `hc` caído → `exit 3`).
  - **Invariante estricta:** Si `term.labels?.["tb.managed"] !== "1"`, **siempre rechaza** (incluso con `--force`) y sale **`2`**, protegiendo terminales normales del usuario.
  - Sin `--force`, exige además que `HC_TERMINAL_ID` coincida con `term.parent` o `term.labels?.["tb.owner"]` (si no, `exit 2`). Con `--force`, permite cerrar cualquier terminal con `tb.managed === "1"`.
- **Secuencia obligatoria de cierre (cubre terminales `live` y `finished`):**
  1. Si `term.state === "live"`:
     - Ejecuta `hc keep <terminal> --off` **primero** (tolerando un error no-live si el proceso acababa de morir en carrera).
     - Ejecuta `hc kill <terminal>` (envía señal al cliente `terminal-browser`, que manda `{"cmd":"close"}` al daemon Electron para cerrar **solo esa sesión**).
     - Espera acotada (hasta 5 s, polling cada 100 ms) hasta que `hc get <terminal> --json` reporte `state !== "live"` o `error.kind === "not_found"`.
  2. Si el terminal sigue existiendo (tanto si ya estaba `finished` como tras `hc kill`), ejecuta `hc rm <terminal>`.
  3. **PROHIBIDO:** `close` **nunca** invoca `terminal-browser shutdown`.
- **Salida JSON (`exit 0`):** `{ "terminal": "t9f", "status": "closed" }`.

#### Subcomando `refresh`

```text
herdr-browser refresh <terminal>
```

- Valida formato local de `<terminal>` y ownership igual que `status` sin `--any` (`tb.managed === "1"` y `parent === caller || labels["tb.owner"] === caller`; sale **`2`** si falla).
- Exige `term.state === "live"` (si no, `exit 1`).
- **Entrega de `SIGWINCH` al grupo de procesos (`-pgid`) sin duplicación:** Como `hc run` lanza `probe-exec` como líder de sesión/PGID y `probe-exec` lanza `terminal-browser` en el mismo grupo de procesos en primer plano (`stdio: "inherit"`) ignorando `SIGWINCH` para evitar dobles resizes, `term.foreground.pid` corresponde a `probe-exec`. Por tanto, `refresh` toma `pgid = term.foreground?.pid ?? term.pid` (entero positivo), verifica que pertenezca al mismo UID (`lstatSync(\`/proc/${pgid}\`).uid === process.getuid()` en Linux), y envía **`process.kill(-pgid, "SIGWINCH")`** al grupo de procesos en primer plano (así `terminal-browser` recibe `SIGWINCH` exactamente una vez y `probe-exec` lo ignora).
- Emite JSON y sale `0`: `{ "terminal": "t9f", "pgid": 4242, "signal": "SIGWINCH", "status": "refreshed" }`.

#### Subcomando `socket`

```text
herdr-browser socket [--path <sock>] [--slice <name>] [--frames inline|auto] [--attach-wait-ms <ms>] [--grace-ms <ms>]
```

Implementa el servidor del protocolo **`TERMINAL_BROWSER_TERMINAL_SOCKET` v1** (`shared/src/terminal-socket.ts` de `terminal-browser`), respaldado por `hc`:

- **Ruta del socket:** `--path`, si no `$TERMINAL_BROWSER_TERMINAL_SOCKET`, si no `$XDG_RUNTIME_DIR/herdr-browser.sock`, si no `path.join(os.tmpdir(), \`herdr-browser-${process.getuid()}\`, "herdr-browser.sock")`.
- **Creación segura y limpieza de socket obsoleto:**
  1. Antes de `server.listen(sockPath)`: crea el directorio padre con `0700` y verifica mediante `lstatSync(parentDir)` que es un directorio real (no symlink), pertenece a `process.getuid()` y tiene `(mode & 0o077) === 0`.
  2. Si `sockPath` ya existe: inspecciona `lstatSync(sockPath)`. Si **no** es un Unix socket (`!st.isSocket()`), falla inmediatamente con error de seguridad (`exit 1`, **nunca** borra archivos regulares, directorios ni symlinks). Si es socket, intenta conectarse brevemente: si responde, falla con `"socket already in use"` (`exit 1`); solo si falla con `ECONNREFUSED` (confirmado `isSocket()`), ejecuta `unlinkSync(sockPath)`.
  3. Llama `server.listen(sockPath)` y en el callback de `listening` aplica `chmodSync(sockPath, 0o600)`.
  4. Al recibir `SIGINT`/`SIGTERM`, cierra el servidor y elimina `sockPath` (solo si sigue siendo el socket creado).
- **Formato del cable (JSON-lines sobre Unix domain socket):**
  - Una petición JSON terminada en `\n` por conexión (límite máximo de línea `64 KiB`):
    `{ "id": "<uuid>", "method": "...", "params": {}, "caller": { "pid": 12345, "cwd": "/path" } }\n`
  - Una respuesta JSON terminada en `\n`:
    - Éxito: `{ "id": "<uuid>", "result": { ... } }\n`
    - Error: `{ "id": "<uuid>", "error": { "message": "..." } }\n`
- **Métodos anunciados en `hello` (exactamente 3):** `["getCurrentPane", "listPanes", "split"]`.
  - **Omisión deliberada de `sendText` y `pasteKey`:** `hc send` añade Enter y puede bloquearse hasta 60 s (`draft_wait`), rompiendo tanto la semántica de borrador de `sendText` como el timeout de 8 s de `terminal-socket.ts`; omitir `pasteKey` hace que `terminal-browser` use su fallback limpio por rutas de archivo.
  - **Errores JSON-RPC para métodos no anunciados/desconocidos:** Cualquier invocación a `sendText`, `pasteKey`, `neighbor`, `focusPane` o un método desconocido devuelve inmediatamente `{ id, error: { message: "method not supported: <method>" } }` (crítico porque `browser/dist/main.js` no espera `prepare()` antes de llamar al socket).

| Método | `params` recibidos | `result` devuelto | Reglas y respaldo en `hc` |
|---|---|---|---|
| `hello` | `{ protocol: number }` | `{ name: "herdr-core", methods: ["getCurrentPane", "listPanes", "split"] }` | Rechaza con error JSON-RPC si `params.protocol !== 1`. |
| `getCurrentPane` | `{ tty: string \| null, cwd: string }` | `{ pane: { id: string, tab: string } \| null }` | **Precedencia estricta de `params.tty`:** Si `params.tty` es un string no vacío, busca primero entre terminales **locales** (`!address.includes("/")`) `live` aquel cuyo PTY coincide con `params.tty` (usando `hc ls --json` + `hc get <addr> --json` acotado), porque cuando la llamada viene del daemon Electron compartido, `caller.pid` es el PID de Electron y su `/proc/<pid>/environ` contiene el `HC_TERMINAL_ID` obsoleto del primer terminal que arrancó el daemon. **Solo si `params.tty` es `null`/vacío**, cae al fallback de leer `HC_TERMINAL_ID` desde `/proc/<caller.pid>/environ` (verificando previamente `lstatSync(\`/proc/${caller.pid}\`).uid === process.getuid()`). Con el terminal resuelto vía `hc get <id> --json`, devuelve `{ id: term.address, tab: labels["herdr.tab"] ?? labels["herdr.space"] ?? term.address }`. |
| `listPanes` | `{ tty: string \| null }` | `{ panes: Array<{ id, tab, tty, command }> }` | Si `params.tty` es no vacío, resuelve el pane actual por `params.tty` y, si tiene `herdr.space`, filtra con `hc ls --label herdr.space=<S> --json`. **Si `params.tty` es `null`/vacío** (p.ej. `AgentPaneFinder` llamado desde el daemon Electron compartido), **no** intenta inferir scope desde el `HC_TERMINAL_ID` obsoleto de `caller.pid`, sino que escanea todos los terminales **locales** (`!address.includes("/")`) `live` vía `hc ls --json` + llamadas `hc get <addr> --json` en paralelo acotado (muy por debajo de 8 s). Cada entrada devuelta tiene exactamente: `id: term.address`, `tab: labels["herdr.tab"] ?? labels["herdr.space"] ?? term.address`, `tty` (validado contra regex TTY o `null`) y `command` (`foreground.name ?? basename(argv[0]) ?? null`). |
| `split` | `{ from: { id, tab }, direction, command: string[], size: number \| null, tty?: string \| null }` | `{}` | Valida `from.id` (formato local sin `/` + `hc get <from.id> --json`), valida `direction` en `["right","left","down","up"]`, valida `params.command` como array que invoca **o bien** `[<...terminal-browser>, "open", ...]` **o bien** `[<runner>, ".../cli/dist/main.js", "open", ...]` donde `basename(runner)` es `"node"` o `"pixel"` (en Linux, `terminal-browser` ejecuta `.../electron/pixel .../cli/dist/main.js open ...` con `ELECTRON_RUN_AS_NODE=1`). Acepta 0 o 1 target posicional (normalizando `localhost:port` / bare host a `http(s)://...` y rechazando `file://`, `javascript:`, `data:`, espacios y caracteres de control) y permite únicamente `BROWSER_FLAGS` vigentes en lista blanca: `--split-dir=right\|left\|down\|up`, `--parent-tty=<tty>` (validado con `/^\/dev\/(?:pts\/\d+|tty[A-Za-z0-9._-]+)$/`), `--allow-clipboard-read`, `--transparent` (rechazando flags desconocidos, `--no-merge` y `--ssh=` / `--ssh`). Calcula `cwd = caller.cwd || fromTerm.foreground?.cwd || fromTerm.cwd` y lanza `hc run --json --bg --no-notify --outlive-parent [--cwd <cwd>] --parent <from.id> --name tb-<hex> [--label herdr.space=<S>] [--label herdr.tab=<T>] --label tb.managed=1 --label tb.owner=<from.id>` ejecutando `herdr-browser probe-exec --terminal-socket <sockPath>` (con los flags permitidos y el target si existe). **Retorna `{}` inmediatamente tras `hc run`** para cumplir holgadamente con `REQUEST_TIMEOUT_MS = 8000` ms mientras `launchInSplit` espera hasta 20 s el registro de la instancia. |

### 3.3 Contrato de `mods/web-browser/`

#### `mods/web-browser/open.js`

- Exporta `isBrowserTerminal(term)` (función pura compartida por `browserPids(term)` y `main.js`):
  - Devuelve `true` **únicamente** si se cumple alguna de estas condiciones específicas:
    1. `term?.labels?.["tb.managed"] === "1"`, o
    2. Al desenvolver `term?.argv` o `term?.foreground?.argv` (saltando wrappers conocidos en orden: `systemd-run ... --`, `env` con pares `-u <VAR>` y asignaciones `KEY=VAL`, y `node` o `pixel` si ejecuta `herdr-browser.mjs` o `.../cli/dist/main.js`), el comando efectivo es específicamente:
       - `terminal-browser open ...` (o `node|pixel .../cli/dist/main.js open ...`), o
       - `herdr-browser probe-exec ...` (o `node .../herdr-browser.mjs probe-exec ...`), o
    3. **Solo cuando `!(term?.foreground?.argv?.length > 0)`** (fallback para mocks/entornos sin `foreground.argv`), `/^terminal-browse(?:r)?$/` coincide con `term?.foreground?.name`.
  - **No** debe coincidir con subcomandos administrativos o auxiliares como `herdr-browser socket`, `herdr-browser status`, `herdr-browser close`, `herdr-browser refresh`, `terminal-browser ls`, `terminal-browser action` (incluso si `foreground.name` es `"terminal-browse"` con `foreground.argv: ["terminal-browser", "ls"]`).
- `browserPids(term)`: devuelve `[]` si `!isBrowserTerminal(term)`; de lo contrario `[...new Set([foreground?.pid, term?.pid])]` filtrando enteros positivos.
- `reuse({ machine, tab, url, browser, valid })`:
  - Invoca `terminal-browser ls --all --json` y `terminal-browser action --browser <key> -- tab new <url>` usando `env` con **ambos** `"-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET"` para evitar fallos si existe un socket obsoleto en el entorno remoto/local.
- `openUrl(...)`:
  - Mantiene `reuse()` antes de hacer `pane.split`.
  - Al llamar `run("pane.split", ...)` limpia tanto `TERM_PROGRAM` como `TERMINAL_BROWSER_TERMINAL_SOCKET` y omite `--no-merge` (eliminado en `v0.19.0`):
    - Si `machine === null` (local):
      `["env", "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET", "PIXEL_SKIP_GRAPHICS_CHECK=1", browser, "open", target]`
    - Si `machine !== null` (remoto):
      `["env", "-u", "TERM_PROGRAM", "-u", "TERMINAL_BROWSER_TERMINAL_SOCKET", "PIXEL_SKIP_GRAPHICS_CHECK=1", "TERMINAL_BROWSER_FRAMES=inline", browser, "open", target]`
  - Invariante preservada: `argv.at(-1) === target`.

#### `mods/web-browser/main.js`

- En el modo daemon (`this.isDaemon === true`) y solo cuando `!checking()`:
  - Inicializa `this.rightClickApplied = new Set()` en la instancia del daemon (**en memoria, NO en `shared()`**, evitando churn de renders y dejando intactas las llamadas `setSharedCalls`).
  - En `render(cx)`:
    - Lee `const all = terminals() ?? []` y `const mounted = new Set((panes() ?? []).map((p) => p.terminal).filter(Boolean))`.
    - Calcula `const present = new Set(all.map((t) => t.address).filter(Boolean))` y elimina de `this.rightClickApplied` toda dirección que ya no esté en `present` (olvidando terminales cerrados).
    - Para cada terminal `t` en `all`:
      - Requiere **las cuatro condiciones**: `Boolean(t?.address)`, `mounted.has(t.address)` (garantiza que `adopt_layout` ya montó el pane), `t.state !== "finished"`, `isBrowserTerminal(t)` y `!this.rightClickApplied.has(t.address)`.
      - Ejecuta:
        ```js
        try {
          run("terminal.right_click", { to: "program", terminal: t.address });
          this.rightClickApplied.add(t.address);
        } catch (err) {
          console.log(`web-browser: terminal.right_click failed for ${t.address}: ${err?.stack ?? err}`);
        }
        ```
      - Al agregar `t.address` **solo después de que `run()` tenga éxito**, un fallo transitorio antes del montaje completo se reintenta limpiamente en el siguiente render; una vez aplicado con éxito, un cambio manual del usuario de vuelta a `"menu"` nunca es sobrescrito mientras el terminal siga existiendo.
  - **Cero llamadas `exec()` nuevas:** `run("terminal.right_click", ...)` es un comando nativo de Herdr, por lo que `requirements.json` no requiere nuevas entradas y `tests/requirements.test.cjs` pasa sin excepciones.

---

## 4. Seguridad, privacidad y ciclo de vida

1. **Aislamiento de credenciales:** `terminal-browser` en Arch Linux utiliza su propio perfil Chromium aislado (`~/.config/terminal-browser*`) y **no** comparte cookies ni sesiones con navegadores de macOS ni locales de Arch. Para sesiones aisladas o pruebas se utiliza `TERMINAL_BROWSER_APPDATA` dedicado.
2. **Sin secretos en automatización ni logs:** Prohibido pasar contraseñas, tokens o cookies en argumentos CLI, URLs, `hc send`, `terminal-browser action -- fill` o capturarlos en snapshots/logs. Logins, 2FA y CAPTCHAs son exclusivamente humanos.
3. **Validación estricta de entradas:**
   - `<terminal>`: `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/` (sin `-` inicial ni `/`, bloqueando direcciones remotas `machine/t7`).
   - Rutas TTY (`--parent-tty` y `/proc/<pid>/fd/0`): `/^\/dev\/(?:pts\/\d+|tty[A-Za-z0-9._-]+)$/`.
   - URLs: solo `http://` y `https://` sin espacios ni caracteres de control (rechaza `file://`, `javascript:`, `data:`); `hc run` y `terminal-browser` se invocan siempre por `argv` directo sin shell intermedia.
   - `socket split`: lista blanca estricta de binarios (`terminal-browser open` o `node|pixel .../cli/dist/main.js open`) y flags (`--split-dir=<dir>`, `--parent-tty=<tty>`, `--allow-clipboard-read`, `--transparent`); rechaza `--ssh=`, `--no-merge` y cualquier flag desconocido.
4. **Permisos y verificación de peer en Unix socket:**
   - Directorio padre creado y verificado (`lstatSync`: directorio real, no symlink, `uid === process.getuid()`, `(mode & 0o077) === 0`) **antes** de `server.listen(sockPath)`.
   - Socket con modo `0600`; limpieza de socket obsoleto solo tras comprobar `lstatSync(sockPath).isSocket()` y `ECONNREFUSED`.
   - **Verificación de UID del peer en Node.js puro:** `node:net` no expone `getsockopt(SO_PEERCRED)` sin addons nativos. Manteniendo **solo built-ins de Node.js**, el aislamiento kernel se aplica mediante directorio `0700` + socket `0600` (solo el mismo UID puede conectar), reforzado en Linux verificando `lstatSync(\`/proc/${caller.pid}\`).uid === process.getuid()` antes de leer `/proc/<pid>/environ` o actuar sobre un PID.
   - Límites estrictos en el servidor: `protocol === 1`, línea máxima `64 KiB`, errores JSON-RPC limpios para métodos no soportados (`sendText`, `pasteKey`, `neighbor`, `focusPane`, etc.).
5. **Ownership y ciclo de vida seguro:**
   - `hc run` incluye `--outlive-parent` para que el pane del usuario no muera si el subagente invocador termina, manteniendo `--parent <caller>`, `tb.managed=1` y `tb.owner=<caller>`.
   - `status` es solo lectura por defecto (preserva logs en `hc read` si el proceso murió); `--cleanup` es opt-in y restringido a terminales propios (`tb.managed === "1"`).
   - `close` rechaza siempre terminales sin `tb.managed === "1"` (incluso con `--force`), soporta terminales `live` y `finished`, ejecuta `hc keep --off` (solo en `live`, tolerando carrera no-live) → `hc kill` → wait → `hc rm`, y **jamás** invoca `terminal-browser shutdown`.
6. **Aislamiento de recursos (cgroup / systemd slices):**
   - `open` y `socket` soportan `--slice <name>` (`systemd-run --user --scope --slice=<name> --`).
   - Producción: `terminal-browser.slice`; pruebas pesadas en Arch Linux: `agent-verification.slice` + `heavy.sh` con `HC_SESSION`, `XDG_STATE_HOME` y `TERMINAL_BROWSER_APPDATA` temporales.
7. **Cumplimiento de `requirements.json`:** `mods/web-browser` no agrega llamadas `exec()` fuera de las ya cubiertas; `tests/requirements.test.cjs` debe pasar en verde.

---

## 5. Estrategia de pruebas y criterios de aceptación

### 5.1 Pruebas unitarias automatizadas

| Suite | Archivo | Cobertura obligatoria |
|---|---|---|
| **CLI `herdr-browser`** | `tests/herdr-browser.test.cjs` | (1) Validación de URL, `<terminal>` local (rechazo de `-flag`, `machine/t7`, `file://`, `javascript:`, `data:`, espacios, controles) y rutas TTY (`--parent-tty` y `/proc/<pid>/fd/0` rechazando `/dev/null` y `..`).<br>(2) `open`: herencia de `herdr.space`/`herdr.tab`, `--outlive-parent`, `--cwd`, propagación condicional de `--terminal-socket` solo si el socket responde, `tb.managed=1`, `tb.owner`, uso del campo `address` de `hc run --json`, `--slice` con `systemd-run`, `--frames inline\|auto`, limpieza completa (`keep --off` → `kill` → wait → `rm`) ante fallo post-spawn; `--reuse` excluyendo remotos (`address.includes("/")`), usando `hc ls --label ... --json` + `hc get`, omitiendo reúso si faltan ambos labels, y eliminando `TERM_PROGRAM` + `TERMINAL_BROWSER_TERMINAL_SOCKET` en `ls`/`action`.<br>(3) `probe-exec`: parser Kitty + DA1 con `\x1b7`/`\x1b8\x1b[J`, buffer acotado `16 KiB`, ID incremental `4207 + attempt` descartando IDs obsoletos y consumiendo DA1 entre intentos, split exacto en primer `;` con `header.split(",").includes("i=" + id)`, `OK` antes de DA1 (drenando DA1 tardío ≤50 ms), DA1-antes-de-OK dentro de `--grace-ms`, chunking byte-a-byte, negativo explícito solo en APC completo terminado en ST (`exit 4`), silencio hasta `--attach-wait-ms` (`exit 4`), `0x03` (`exit 130` con TTY restaurado), `PIXEL_SKIP_GRAPHICS_CHECK=1`, `TERMINAL_BROWSER_FRAMES=inline` vs `delete` en `--frames auto`, `--terminal-socket <path>` fijando `TERMINAL_BROWSER_TERMINAL_SOCKET`, y eliminando explícitamente tanto `TERMINAL_BROWSER_TERMINAL_SOCKET` como `TERM_PROGRAM` cuando `--terminal-socket` se omite, emisión single-token `--split-dir=<dir>` / `--parent-tty=<tty>` y target opcional, remoción de listeners de sonda antes del spawn, no reenvío de `SIGWINCH`, deduplicación de señales + espera ≤3 s con `SIGKILL` al vencer y `clearTimeout` en salida normal.<br>(4) `status`: solo lectura por defecto (no limpia si `state !== "live"`), `--cleanup` sobre terminal ajeno o no administrado (incluso con `--any`) sale `2`, parsing de `hc` JSON `{ error: { kind: "not_found" } }` (`exit 1`) vs `hc` inaccesible (`exit 3`), ownership (`exit 2`), `TERM_PROGRAM` + `TERMINAL_BROWSER_TERMINAL_SOCKET` eliminados al llamar `terminal-browser ls`, `"starting"` vs `"ready"`.<br>(5) `close`: rechazo de terminal sin `tb.managed=1` incluso con `--force` (`exit 2`), rechazo de ajeno sin `--force` (`exit 2`), manejo de terminales `live` (`keep --off` → `kill` → wait → `rm`) y `finished` (`rm` directo sin fallar por `keep --off`), cero llamadas a `terminal-browser shutdown`.<br>(6) `refresh`: ownership (`exit 2`), verificación de UID en `/proc/<pgid>` y entrega de `SIGWINCH` al grupo `-pgid` (`process.kill(-pgid, "SIGWINCH")`).<br>(7) `socket`: `hello` anunciando únicamente `["getCurrentPane", "listPanes", "split"]` (rechazo de `protocol !== 1`); errores JSON-RPC limpios para `sendText`, `pasteKey`, `neighbor`, `focusPane` y métodos desconocidos; `getCurrentPane` priorizando `params.tty` (excluyendo remotos `/`) sobre `/proc/<caller.pid>/environ`; `listPanes` escaneando todos los locales `live` cuando `params.tty` es `null` (sin usar `caller.pid` obsoleto) y devolviendo `{ id, tab, tty, command }` con `tab = labels["herdr.tab"] ?? labels["herdr.space"] ?? id`; `split` aceptando `terminal-browser open` y `node\|pixel .../cli/dist/main.js open`, 0 o 1 target normalizado, `BROWSER_FLAGS` en lista blanca, pasando `--cwd` y `--terminal-socket <sockPath>`, rechazo de `--ssh=` y flags desconocidos, retorno inmediato `{}`; rechazo de socket path no-socket en `ECONNREFUSED`. |
| **Mod `web-browser`** | `tests/web-browser.test.cjs` | (1) Tests existentes actualizados para `"-u", "TERMINAL_BROWSER_TERMINAL_SOCKET"` (tanto en `pane.split` como en `reuse()`), sin `--no-merge`, y preservando `argv.at(-1) === url`.<br>(2) Split remoto (`machine !== null`) incluye `TERMINAL_BROWSER_FRAMES=inline`; split local (`machine === null`) no lo fuerza.<br>(3) `isBrowserTerminal` y `reuse()` reconocen `tb.managed=1`, `herdr-browser probe-exec`, `systemd-run ... -- herdr-browser probe-exec`, `env ... TERMINAL_BROWSER_FRAMES=inline ... terminal-browser open`, `pixel .../cli/dist/main.js open`, fallback `foreground.name` solo sin `foreground.argv`, y **rechazan** casos negativos (`herdr-browser socket`, `herdr-browser status`, `terminal-browser ls`, incluyendo con `foreground.name: "terminal-browse"` y `foreground.argv: ["terminal-browser", "ls"]`).<br>(4) Daemon activa `run("terminal.right_click", { to: "program", terminal })` solo cuando el terminal está montado en `panes()`, `state !== "finished"` e `isBrowserTerminal(t)`, exactamente una vez por dirección (en memoria, sin tocar `setSharedCalls`), reintenta si `run()` lanzó error antes de marcarlo, no sobrescribe toggle manual a `"menu"`, olvida al desaparecer de `terminals()`, y no hace nada en `checking()`. |
| **Requisitos del pack** | `tests/requirements.test.cjs` | Todas las llamadas `exec()` en `mods/` siguen cubiertas por `requirements.json`. |
| **Instalador del pack** | `tests/install.test.cjs` | Sin regresiones en `scripts/install.mjs` / `install.sh`. |

### 5.2 Pruebas de integración automatizadas (en Arch Linux)

1. **PTY real para `probe-exec`:** Par PTY real conectado a `bin/herdr-browser probe-exec` con un stub de `terminal-browser`:
   - Caso A (DA1 antes de OK): emulador responde DA1 inmediato y `\x1b_Gi=4207;OK\x1b\\` a los 80 ms → aprueba y ejecuta stub con `PIXEL_SKIP_GRAPHICS_CHECK=1`, `TERMINAL_BROWSER_FRAMES=inline`, `["open", "<url>"]` (sin `--no-merge`, y con `TERMINAL_BROWSER_TERMINAL_SOCKET` y `TERM_PROGRAM` eliminados cuando no se pasa `--terminal-socket`).
   - Caso B (OK antes de DA1): emulador responde `Gi=4207;OK` y luego DA1 a los 15 ms → `probe-exec` drena el DA1 tardío antes de ejecutar el stub (el stub recibe stdin limpio).
   - Caso C (Negativo completo): emulador responde DA1 + `\x1b_Gi=4207;EINVAL:unsupported\x1b\\` → termina inmediatamente con `exit 4`, emite `\x1b8\x1b[J`, stub no se ejecuta, `termios` restaurado.
   - Caso D (Timeout silencio): emulador solo responde DA1 → vence `--attach-wait-ms` corto (500 ms), `exit 4`, `termios` restaurado.
   - Caso E (`0x03` Ctrl+C en raw mode): `exit 130` con `termios` restaurado.
   - Caso F (`SIGTERM` con hijo vivo): `probe-exec` reenvía `SIGTERM` deduplicado al stub, espera su cierre ordenado (≤ 3 s, limpiando el timer en salida normal), y envía `SIGKILL` si excede los 3 s.
2. **Roundtrip real de Unix socket `TERMINAL_BROWSER_TERMINAL_SOCKET` v1:**
   - Levantar `bin/herdr-browser socket --path <tmp-dir/tb.sock>` contra un stub de `hc` en `PATH`.
   - Verificar permisos `0700` del directorio y `0600` del socket.
   - Ejecutar peticiones JSON-lines reales por `net.connect(sockPath)` para `hello`, `getCurrentPane` (por `tty` excluyendo remotos `/` y fallback `environ`), `listPanes` (con `params.tty` y con `params.tty: null`), `split` (con `terminal-browser open` y `node`/`pixel` `.../cli/dist/main.js open`, 0 y 1 target, flags permitidos, propagando `--cwd` y `--terminal-socket`, y rechazo de `--ssh=` / comando arbitrario / URL inválida / `--parent-tty=/dev/null`), `sendText` / `pasteKey` (verificando error JSON-RPC limpio), y `protocol: 99`.
   - Verificar cierre limpio por `SIGTERM` y remoción del socket.
3. **Validación de mod con Herdr App:** `herdr-app check mods/web-browser` (exit `0`).

### 5.3 División explícita: Automatizado en Arch Linux vs. Validación humana en macOS

| Validación | Automático en Arch Linux | Requiere humano en macOS | Criterio de aceptación |
|---|---|---|---|
| Suites `tests/herdr-browser.test.cjs`, `tests/web-browser.test.cjs`, `tests/requirements.test.cjs`, `tests/install.test.cjs` | **Sí** | No | 100% pass, 0 skips inesperados. |
| PTY real (`probe-exec`: DA1-antes-de-OK, OK-antes-de-DA1, negativo ST, timeout, `0x03`, `SIGTERM`, `termios`) | **Sí** | No | Comportamiento fail-closed verificado y `termios` restaurado. |
| Unix socket `TERMINAL_BROWSER_TERMINAL_SOCKET` v1 (`0700`/`0600` + roundtrip completo + rechazo de métodos no anunciados) | **Sí** | No | Cumple schema Zod de `terminal-browser` y rechaza entradas inválidas. |
| `herdr-app check mods/web-browser` | **Sí** | No | Exit `0` sin errores. |
| Render visual real en Retina/GPUI en macOS (H4) | No | **Sí** | Página nítida, sin basura base64/APC, escalado HiDPI correcto. |
| Click derecho automático (`terminal.right_click -> program`) + Shift+click derecho + toggle manual a `"menu"` (H2) | Parcial (unit test de `run`) | **Sí** | Menú contextual web funciona tras adopción; Shift+click derecho abre menú Herdr; volver a `"menu"` no se revierte solo. |
| Interacción humana real: mouse, scroll, IME/acentos, atajos, copy/paste (H2) | No | **Sí** | Coordenadas exactas, texto/portapapeles sin pérdida. |
| Login interactivo real (OAuth/2FA) en perfil Arch (H3) | No | **Sí** | Sesión persiste en `~/.config/terminal-browser*`; cero secretos en logs/`hc read`. |
| Reconexión SSH / `herdr-browser refresh` y soak test GPU/RAM 15–30 min (H4, H5) | Parcial | **Sí** | Recuperación visual con `refresh`, sin fugas GPU ni caída `MAX_PENDING`. |

---

## 6. Plan de despliegue y rollback

Siguiendo la política **`herdr-glass-deploy`** (siempre desde un tag de release en el checkout gestionado con `scripts/install.sh --apply --link --no-keys`):

### 6.1 Despliegue

1. **PR y revisión:** Abrir PR de `feat/terminal-browser-herdr2` contra `main` en `mdiloreto/herdr-glass`, pasar verificación independiente y CI, y hacer merge.
2. **Aprobación explícita de release y despliegue:** Antes de crear el release tag (`gh release create`) o desplegar en máquinas del usuario, obtener aprobación explícita del usuario para el tag y las máquinas destino.
3. **Release:** Crear tag y release en GitHub (`gh release create vX.Y.Z --title "..." --notes "..."`).
4. **Despliegue en macOS y Arch Linux (secuencia estricta `herdr-glass-deploy` en el checkout gestionado):**
   1. **(a) Pre-chequeos de entorno y árbol:** Confirmar que `HERDR_LAYOUT_ROOT` y `HERDR_APP_HOME` estén sin definir (`unset`) y que `git status --short` esté completamente limpio.
   2. **(b) Descargar tags remotos:** `git fetch origin --tags`.
   3. **(c) Verificar integridad del tag:** Confirmar que `git rev-parse vX.Y.Z` coincide exactamente con el commit reportado por `git ls-remote origin refs/tags/vX.Y.Z`.
   4. **(d) Checkout del tag de release:** `git -c advice.detachedHead=false checkout vX.Y.Z`.
   5. **(e) Inspección previa obligatoria (`--check` primero):** Ejecutar `scripts/install.sh --check --link --no-keys` e inspeccionar la salida.
   6. **(f) Aplicar solo si corresponde:** Ejecutar `scripts/install.sh --apply --link --no-keys` **únicamente** si el paso (e) listó líneas `install` o `update`.
   7. **(g) Re-verificar salida de `--check`:** Ejecutar nuevamente `scripts/install.sh --check --link --no-keys` y comprobar por su **salida** que no lista nada por instalar ni actualizar y no reporta ningún `failed` (**no** evaluar por código de salida `0`, ya que entradas `skip` no relacionadas devuelven código `1`).
   8. **(h) Verificación explícita del mod, symlinks y app:**
      - `herdr-app check ~/.config/herdr-app/mods/web-browser` (obligatorio porque `install.sh` no ejecuta `check` sobre mods ya enlazados `ok (linked)`).
      - `find -L ~/.config/herdr-app/mods -maxdepth 1 -type l` (debe imprimir **vacío**, confirmando cero symlinks rotos).
      - Cuando hay una ventana de Herdr App corriendo (ej. macOS): ejecutar `herdr-app status` y remontar el layout para recargar `mods/web-browser` y su daemon:
        ```bash
        herdr-app do layout.switch --name main
        herdr-app do layout.switch --name glass-insights
        ```
   - **En Arch Linux adicionalmente:** Asegurar `bin/herdr-browser` accesible en `PATH` (p.ej. symlink `~/.local/bin/herdr-browser` apuntando al checkout gestionado) y, si se habilita el puente nativo, iniciar `herdr-browser socket` y exportar `TERMINAL_BROWSER_TERMINAL_SOCKET="$XDG_RUNTIME_DIR/herdr-browser.sock"` en sesiones con `HC_TERMINAL_ID`.
5. **Retiro de prototipos:** Una vez validado el flujo real, eliminar `/tmp/opencode/tb_launcher.py`, `/tmp/opencode/tb_graphics_probe.py` y artefactos temporales asociados.

### 6.2 Rollback

1. **Fijar versión anterior en dotfiles antes de hacer checkout:** Como la configuración gestionada usa `ref: latest`, hacer simplemente `git checkout <tag-anterior>` en el checkout local se revertiría en el siguiente refresh de dotfiles. Por ello, el rollback requiere:
   1. Fijar el tag anterior en `.chezmoidata/40-plugins.yaml` mediante PR en el repositorio de dotfiles y hacer merge.
   2. **Esperar hasta confirmar que el PR mergeado haya llegado al source local de chezmoi de la máquina objetivo** antes de tocar el checkout local.
   3. Actualizar el checkout al tag fijado, ejecutar `scripts/install.sh --apply --link --no-keys`, verificar la salida de `scripts/install.sh --check --link --no-keys` (nada por instalar/actualizar y cero `failed`), y correr explícitamente `herdr-app check ~/.config/herdr-app/mods/web-browser`, seguido del remontaje de layout (`layout.switch --name main` → `layout.switch --name glass-insights`) en máquinas con Herdr App activo.
2. En Arch Linux, detener `herdr-browser socket`, desexportar `TERMINAL_BROWSER_TERMINAL_SOCKET` y quitar el symlink `~/.local/bin/herdr-browser` si aplica.
3. Ningún binario ni configuración de terceros (`herdr-core`, `herdr-app`, `terminal-browser`) queda modificado por `herdr-glass`.
