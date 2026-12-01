(() => {
  "use strict";

  const pageMode = document.body.dataset.adminView;

  function announce(message) {
    if (typeof document.ariaNotify === "function") {
      try {
        document.ariaNotify(message);
        return;
      } catch {}
    }
    const live = document.getElementById("srLiveRegion");
    if (live) {
      live.textContent = "";
      window.setTimeout(() => {
        live.textContent = message;
      }, 30);
    }
  }

  /* =========================================================
     LOGIN VIEW
     ========================================================= */
  if (pageMode === "login") {
    const form = document.getElementById("loginForm");
    const passwordInput = document.getElementById("password");
    const toggleBtn = document.getElementById("togglePassword");
    const submitBtn = document.getElementById("submitBtn");
    const errorBox = document.getElementById("errorBox");
    const errorText = document.getElementById("errorText");

    if (toggleBtn && passwordInput) {
      toggleBtn.addEventListener("click", () => {
        const isHidden = passwordInput.type === "password";
        passwordInput.type = isHidden ? "text" : "password";
        toggleBtn.setAttribute("aria-pressed", String(isHidden));
        toggleBtn.setAttribute("aria-label", isHidden ? "Ocultar contraseña" : "Mostrar contraseña");
        const eyeOpen = toggleBtn.querySelector("[data-eye='open']");
        const eyeClosed = toggleBtn.querySelector("[data-eye='closed']");
        if (eyeOpen && eyeClosed) {
          eyeOpen.hidden = isHidden;
          eyeClosed.hidden = !isHidden;
        }
        passwordInput.focus();
      });
    }

    if (form && passwordInput && submitBtn) {
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const pwd = passwordInput.value;
        if (errorBox) errorBox.hidden = true;
        submitBtn.disabled = true;
        submitBtn.textContent = "Verificando...";

        try {
          const res = await fetch("/api/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: pwd }),
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.success) {
            window.location.reload();
            return;
          }
          if (errorText) errorText.textContent = data.error || "Contraseña inválida.";
          if (errorBox) errorBox.hidden = false;
          passwordInput.select();
        } catch {
          if (errorText) errorText.textContent = "No se pudo conectar con el servidor.";
          if (errorBox) errorBox.hidden = false;
        } finally {
          submitBtn.disabled = false;
          submitBtn.textContent = "Ingresar al panel";
        }
      });
    }
    return;
  }

  /* =========================================================
     DASHBOARD VIEW
     ========================================================= */
  if (pageMode !== "dashboard") return;

  const els = {
    statusBadge: document.getElementById("statusBadge"),
    statusText: document.getElementById("statusText"),
    stageMeta: document.getElementById("stageMeta"),
    stageQr: document.getElementById("stageQr"),
    stageConnected: document.getElementById("stageConnected"),
    stageEmpty: document.getElementById("stageEmpty"),
    qrBox: document.getElementById("qrBox"),
    qrTimestamp: document.getElementById("qrTimestamp"),
    connectedPhone: document.getElementById("connectedPhone"),
    connectedName: document.getElementById("connectedName"),
    connectedSince: document.getElementById("connectedSince"),
    emptyTitle: document.getElementById("emptyTitle"),
    emptyDesc: document.getElementById("emptyDesc"),
    loadingTrack: document.getElementById("loadingTrack"),
    diagBox: document.getElementById("diagBox"),
    togglePowerBtn: document.getElementById("togglePowerBtn"),
    togglePowerLabel: document.getElementById("togglePowerLabel"),
    unlinkBtn: document.getElementById("unlinkBtn"),
    logoutBtn: document.getElementById("logoutBtn"),
    valPhone: document.getElementById("valPhone"),
    valGroup: document.getElementById("valGroup"),
    valUptime: document.getElementById("valUptime"),
    valMem: document.getElementById("valMem"),
    valWaVersion: document.getElementById("valWaVersion"),
    confirmDialog: document.getElementById("confirmDialog"),
    confirmTitle: document.getElementById("confirmTitle"),
    confirmBody: document.getElementById("confirmBody"),
    confirmSubmit: document.getElementById("confirmSubmit"),
    confirmCancel: document.getElementById("confirmCancel"),
    toastRegion: document.getElementById("toastRegion"),
  };

  let state = {
    isSuspended: false,
    isConnected: false,
    lastRenderedQr: "",
    actionBusy: false,
  };

  /* Progressive light-dismiss fallback for <dialog closedby="any"> */
  if (els.confirmDialog && !("closedBy" in HTMLDialogElement.prototype)) {
    const isOutside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    els.confirmDialog.addEventListener("pointerdown", (e) => {
      pressedOutside = isOutside(e, els.confirmDialog);
    });
    els.confirmDialog.addEventListener("pointerup", (e) => {
      if (pressedOutside && isOutside(e, els.confirmDialog)) {
        els.confirmDialog.close("cancel");
      }
    });
  }

  function showToast(message, tone = "info") {
    if (!els.toastRegion) return;
    const toast = document.createElement("div");
    toast.className = "toast";
    toast.dataset.tone = tone;

    const textSpan = document.createElement("span");
    textSpan.textContent = message;

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "toast-close";
    closeBtn.setAttribute("aria-label", "Cerrar notificación");
    closeBtn.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>';

    let timer = null;
    const dismiss = () => {
      if (timer) window.clearTimeout(timer);
      toast.dataset.visible = "false";
      window.setTimeout(() => toast.remove(), 200);
    };

    closeBtn.addEventListener("click", dismiss);
    toast.append(textSpan, closeBtn);
    els.toastRegion.appendChild(toast);

    requestAnimationFrame(() => {
      toast.dataset.visible = "true";
    });
    announce(message);

    const scheduleDismiss = () => {
      timer = window.setTimeout(() => {
        if (toast.contains(document.activeElement)) {
          scheduleDismiss();
          return;
        }
        dismiss();
      }, 4800);
    };
    scheduleDismiss();
  }

  function openConfirmDialog({ title, body, confirmLabel, destructive }) {
    if (!els.confirmDialog) return Promise.resolve(false);
    els.confirmTitle.textContent = title;
    els.confirmBody.textContent = body;
    els.confirmSubmit.textContent = confirmLabel;
    els.confirmSubmit.className = destructive ? "btn btn-danger-solid" : "btn btn-primary";
    els.confirmDialog.returnValue = "";

    return new Promise((resolve) => {
      const onClose = () => {
        const result = els.confirmDialog.returnValue === "confirm";
        els.confirmDialog.returnValue = "";
        resolve(result);
      };
      els.confirmDialog.addEventListener("close", onClose, { once: true });
      els.confirmDialog.showModal();
    });
  }

  function formatRelativeTime(isoString) {
    if (!isoString) return "";
    const parsed = new Date(isoString);
    if (Number.isNaN(parsed.getTime())) return "";
    return parsed.toLocaleTimeString("es-AR", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  }

  function setBusy(isBusy) {
    state.actionBusy = isBusy;
    if (els.togglePowerBtn) els.togglePowerBtn.disabled = isBusy;
    if (els.unlinkBtn) els.unlinkBtn.disabled = isBusy;
  }

  function renderStatus(data) {
    state.isSuspended = Boolean(data.isSuspended);
    state.isConnected = Boolean(data.isConnected);

    const phoneText = data.userPhone ? `+${data.userPhone}` : "Sin vincular";
    if (els.valPhone) els.valPhone.textContent = phoneText;
    if (els.valGroup) els.valGroup.textContent = data.targetGroup || "Exclusivo";
    if (els.valUptime) els.valUptime.textContent = data.uptime || "0s";
    if (els.valMem) els.valMem.textContent = `${data.heapMb ?? 0} MB`;
    if (els.valWaVersion) els.valWaVersion.textContent = data.waVersion || "Resolviendo...";

    const nowClock = new Date().toLocaleTimeString("es-AR", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    if (els.stageMeta) {
      els.stageMeta.textContent = `Actualizado ${nowClock}`;
    }

    // Power button contextual styling
    if (els.togglePowerBtn && els.togglePowerLabel) {
      if (state.isSuspended) {
        els.togglePowerBtn.className = "btn btn-primary btn-full";
        els.togglePowerLabel.textContent = "Reanudar bot";
      } else {
        els.togglePowerBtn.className = "btn btn-secondary btn-full";
        els.togglePowerLabel.textContent = "Suspender bot";
      }
    }

    // Reset views
    els.stageQr.hidden = true;
    els.stageConnected.hidden = true;
    els.stageEmpty.hidden = true;
    els.diagBox.hidden = true;
    els.loadingTrack.hidden = true;

    if (state.isSuspended) {
      els.statusBadge.dataset.state = "suspended";
      els.statusText.textContent = "Suspendido";
      els.emptyTitle.textContent = "Bot detenido manualmente";
      els.emptyDesc.textContent =
        "El socket de WhatsApp está cerrado y el bot no responderá mensajes hasta que vuelvas a reanudarlo.";
      els.stageEmpty.hidden = false;
      state.lastRenderedQr = "";
      return;
    }

    if (state.isConnected) {
      els.statusBadge.dataset.state = "connected";
      els.statusText.textContent = "Conectado";
      els.connectedPhone.textContent = phoneText;
      els.connectedName.textContent = data.userName ? `Cuenta: ${data.userName}` : "Sesión sincronizada en PostgreSQL";
      els.connectedSince.textContent = data.lastConnectedAt
        ? `Última conexión: ${formatRelativeTime(data.lastConnectedAt)}`
        : "En línea";
      els.stageConnected.hidden = false;
      state.lastRenderedQr = "";
      return;
    }

    if (data.qrCode) {
      els.statusBadge.dataset.state = "qr";
      els.statusText.textContent = "Esperando escaneo";
      if (data.qrCode !== state.lastRenderedQr) {
        state.lastRenderedQr = data.qrCode;
        els.qrBox.innerHTML = "";
        if (typeof window.QRCode === "function") {
          new window.QRCode(els.qrBox, {
            text: data.qrCode,
            width: 224,
            height: 224,
            colorDark: "#03333a",
            colorLight: "#ffffff",
          });
        } else {
          els.qrBox.textContent = data.qrCode;
        }
      }
      els.qrTimestamp.textContent = data.qrGeneratedAt
        ? `Código emitido a las ${formatRelativeTime(data.qrGeneratedAt)} · Se renueva automáticamente.`
        : "El código se renueva automáticamente si expira.";
      els.stageQr.hidden = false;
      return;
    }

    // Disconnected / Connecting / Error state
    const hasError = Boolean(data.lastDisconnectCode || data.lastDisconnectReason);
    els.statusBadge.dataset.state = hasError ? "error" : "connecting";
    els.statusText.textContent = hasError ? `Reconectando (${data.lastDisconnectCode || "error"})` : "Iniciando conexión";
    els.emptyTitle.textContent = hasError
      ? "Conexión interrumpida, reintentando"
      : "Negociando conexión con WhatsApp";
    els.emptyDesc.textContent = hasError
      ? "El servidor reintenta automáticamente con respaldo exponencial. Si se requiere nueva vinculación, el QR aparecerá aquí."
      : "Cargando sesión desde PostgreSQL o solicitando un código QR nuevo. Esto suele tardar pocos segundos.";
    els.loadingTrack.hidden = false;

    if (hasError) {
      const codeLabel = data.lastDisconnectCode ? `Código ${data.lastDisconnectCode}` : "Error de socket";
      const reasonText = data.lastDisconnectReason ? ` — ${data.lastDisconnectReason}` : "";
      els.diagBox.textContent = `Último evento: ${codeLabel}${reasonText}`;
      els.diagBox.hidden = false;
    }
    els.stageEmpty.hidden = false;
  }

  async function fetchStatus() {
    try {
      const res = await fetch("/api/bot/status", { cache: "no-store" });
      if (res.status === 401) {
        window.location.reload();
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      renderStatus(data);
    } catch {
      if (els.stageMeta) {
        els.stageMeta.textContent = "Sin respuesta del servidor";
      }
    }
  }

  if (els.togglePowerBtn) {
    els.togglePowerBtn.addEventListener("click", async () => {
      if (state.actionBusy) return;
      const resuming = state.isSuspended;
      const confirmed = await openConfirmDialog({
        title: resuming ? "¿Reanudar el bot?" : "¿Suspender el bot?",
        body: resuming
          ? "Se volverá a abrir la conexión con WhatsApp y el bot retomará los comandos del grupo."
          : "El socket de WhatsApp se cerrará inmediatamente y el bot dejará de responder hasta que lo reanudes.",
        confirmLabel: resuming ? "Reanudar" : "Suspender",
        destructive: !resuming,
      });
      if (!confirmed) return;

      setBusy(true);
      try {
        const endpoint = resuming ? "/api/bot/resume" : "/api/bot/suspend";
        const res = await fetch(endpoint, { method: "POST" });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
          showToast(resuming ? "Bot reanudado." : "Bot suspendido.");
          await fetchStatus();
        } else {
          showToast(data.error || "No se pudo cambiar el estado del bot.", "error");
        }
      } catch {
        showToast("Error de red al comunicarse con el servidor.", "error");
      } finally {
        setBusy(false);
      }
    });
  }

  if (els.unlinkBtn) {
    els.unlinkBtn.addEventListener("click", async () => {
      if (state.actionBusy) return;
      const confirmed = await openConfirmDialog({
        title: "¿Desvincular número actual?",
        body: "Se borrarán las credenciales guardadas en PostgreSQL y en disco. Deberás escanear un código QR nuevo para reconectar.",
        confirmLabel: "Desvincular sesión",
        destructive: true,
      });
      if (!confirmed) return;

      setBusy(true);
      state.lastRenderedQr = "";
      try {
        const res = await fetch("/api/bot/unlink", { method: "POST" });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
          showToast("Sesión eliminada. Solicitando un nuevo código QR...");
          await fetchStatus();
        } else {
          showToast(data.error || "No se pudo desvincular la sesión.", "error");
        }
      } catch {
        showToast("Error de red al desvincular la sesión.", "error");
      } finally {
        setBusy(false);
      }
    });
  }

  if (els.logoutBtn) {
    els.logoutBtn.addEventListener("click", async () => {
      try {
        await fetch("/api/logout", { method: "POST" });
      } finally {
        window.location.reload();
      }
    });
  }

  fetchStatus();
  window.setInterval(fetchStatus, 3000);
})();
