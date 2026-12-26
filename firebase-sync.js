// ═══════════════════════════════════════════════════════════════
// SINCRONIZACIÓN CON FIREBASE (Auth + Firestore)
// ═══════════════════════════════════════════════════════════════
// Cada gerente inicia sesión con su correo y contraseña (creados por
// el administrador en Firebase Authentication). Todos sus datos
// (metas, asesores, bitácoras, recordatorios, calendario, etc.) se
// guardan en un documento propio dentro de Firestore:
//     usuarios/{uid}
// así que cada gerente ve y edita únicamente su propia información,
// y la puede seguir usando desde cualquier computadora iniciando
// sesión con el mismo correo.
// ═══════════════════════════════════════════════════════════════

const auth = firebase.auth();
const db = firebase.firestore();

let usuarioActualUID = null;
let cargaInicialCompleta = false; // evita guardar en la nube antes de haber cargado los datos del usuario
let timeoutGuardadoNube = null;

// ── INDICADOR DE SINCRONIZACIÓN CON LA NUBE ────────────────────
// Estados posibles:
//   "pendiente"     hay cambios locales sin subir todavía (dentro del debounce de 900ms)
//   "guardando"     la subida a Firestore está en curso ahora mismo
//   "guardado"      la última subida terminó con éxito
//   "error"         la última subida falló (ver consola para el detalle)
//   "sin-conexion"  el navegador detectó que no hay internet
// Se actualiza desde programarGuardadoNube()/guardarNubeInmediato() y desde los eventos
// online/offline del navegador, para que el gerente siempre sepa si sus datos ya quedaron
// respaldados en la nube antes de cerrar la pestaña.
const SYNC_STATUS_CONFIG = {
    pendiente:     { texto: "Cambios sin guardar…", clase: "sync-status-pendiente" },
    guardando:     { texto: "Guardando…",           clase: "sync-status-guardando" },
    guardado:      { texto: "Guardado en la nube",  clase: "sync-status-guardado" },
    error:         { texto: "Error al guardar",     clase: "sync-status-error" },
    "sin-conexion": { texto: "Sin conexión",        clase: "sync-status-sin-conexion" }
};

function actualizarIndicadorSync(estado) {
    const el = document.getElementById("syncStatusIndicator");
    if (!el) return;
    const cfg = SYNC_STATUS_CONFIG[estado];
    if (!cfg) return;
    el.className = "sync-status " + cfg.clase;
    el.title = cfg.texto;
    const textoEl = el.querySelector(".sync-status-text");
    if (textoEl) textoEl.textContent = cfg.texto;
    el.style.display = "inline-flex";
}

function ocultarIndicadorSync() {
    const el = document.getElementById("syncStatusIndicator");
    if (el) el.style.display = "none";
}

// Si el navegador pierde conexión, se refleja de inmediato aunque no haya un guardado en
// curso; al recuperarla, el próximo cambio (o el guardado ya pendiente) lo actualizará solo.
window.addEventListener("offline", () => {
    if (usuarioActualUID) actualizarIndicadorSync("sin-conexion");
});
window.addEventListener("online", () => {
    if (usuarioActualUID && cargaInicialCompleta) actualizarIndicadorSync("guardado");
});

// ── PANTALLA DE CARGA / ERROR DE CARGA ─────────────────────────
// Cubre la app hasta que los datos de la nube estén cargados. Si la carga falla, la app
// queda bloqueada con un botón "Reintentar": nunca se debe trabajar sobre datos vacíos,
// porque el siguiente guardado reemplazaría todo el historial de la nube.
function mostrarPantallaCarga(estado) {
    let el = document.getElementById("cargaOverlay");
    if (!el) {
        el = document.createElement("div");
        el.id = "cargaOverlay";
        el.className = "login-overlay";
        el.innerHTML = `
            <div class="login-box" role="status" aria-live="polite">
                <h2 id="cargaTitulo"></h2>
                <p class="login-sub" id="cargaTexto"></p>
                <div id="cargaAcciones">
                    <button type="button" class="btn-primary" id="btnReintentarCarga">Reintentar</button>
                    <button type="button" class="btn-primary" id="btnSalirCarga" style="margin-top:10px; background:#86868B;">Cerrar sesión</button>
                </div>
            </div>`;
        document.body.appendChild(el);
        el.querySelector("#btnReintentarCarga").addEventListener("click", () => {
            if (usuarioActualUID) cargarDatosDesdeNube(usuarioActualUID);
        });
        el.querySelector("#btnSalirCarga").addEventListener("click", cerrarSesionFirebase);
    }
    const esError = estado === "error";
    el.querySelector("#cargaTitulo").textContent = esError ? "No se pudieron cargar tus datos" : "Cargando tus datos…";
    el.querySelector("#cargaTexto").textContent = esError
        ? "Tu información en la nube no se modificó. Revisa tu conexión a internet y vuelve a intentarlo."
        : "Un momento, por favor.";
    el.querySelector("#cargaAcciones").style.display = esError ? "block" : "none";
    el.classList.add("visible");
}

function ocultarPantallaCarga() {
    const el = document.getElementById("cargaOverlay");
    if (el) el.classList.remove("visible");
}

// ── DOMINIO OBLIGATORIO ────────────────────────────────────────
// Solo se permite iniciar sesión con un correo que termine en @ishopgroup.com
const DOMINIO_PERMITIDO = "@ishopgroup.com";

// ── LOGIN ──────────────────────────────────────────────────────
function iniciarSesionFirebase() {
    const email = document.getElementById("loginEmail").value.trim();
    const pass = document.getElementById("loginPassword").value;
    const errorEl = document.getElementById("loginError");
    const btn = document.getElementById("btnLoginSubmit");

    errorEl.style.display = "none";
    if (!email || !pass) {
        errorEl.textContent = "Ingresa tu correo y contraseña.";
        errorEl.style.display = "block";
        return;
    }
    if (!email.toLowerCase().endsWith(DOMINIO_PERMITIDO)) {
        errorEl.textContent = `Solo se permite iniciar sesión con un correo ${DOMINIO_PERMITIDO}`;
        errorEl.style.display = "block";
        return;
    }

    btn.disabled = true;
    btn.textContent = "Iniciando sesión...";

    auth.signInWithEmailAndPassword(email, pass)
        .catch(err => {
            const mensajes = {
                "auth/invalid-email": "El correo no es válido.",
                "auth/user-disabled": "Esta cuenta fue deshabilitada.",
                "auth/user-not-found": "No existe una cuenta con ese correo.",
                "auth/wrong-password": "Contraseña incorrecta.",
                "auth/invalid-credential": "Correo o contraseña incorrectos.",
                "auth/too-many-requests": "Demasiados intentos. Espera unos minutos e intenta de nuevo."
            };
            errorEl.textContent = mensajes[err.code] || "No se pudo iniciar sesión. Intenta de nuevo.";
            errorEl.style.display = "block";
        })
        .finally(() => {
            btn.disabled = false;
            btn.textContent = "Iniciar sesión";
        });
}

// Enlaza el botón de login por addEventListener (respaldo por si el onclick en línea
// del HTML no se ejecuta por algún motivo) y permite iniciar sesión con Enter.
document.addEventListener("DOMContentLoaded", () => {
    const btnLogin = document.getElementById("btnLoginSubmit");
    if (btnLogin) btnLogin.addEventListener("click", iniciarSesionFirebase);

    ["loginEmail", "loginPassword"].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.addEventListener("keydown", e => { if (e.key === "Enter") iniciarSesionFirebase(); });
    });
});

// ── LOGOUT ─────────────────────────────────────────────────────
function cerrarSesionFirebase() {
    if (!confirm("¿Cerrar sesión?")) return;
    cargaInicialCompleta = false;
    auth.signOut();
}

// ── LIMPIEZA COMPLETA DEL ESTADO LOCAL ─────────────────────────
// Se ejecuta cada vez que se cierra sesión (o antes de cargar los datos de
// un usuario que inicia sesión), para asegurar que NINGÚN dato del usuario
// anterior (en memoria o en localStorage) pueda mezclarse ni subirse por
// error a la cuenta del siguiente usuario que inicie sesión en el mismo
// navegador/computadora.
function limpiarEstadoLocalCompleto() {
    localStorage.removeItem("controlVentasData"); // clave del modelo anterior, ya no se usa
    localStorage.removeItem("datosPorMes");
    localStorage.removeItem("mesSeleccionado");
    localStorage.removeItem("bitacorasData");
    localStorage.removeItem("recordatoriosData");
    localStorage.removeItem("clinicasData");
    localStorage.removeItem("ventasCalendario");
    localStorage.removeItem("metasSOS");    // clave del modelo anterior, ya no se usa
    localStorage.removeItem("metasTienda"); // clave del modelo anterior, ya no se usa
    localStorage.removeItem("horarioData");
    localStorage.removeItem("horarioOcultos");
    localStorage.removeItem("horarioPresets");

    if (typeof mesISOActual === "function") mesSeleccionado = mesISOActual();
    if (typeof nuevoMesData === "function") {
        datosPorMes = {};
        datosPorMes[mesSeleccionado] = nuevoMesData();
        appData = datosPorMes[mesSeleccionado].appData;
        METAS_SOS = datosPorMes[mesSeleccionado].metasSOS;
        METAS_TIENDA = datosPorMes[mesSeleccionado].metasTienda;
        // horarioData/horarioOcultos viven dentro del bloque del mes (ver script.js), no
        // como listas planas: se re-enlazan aquí para que apunten al mes recién creado.
        if (typeof horarioData !== "undefined") horarioData = datosPorMes[mesSeleccionado].horarioData;
        if (typeof horarioOcultos !== "undefined") horarioOcultos = datosPorMes[mesSeleccionado].horarioOcultos;
        if (typeof horarioPersonasExtra !== "undefined") horarioPersonasExtra = datosPorMes[mesSeleccionado].horarioPersonasExtra;
    }
    if (typeof bitacorasData !== "undefined") bitacorasData = [];
    if (typeof recordatoriosData !== "undefined") recordatoriosData = [];
    if (typeof clinicasData !== "undefined") {
        clinicasData = [];
        if (typeof asegurarClinicaInterna === "function") asegurarClinicaInterna();
    }
    if (typeof ventasCalendario !== "undefined") ventasCalendario = [];
    // Los accesos rápidos del Horario (ej. "Horario normal", "10:00 am – 7:00 pm") vuelven
    // a los valores de fábrica al cerrar sesión, igual que el resto del estado local.
    if (typeof HORARIO_PRESETS_DEFAULT !== "undefined") horarioPresets = HORARIO_PRESETS_DEFAULT.map(p => ({ ...p }));
}

// ── ESTADO DE AUTENTICACIÓN ────────────────────────────────────
auth.onAuthStateChanged(user => {
    // Al cambiar de usuario no se guarda nada hasta terminar de cargar sus propios datos.
    cargaInicialCompleta = false;
    clearTimeout(timeoutGuardadoNube);

    // Si había una sesión abierta y se cerró (o entró otro usuario, por ejemplo desde otra
    // pestaña), se borra lo local y se recarga la página. Así no queda nada de la cuenta
    // anterior en pantalla ni en los formularios, que se podría guardar en la cuenta nueva.
    if (usuarioActualUID && (!user || user.uid !== usuarioActualUID)) {
        usuarioActualUID = null;
        limpiarEstadoLocalCompleto();
        document.body.style.visibility = "hidden";
        window.location.reload();
        return;
    }

    const overlay = document.getElementById("loginOverlay");
    const btnCerrarSesion = document.getElementById("btnCerrarSesion");

    if (user) {
        usuarioActualUID = user.uid;
        overlay.classList.remove("visible");
        if (btnCerrarSesion) btnCerrarSesion.style.display = "flex";
        mostrarNombreTienda(user.email);
        // Por seguridad, se limpia cualquier residuo local/en memoria de una sesión
        // anterior ANTES de cargar los datos del usuario que acaba de iniciar sesión,
        // así nunca se sube ni se mezcla información de una cuenta con otra.
        if (typeof limpiarEstadoLocalCompleto === "function") limpiarEstadoLocalCompleto();
        cargarDatosDesdeNube(user.uid);
    } else {
        usuarioActualUID = null;
        ocultarPantallaCarga();
        if (typeof limpiarEstadoLocalCompleto === "function") limpiarEstadoLocalCompleto();
        overlay.classList.add("visible");
        if (btnCerrarSesion) btnCerrarSesion.style.display = "none";
        const elTienda = document.getElementById("nombreTiendaNav");
        if (elTienda) elTienda.textContent = "";
        ocultarIndicadorSync();
    }
});

// Muestra el nombre de la tienda junto al título "Control de Ventas" en la navbar,
// según el correo que inició sesión (usa TIENDAS_POR_CORREO de firebase-config.js)
function mostrarNombreTienda(email) {
    const elTienda = document.getElementById("nombreTiendaNav");
    if (!elTienda) return;
    const nombre = (typeof TIENDAS_POR_CORREO !== "undefined") ? TIENDAS_POR_CORREO[(email || "").toLowerCase()] : null;
    elTienda.textContent = nombre || "";
}

// ── CARGA DE DATOS DEL USUARIO DESDE FIRESTORE ─────────────────
function cargarDatosDesdeNube(uid) {
    cargaInicialCompleta = false;
    mostrarPantallaCarga("cargando");
    // source: "server" obliga a leer de la nube. Sin internet falla (y se muestra "Reintentar")
    // en vez de responder con una copia local vacía que parecería una cuenta nueva.
    db.collection("usuarios").doc(uid).get({ source: "server" }).then(docSnap => {
        if (usuarioActualUID !== uid) return; // ya se cerró sesión o entró otro usuario
        if (docSnap.exists) {
            const d = docSnap.data();
            if (d.datosPorMes) {
                // Modelo nuevo: datos organizados por mes (datosPorMes["YYYY-MM"])
                datosPorMes = d.datosPorMes;
                mesSeleccionado = d.mesSeleccionado || (typeof mesISOActual === "function" ? mesISOActual() : mesSeleccionado);
                if (!datosPorMes[mesSeleccionado] && typeof nuevoMesData === "function") datosPorMes[mesSeleccionado] = nuevoMesData();
                if (typeof normalizarMesData === "function") normalizarMesData(datosPorMes[mesSeleccionado]);
                appData = datosPorMes[mesSeleccionado].appData;
                METAS_SOS = datosPorMes[mesSeleccionado].metasSOS;
                METAS_TIENDA = datosPorMes[mesSeleccionado].metasTienda;
                // horarioData/horarioOcultos ahora viven dentro de cada bloque mensual (ver
                // script.js): se re-enlazan al mes recién cargado en vez de usar campos planos,
                // para que un turno de un mes no se mezcle con otro mes que reutilice la misma clave.
                if (typeof horarioData !== "undefined") horarioData = datosPorMes[mesSeleccionado].horarioData;
                if (typeof horarioOcultos !== "undefined") horarioOcultos = datosPorMes[mesSeleccionado].horarioOcultos;
                if (typeof horarioPersonasExtra !== "undefined") horarioPersonasExtra = datosPorMes[mesSeleccionado].horarioPersonasExtra;
                localStorage.setItem("datosPorMes", JSON.stringify(datosPorMes));
                localStorage.setItem("mesSeleccionado", mesSeleccionado);
            } else if (d.appData || d.metasSOS || d.metasTienda) {
                // Cuenta que había sincronizado con el modelo anterior (un solo mes global,
                // sin datosPorMes): se migra ese documento al mes actualmente seleccionado,
                // igual que se hace con los datos que hubiera guardados en el navegador.
                const mesDestino = mesSeleccionado;
                const base = typeof nuevoMesData === "function" ? nuevoMesData() : null;
                datosPorMes = {};
                datosPorMes[mesDestino] = {
                    appData: {
                        inicio: (d.appData && d.appData.inicio) || (base && base.appData.inicio),
                        asesores: (d.appData && d.appData.asesores) || (base && base.appData.asesores)
                    },
                    metasSOS: d.metasSOS || (typeof METAS_SOS_DEFAULT !== "undefined" ? { ...METAS_SOS_DEFAULT } : {}),
                    metasTienda: d.metasTienda || (typeof clonarMetasTiendaDefault === "function" ? clonarMetasTiendaDefault() : {})
                };
                if (d.appData && d.appData.bitacoras && !d.bitacorasData) {
                    bitacorasData = d.appData.bitacoras;
                }
                // Modelo anterior también guardaba horarioData/horarioOcultos como campos
                // planos (un solo horario global): se migran al mes de destino igual que
                // appData/metasSOS/metasTienda.
                if (d.horarioData)    datosPorMes[mesDestino].horarioData = d.horarioData;
                if (d.horarioOcultos) datosPorMes[mesDestino].horarioOcultos = d.horarioOcultos;
                if (typeof normalizarMesData === "function") normalizarMesData(datosPorMes[mesDestino]);
                appData = datosPorMes[mesDestino].appData;
                METAS_SOS = datosPorMes[mesDestino].metasSOS;
                METAS_TIENDA = datosPorMes[mesDestino].metasTienda;
                if (typeof horarioData !== "undefined") horarioData = datosPorMes[mesDestino].horarioData;
                if (typeof horarioOcultos !== "undefined") horarioOcultos = datosPorMes[mesDestino].horarioOcultos;
                if (typeof horarioPersonasExtra !== "undefined") horarioPersonasExtra = datosPorMes[mesDestino].horarioPersonasExtra;
                localStorage.setItem("datosPorMes", JSON.stringify(datosPorMes));
                localStorage.setItem("mesSeleccionado", mesSeleccionado);
            }
            if (d.bitacorasData)     { bitacorasData = d.bitacorasData; localStorage.setItem("bitacorasData", JSON.stringify(bitacorasData)); }
            if (d.recordatoriosData) { recordatoriosData = d.recordatoriosData; localStorage.setItem("recordatoriosData", JSON.stringify(recordatoriosData)); }
            if (d.clinicasData)      { clinicasData = d.clinicasData; localStorage.setItem("clinicasData", JSON.stringify(clinicasData)); }
            if (d.ventasCalendario)  { ventasCalendario = d.ventasCalendario; localStorage.setItem("ventasCalendario", JSON.stringify(ventasCalendario)); }
            // Accesos rápidos del Horario (ej. "Horario normal", "10:00 am – 7:00 pm"): se
            // restauran igual que el resto del estado global no ligado a un mes en particular.
            if (d.horarioPresets)    { horarioPresets = d.horarioPresets; localStorage.setItem("horarioPresets", JSON.stringify(horarioPresets)); }

            // Los datos ya están completos en memoria: desde aquí es seguro guardar.
            cargaInicialCompleta = true;
            ocultarPantallaCarga();
            reRenderizarTodo();
            mostrarAlerta("Datos cargados desde la nube.", "success");
            actualizarIndicadorSync("guardado");
        } else {
            // Usuario nuevo: aún no tiene datos en la nube, se sube lo que haya localmente (o valores vacíos)
            cargaInicialCompleta = true;
            ocultarPantallaCarga();
            // Se pinta la app vacía para no dejar a la vista datos de una sesión anterior.
            reRenderizarTodo();
            guardarNubeInmediato();
        }
    }).catch(err => {
        console.error("Error cargando datos de Firebase:", err);
        if (usuarioActualUID !== uid) return;
        // Los datos sí cargaron y lo que falló fue pintar la pantalla: no hace falta bloquear.
        if (cargaInicialCompleta) {
            mostrarAlerta("Tus datos cargaron, pero algo no se mostró bien. Recarga la página.", "warning");
            return;
        }
        // IMPORTANTE: cargaInicialCompleta se queda en false. En este punto la memoria está
        // vacía, y permitir guardar borraría en la nube todos los meses del usuario.
        actualizarIndicadorSync("error");
        mostrarPantallaCarga("error");
    });
}

// Vuelve a pintar toda la interfaz después de cargar datos nuevos desde la nube
function reRenderizarTodo() {
    if (typeof cargarMetaTiendaEnInputs === "function") cargarMetaTiendaEnInputs();
    // Vuelve a llenar los inputs de "Plan SOS" y "Metas del Plan SOS" con los datos recién
    // cargados desde la nube. Sin esto, esos campos se quedaban vacíos tras iniciar sesión
    // (aunque sí hubiera datos guardados), con el riesgo de que "Guardar Datos de Inicio"
    // sobrescribiera Conversión y Ticket Promedio con 0 sin que el usuario lo notara.
    if (typeof cargarDatosInicioEnInputs === "function") cargarDatosInicioEnInputs();
    if (typeof cargarMetasSOSEnInputs === "function") cargarMetasSOSEnInputs();
    if (typeof renderTodo === "function") renderTodo();
    if (typeof renderSelectAsesor === "function") renderSelectAsesor();
    if (typeof renderRecordatorios === "function") renderRecordatorios();
    if (typeof renderClinicas === "function") renderClinicas();
    if (typeof renderCalendario === "function") renderCalendario();
    if (typeof renderListaPendiente === "function") { renderListaPendiente("garex"); renderListaPendiente("insurama"); }
    if (typeof actualizarCumplimientoAsesorVisual === "function") actualizarCumplimientoAsesorVisual();
    if (typeof renderHorario === "function") renderHorario();
    // Refleja en el selector de mes del encabezado cuál mes quedó cargado desde la nube
    if (typeof actualizarSelectorMes === "function") actualizarSelectorMes();
}

// ── GUARDADO EN FIRESTORE ──────────────────────────────────────
// Se llama automáticamente cada vez que se guarda algo en localStorage (ver script.js).
// Usa un pequeño debounce para no escribir en Firestore en cada tecla, sino
// agrupar varios cambios seguidos en un solo guardado.
function programarGuardadoNube() {
    if (!usuarioActualUID || !cargaInicialCompleta) return;
    actualizarIndicadorSync("pendiente");
    clearTimeout(timeoutGuardadoNube);
    timeoutGuardadoNube = setTimeout(guardarNubeInmediato, 900);
}

function guardarNubeInmediato() {
    // Nunca subir nada si los datos de la nube no se han cargado (ver cargarDatosDesdeNube).
    if (!usuarioActualUID || !cargaInicialCompleta) return;
    actualizarIndicadorSync("guardando");
    // datosPorMes ya contiene, para el mes seleccionado, exactamente lo mismo que appData/
    // METAS_SOS/METAS_TIENDA (son la misma referencia en memoria), así que basta con subir
    // datosPorMes completo — incluye el histórico de todos los meses, no solo el actual.
    const datos = {
        datosPorMes: typeof datosPorMes !== "undefined" ? datosPorMes : null,
        mesSeleccionado: typeof mesSeleccionado !== "undefined" ? mesSeleccionado : null,
        bitacorasData: typeof bitacorasData !== "undefined" ? bitacorasData : null,
        recordatoriosData: typeof recordatoriosData !== "undefined" ? recordatoriosData : null,
        clinicasData: typeof clinicasData !== "undefined" ? clinicasData : null,
        ventasCalendario: typeof ventasCalendario !== "undefined" ? ventasCalendario : null,
        // Accesos rápidos del Horario (ej. "Horario normal", "10:00 am – 7:00 pm"): son
        // globales (no dependen del mes), igual que bitácoras/recordatorios/clínicas.
        horarioPresets: typeof horarioPresets !== "undefined" ? horarioPresets : null,
        // horarioData/horarioOcultos ya NO se suben aparte: viven dentro de cada bloque
        // mensual (datosPorMes[mes].horarioData / .horarioOcultos), así que ya están
        // incluidos en "datosPorMes" de arriba.
        actualizadoEn: firebase.firestore.FieldValue.serverTimestamp()
    };
    // IMPORTANTE: se guarda SIN "merge" a propósito. Como "datos" ya incluye
    // siempre el estado completo y actual (asesores, metas, recordatorios, etc.),
    // usar merge:true haría que Firestore fusione los objetos anidados (como la
    // lista de asesores) en vez de reemplazarlos, y los asesores eliminados
    // localmente "resucitarían" al recargar la página. Un guardado completo
    // garantiza que la nube siempre refleje exactamente lo que hay en pantalla.
    db.collection("usuarios").doc(usuarioActualUID).set(datos)
        .then(() => actualizarIndicadorSync("guardado"))
        .catch(err => {
            console.error("Error guardando en Firebase:", err);
            actualizarIndicadorSync("error");
        });
}
