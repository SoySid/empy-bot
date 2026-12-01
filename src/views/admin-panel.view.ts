const BRAND_SVG = `<svg class="brand-mark" viewBox="0 0 64 64" fill="none" aria-hidden="true">
  <path d="M10 12H54V44H24L10 56V12Z" fill="currentColor"/>
  <rect x="21" y="24" width="4" height="8" fill="#f7f9f8"/>
  <rect x="30" y="19" width="4" height="18" fill="#f7f9f8"/>
  <rect x="39" y="22" width="4" height="12" fill="#f7f9f8"/>
</svg>`;

const SHARED_HEAD = `<meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <meta name="theme-color" content="#f7f9f8">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Libre+Franklin:wght@500;600;700&family=Source+Serif+4:opsz,wght@8..60,400;8..60,600&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/admin.css">`;

export function renderAdminLoginHtml(isAdminAuthConfigured: boolean): string {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  ${SHARED_HEAD}
  <title>Acceso administrativo — Empy-Bot</title>
  <script src="/admin.js" defer></script>
</head>
<body data-admin-view="login">
  <a class="skip-link" href="#contenido">Saltar al formulario</a>

  <div class="login-shell">
    <header class="admin-header">
      <div class="admin-header-inner">
        <a href="/" class="brand-link">
          ${BRAND_SVG}
          <span>Empy-Bot</span>
          <span class="brand-divider" aria-hidden="true">/</span>
          <span class="brand-section">Admin</span>
        </a>
        <a href="/" class="nav-back">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="square" aria-hidden="true"><path d="M19 12H5M11 6l-6 6 6 6"/></svg>
          <span>Volver al sitio</span>
        </a>
      </div>
    </header>

    <main id="contenido" class="login-main">
      <section class="login-panel" aria-labelledby="loginHeading">
        <h1 id="loginHeading" class="login-title">Acceso al panel</h1>
        <p class="login-desc">Ingresá la clave de administración para vincular WhatsApp, controlar el estado o reiniciar la sesión.</p>

        <div id="errorBox" class="inline-alert" role="alert" hidden>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/></svg>
          <span id="errorText"></span>
        </div>

        ${
          !isAdminAuthConfigured
            ? `<div class="inline-alert" role="status">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><rect x="4" y="11" width="16" height="9"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>
                <div>
                  <strong>Panel deshabilitado.</strong><br>
                  Definí la variable de entorno <code>ADMIN_PASSWORD</code> en el servidor para activar el acceso web.
                </div>
              </div>`
            : `<form id="loginForm" class="login-form" novalidate>
                <div class="field-group">
                  <label for="password" class="field-label">Contraseña</label>
                  <div class="password-wrap">
                    <input
                      type="password"
                      id="password"
                      name="password"
                      class="text-input"
                      autocomplete="current-password"
                      enterkeyhint="done"
                      required
                      autofocus
                      placeholder="Clave de administrador"
                    >
                    <button
                      type="button"
                      id="togglePassword"
                      class="pwd-toggle"
                      aria-label="Mostrar contraseña"
                      aria-pressed="false"
                    >
                      <svg data-eye="open" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>
                      <svg data-eye="closed" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true" hidden><path d="M3 3l18 18M10.6 10.6a2.8 2.8 0 0 0 3.8 3.8M9.9 5.2A10.8 10.8 0 0 1 12 5.5c6.2 0 10 6.5 10 6.5a17.6 17.6 0 0 1-3.3 4M6.5 6.8C4 8.5 2 12 2 12s3.8 6.5 10 6.5c1.3 0 2.6-.3 3.7-.7"/></svg>
                    </button>
                  </div>
                </div>
                <button type="submit" id="submitBtn" class="btn btn-primary btn-full">Ingresar al panel</button>
              </form>`
        }
      </section>
    </main>

    <footer class="login-footer">
      Sesión protegida por cookie HttpOnly y límite de intentos.
    </footer>
  </div>
</body>
</html>`;
}

export function renderAdminDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  ${SHARED_HEAD}
  <title>Panel de operación — Empy-Bot</title>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js" integrity="sha512-CNgIRecGo7nphbeZ04Sc13ka07paqdeTu0WR1IM4kNcpmBAUSHSQX0FslNhTDadL4O5SAGapGt4FodqL8My0mA==" crossorigin="anonymous" defer></script>
  <script src="/admin.js" defer></script>
</head>
<body data-admin-view="dashboard">
  <a class="skip-link" href="#contenido">Saltar al panel</a>

  <div class="dashboard-shell">
    <header class="admin-header">
      <div class="admin-header-inner">
        <a href="/" class="brand-link">
          ${BRAND_SVG}
          <span>Empy-Bot</span>
          <span class="brand-divider" aria-hidden="true">/</span>
          <span class="brand-section">Operación</span>
        </a>
        <div class="header-actions">
          <a href="/" class="nav-back">Sitio</a>
          <button type="button" id="logoutBtn" class="btn btn-ghost">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="square" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></svg>
            <span>Cerrar sesión</span>
          </button>
        </div>
      </div>
    </header>

    <main id="contenido" class="dashboard-main">
      <div class="page-head">
        <div>
          <h1 class="page-title">Panel de operación</h1>
          <p class="page-subtitle">Estado del socket de WhatsApp, vinculación QR y telemetría de la instancia.</p>
        </div>
        <div id="statusBadge" class="status-pill" data-state="connecting" role="status" aria-live="polite">
          <span class="status-dot" aria-hidden="true"></span>
          <span id="statusText">Consultando estado</span>
        </div>
      </div>

      <div class="workspace-grid">
        <section class="stage-surface" aria-labelledby="sessionHeading">
          <div class="stage-header">
            <h2 id="sessionHeading" class="section-heading">Sesión de WhatsApp</h2>
            <span id="stageMeta" class="stage-meta nums">Sincronizando...</span>
          </div>

          <div class="stage-body">
            <!-- Estado: QR activo -->
            <div id="stageQr" class="qr-layout" hidden>
              <div class="qr-frame">
                <div id="qrBox" class="qr-box" aria-label="Código QR para vincular WhatsApp"></div>
              </div>
              <div class="qr-instructions">
                <h3>Escaneá el código con WhatsApp</h3>
                <ol class="qr-steps">
                  <li>Abrí WhatsApp en el teléfono del bot.</li>
                  <li>Entrá a <strong>Dispositivos vinculados</strong>.</li>
                  <li>Tocá <strong>Vincular un dispositivo</strong> y apuntá a este código.</li>
                </ol>
                <p id="qrTimestamp" class="qr-hint nums"></p>
              </div>
            </div>

            <!-- Estado: Conectado -->
            <div id="stageConnected" class="connected-banner" hidden>
              <div class="connected-row">
                <span id="connectedPhone" class="connected-phone nums">+0000000000</span>
                <span class="connected-tag">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>
                  Operativo
                </span>
              </div>
              <div class="connected-sub">
                <span id="connectedName"></span>
                <span id="connectedSince" class="nums"></span>
              </div>
            </div>

            <!-- Estado: Conectando / Suspendido / Error -->
            <div id="stageEmpty" class="state-empty">
              <h3 id="emptyTitle">Consultando instancia...</h3>
              <p id="emptyDesc">Obteniendo el estado actual de Baileys y las credenciales almacenadas.</p>
              <div id="loadingTrack" class="loading-track">
                <div class="loading-bar"></div>
              </div>
              <div id="diagBox" class="diag-box nums" hidden></div>
            </div>
          </div>
        </section>

        <aside class="side-column" aria-label="Controles y telemetría">
          <section class="side-block" aria-labelledby="controlsHeading">
            <h2 id="controlsHeading" class="section-heading">Acciones de instancia</h2>
            <div class="control-stack">
              <button type="button" id="togglePowerBtn" class="btn btn-secondary btn-full">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="square" aria-hidden="true"><path d="M12 3v9M18.36 6.64a9 9 0 1 1-12.73 0"/></svg>
                <span id="togglePowerLabel">Suspender bot</span>
              </button>
              <button type="button" id="unlinkBtn" class="btn btn-danger-outline btn-full">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="square" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5"/></svg>
                <span>Desvincular y generar nuevo QR</span>
              </button>
            </div>
            <p class="control-note">
              Desvincular purga las credenciales de PostgreSQL y disco local para vincular otra cuenta o destrabar una sesión vencida.
            </p>
          </section>

          <section class="side-block" aria-labelledby="telemetryHeading">
            <h2 id="telemetryHeading" class="section-heading">Telemetría</h2>
            <dl class="telemetry-list">
              <div class="telemetry-row">
                <dt>Número</dt>
                <dd id="valPhone" class="nums">Sin vincular</dd>
              </div>
              <div class="telemetry-row">
                <dt>Filtro de grupo</dt>
                <dd id="valGroup">Exclusivo</dd>
              </div>
              <div class="telemetry-row">
                <dt>Tiempo activo</dt>
                <dd id="valUptime" class="nums">0s</dd>
              </div>
              <div class="telemetry-row">
                <dt>Memoria heap</dt>
                <dd id="valMem" class="nums">0 MB</dd>
              </div>
              <div class="telemetry-row">
                <dt>WA Web</dt>
                <dd id="valWaVersion" class="nums">—</dd>
              </div>
            </dl>
          </section>

          <div class="policy-note">
            <strong>Alcance de canales:</strong> cuando <code>GROUP_JID</code> está activo, el bot opera exclusivamente en el grupo principal e ignora otros grupos ajenos.
          </div>
        </aside>
      </div>
    </main>
  </div>

  <!-- Modal nativo de confirmación -->
  <dialog id="confirmDialog" class="confirm-dialog" closedby="any" aria-labelledby="confirmTitle">
    <form method="dialog" class="dialog-inner">
      <h1 id="confirmTitle" class="dialog-title">Confirmar acción</h1>
      <p id="confirmBody" class="dialog-body"></p>
      <div class="dialog-actions">
        <button type="submit" id="confirmCancel" value="cancel" class="btn btn-secondary" autofocus>Cancelar</button>
        <button type="submit" id="confirmSubmit" value="confirm" class="btn btn-danger-solid">Confirmar</button>
      </div>
    </form>
  </dialog>

  <!-- Región de notificaciones -->
  <div id="toastRegion" class="toast-region" role="region" aria-label="Notificaciones"></div>
  <div id="srLiveRegion" class="sr-only" aria-live="polite" aria-atomic="true"></div>
</body>
</html>`;
}
