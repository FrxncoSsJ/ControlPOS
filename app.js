// =============================================================================
// ControlPOS & Inventario (Barras + QR) v2 - Aplicación Principal (ES Modules)
// Stack: Firebase Modular SDK v10+ (Cloud Firestore + Auth Persistente),
//        html5-qrcode, qrcode.js, Chart.js, Web Audio API, PWA Offline-First
// =============================================================================

import { initializeApp, getApps } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  doc,
  getDoc,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  runTransaction,
  writeBatch,
  increment,
  arrayUnion,
  arrayRemove,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import {
  getAuth,
  setPersistence,
  browserLocalPersistence,
  browserSessionPersistence,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";

// =============================================================================
// 1. CONFIGURACIÓN DE FIREBASE
// =============================================================================
const firebaseConfig = {
  apiKey: "AIzaSyDRzWhHG-TtGneYhkIZnJnP5x0i840pilE",
  authDomain: "libreria1cn.firebaseapp.com",
  projectId: "libreria1cn",
  storageBucket: "libreria1cn.firebasestorage.app",
  messagingSenderId: "536523604916",
  appId: "1:536523604916:web:143d65308566a27f4fa8e1",
  measurementId: "G-JJRMNPCSVL",
};

// =============================================================================
// 2. INICIALIZACIÓN DE FIREBASE CON PERSISTENCIA OFFLINE (IndexedDB)
// =============================================================================
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);

// Mantener la sesión persistente por defecto en dispositivos móviles/PWA
setPersistence(auth, browserLocalPersistence).catch(() => {});

let db;
try {
  db = initializeFirestore(app, {
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager(),
    }),
  });
} catch (err) {
  console.warn("Fallback a Firestore estándar (IndexedDB no disponible):", err);
  db = getFirestore(app);
}

// Instancia secundaria para que el Admin cree nuevos usuarios sin cerrar su sesión
function getSecondaryAuth() {
  const existing = getApps().find((a) => a.name === "UserCreator");
  const secondaryApp = existing || initializeApp(firebaseConfig, "UserCreator");
  return getAuth(secondaryApp);
}

// =============================================================================
// 3. ESTADO GLOBAL DE LA APLICACIÓN
// =============================================================================
const state = {
  activeTab: "escaner",
  deviceName: localStorage.getItem("controlpos_device") || "Caja 1",
  beepEnabled: localStorage.getItem("controlpos_beep") !== "false",
  autoCartMode: localStorage.getItem("controlpos_autocart") === "true",

  // Sesión y perfil de usuario
  user: null,
  userProfile: null, // { uid, nombre, email, rol, activo, dispositivoDefault }
  teamUsers: [],

  // Datos sincronizados en tiempo real desde Firestore
  productsMap: new Map(),
  aliasToMainMap: new Map(), // codigoAlternativo -> codigoPrincipal
  productsList: [],
  lastProductTemplate: (() => {
    try { return JSON.parse(localStorage.getItem("controlpos_last_prod_tpl") || "null"); } catch (_) { return null; }
  })(),
  servicesList: [],
  dailyCaja: null, // { fondoInicial, efectivoContado, arqueoCerrado, nota }
  financeConfig: { gastosFijosMeta: 0, margenAlertaPct: 15 },
  monthMovements: [],
  dailyMovements: [],
  todayMovements: [],
  last30DaysMovements: [],
  velocity30dMap: new Map(), // codigo -> { unidades, monto, ultimaFecha }
  healthTab: "dormant", // 'dormant' | 'margin'

  // Carrito multi-producto
  cart: [], // [{ codigo, nombre, cantidad, precioUnitario, esServicio }]
  cartChannel: "B2C", // 'B2C' | 'B2B'
  cartPayMethod: "EFECTIVO", // 'EFECTIVO' | 'TARJETA' | 'TRANSFERENCIA'
  movPayMethod: "EFECTIVO",

  // Filtros y selecciones
  selectedMonth: getLocalMonthStr(),
  selectedDate: getLocalDateStr(),
  selectedProductCode: null,
  chartMode: "daily",
  financeChart: null,

  // Estado del escáner Turbo HD (BarcodeDetector Nativo / ZXing-C++ WASM + Zoom)
  barcodeDetector: null,
  barcodeEngineLabel: "",
  mediaStream: null,
  videoTrack: null,
  scanLoopTimer: null,
  scanCanvas: null,
  scannerRunning: false,
  availableCameras: [],
  currentCameraIndex: 0,
  currentZoom: Number(localStorage.getItem("controlpos_zoom")) || 1,
  digitalZoomScale: 1,
  hwZoomRange: null, // { min, max, step }
  torchOn: false,
  lastScanCode: "",
  lastScanTime: 0,

  // Desuscripciones de onSnapshot
  unsubProducts: null,
  unsubServices: null,
  unsubCaja: null,
  unsubFinConfig: null,
  unsubLast30: null,
  unsubMonth: null,
  unsubDaily: null,
  unsubToday: null,
  unsubTeam: null,

  // Referencia para QR y modal de movimiento individual
  currentQrProduct: null,
  saleChannel: "B2C",
};

// =============================================================================
// 4. UTILIDADES (CLP, FECHA LOCAL CHILE, BEEP, TOAST, SEGURIDAD HTML)
// =============================================================================
const clpFormatter = new Intl.NumberFormat("es-CL", {
  style: "currency",
  currency: "CLP",
  maximumFractionDigits: 0,
});

function formatCLP(value) {
  return clpFormatter.format(Math.round(Number(value) || 0));
}

function getLocalDateStr(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getLocalMonthStr(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function formatTimeFromTimestamp(ts) {
  if (!ts) return "Pendiente";
  const d = typeof ts.toDate === "function" ? ts.toDate() : new Date(ts);
  if (Number.isNaN(d.getTime())) return "--:--";
  return d.toLocaleTimeString("es-CL", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function timestampToMillis(ts) {
  if (!ts) return Date.now();
  if (typeof ts.toMillis === "function") return ts.toMillis();
  if (ts.seconds) return ts.seconds * 1000;
  return new Date(ts).getTime() || 0;
}

function sanitizeCode(raw) {
  let clean = String(raw || "").trim().replace(/\//g, "-").slice(0, 100);
  if (/^\.+$/.test(clean)) clean = "QR-ITEM";
  return clean;
}

function detectCodeType(code, formatName = "") {
  if (formatName) {
    return formatName.toUpperCase().includes("QR") ? "QR" : "BARRAS";
  }
  if (/^QR[-_]/i.test(code)) return "QR";
  if (/^\d{8,14}$/.test(code)) return "BARRAS";
  return "BARRAS";
}

function defaultNameFromEmail(email) {
  if (!email) return "Usuario";
  const base = email.split("@")[0].replace(/[._-]+/g, " ");
  return base.charAt(0).toUpperCase() + base.slice(1, 50);
}

function getCurrentUserName() {
  return (
    state.userProfile?.nombre ||
    defaultNameFromEmail(state.user?.email) ||
    "Usuario"
  ).slice(0, 60);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Sonido Beep de caja con Web Audio API
let audioCtx = null;
function playBeep(type = "success") {
  if (!state.beepEnabled) return;
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    if (!audioCtx) audioCtx = new AudioContextClass();
    if (audioCtx.state === "suspended") audioCtx.resume();

    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain);
    gain.connect(audioCtx.destination);

    if (type === "success") {
      osc.type = "sine";
      osc.frequency.setValueAtTime(1760, audioCtx.currentTime);
      gain.gain.setValueAtTime(0.15, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.11);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.12);
    } else if (type === "checkout") {
      osc.type = "sine";
      osc.frequency.setValueAtTime(1046, audioCtx.currentTime);
      osc.frequency.setValueAtTime(1568, audioCtx.currentTime + 0.08);
      gain.gain.setValueAtTime(0.16, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.22);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.23);
    } else if (type === "new") {
      osc.type = "triangle";
      osc.frequency.setValueAtTime(880, audioCtx.currentTime);
      osc.frequency.setValueAtTime(1320, audioCtx.currentTime + 0.08);
      gain.gain.setValueAtTime(0.15, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.18);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.19);
    } else {
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(300, audioCtx.currentTime);
      gain.gain.setValueAtTime(0.12, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.2);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.21);
    }
  } catch (_) {}
}

function vibrateFeedback(pattern = 100) {
  if ("vibrate" in navigator) {
    try {
      navigator.vibrate(pattern);
    } catch (_) {}
  }
}

function showToast(message, variant = "success") {
  const container = document.getElementById("toast-container");
  const colors = {
    success: "bg-pine-900 text-paper border-teal-600",
    error: "bg-rose-700 text-white border-rose-500",
    info: "bg-stone-800 text-paper border-stone-600",
    warning: "bg-amber-400 text-pine-950 border-amber-500",
  };
  const toast = document.createElement("div");
  toast.className = `pointer-events-auto px-4 py-3 rounded-2xl border shadow-lg text-xs sm:text-sm font-bold animate-slide-up flex items-center justify-between gap-2 ${colors[variant] || colors.info}`;
  toast.innerHTML = `<span>${escapeHtml(message)}</span>`;
  container.appendChild(toast);
  setTimeout(() => {
    toast.classList.add("opacity-0", "transition-opacity", "duration-300");
    setTimeout(() => toast.remove(), 300);
  }, 3200);
}

function setSyncStatus(mode, label) {
  const dot = document.getElementById("sync-dot");
  const text = document.getElementById("sync-text");
  dot.className = "w-2 h-2 rounded-full";
  if (mode === "live") {
    dot.classList.add("bg-emerald-400");
  } else if (mode === "pending") {
    dot.classList.add("bg-amber-400", "animate-pulse");
  } else if (mode === "offline") {
    dot.classList.add("bg-orange-400");
  } else {
    dot.classList.add("bg-rose-500");
  }
  text.textContent = label;
}

const MOVEMENT_META = {
  VENTA_B2C: {
    label: "Venta B2C",
    badge: "bg-teal-50 text-teal-900 border-teal-200",
    sign: "+",
    amountClass: "text-teal-800",
  },
  VENTA_B2B: {
    label: "Venta B2B",
    badge: "bg-amber-50 text-amber-900 border-amber-200",
    sign: "+",
    amountClass: "text-amber-800",
  },
  GASTO_INVENTARIO: {
    label: "Salida Gasto",
    badge: "bg-rose-50 text-rose-800 border-rose-200",
    sign: "-",
    amountClass: "text-rose-700",
  },
  GASTO_OPERATIVO: {
    label: "Gasto Operativo",
    badge: "bg-orange-50 text-orange-900 border-orange-200",
    sign: "-",
    amountClass: "text-rose-700",
  },
  ENTRADA_STOCK: {
    label: "Reposición",
    badge: "bg-sky-50 text-sky-900 border-sky-200",
    sign: "-",
    amountClass: "text-sky-800",
  },
};

// =============================================================================
// 5. AUTENTICACIÓN PERSISTENTE, PERFIL Y GESTIÓN DE EQUIPO (ADMIN)
// =============================================================================
function showAuthGate(errorMessage = "") {
  document.getElementById("splash-screen").classList.add("hidden");
  document.getElementById("app-shell").classList.add("hidden");
  document.getElementById("auth-screen").classList.remove("hidden");
  const errBox = document.getElementById("login-error-box");
  if (errorMessage) {
    errBox.textContent = errorMessage;
    errBox.classList.remove("hidden");
  } else {
    errBox.classList.add("hidden");
  }
}

function showAppShell() {
  document.getElementById("splash-screen").classList.add("hidden");
  document.getElementById("auth-screen").classList.add("hidden");
  document.getElementById("app-shell").classList.remove("hidden");
}

function stopAllListeners() {
  if (state.unsubProducts) { state.unsubProducts(); state.unsubProducts = null; }
  if (state.unsubServices) { state.unsubServices(); state.unsubServices = null; }
  if (state.unsubCaja) { state.unsubCaja(); state.unsubCaja = null; }
  if (state.unsubFinConfig) { state.unsubFinConfig(); state.unsubFinConfig = null; }
  if (state.unsubLast30) { state.unsubLast30(); state.unsubLast30 = null; }
  if (state.unsubMonth) { state.unsubMonth(); state.unsubMonth = null; }
  if (state.unsubDaily) { state.unsubDaily(); state.unsubDaily = null; }
  if (state.unsubToday) { state.unsubToday(); state.unsubToday = null; }
  if (state.unsubTeam) { state.unsubTeam(); state.unsubTeam = null; }
}

function mapAuthError(err) {
  const code = err?.code || "";
  if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found") {
    return "Correo o contraseña incorrectos. Verifica tus datos.";
  }
  if (code === "auth/too-many-requests") {
    return "Demasiados intentos fallidos. Espera un momento y reintenta.";
  }
  if (code === "auth/email-already-in-use") {
    return "Ese correo ya tiene una cuenta registrada en Firebase.";
  }
  if (code === "auth/weak-password") {
    return "La contraseña debe tener al menos 6 caracteres.";
  }
  if (code === "auth/network-request-failed") {
    return "Sin conexión a internet para validar las credenciales.";
  }
  return err?.message || "No se pudo completar la autenticación.";
}

async function ensureUserProfile(user) {
  const userRef = doc(db, "usuarios", user.uid);
  const sysRef = doc(db, "config", "sistema");

  try {
    const userSnap = await getDoc(userRef);
    if (userSnap.exists()) {
      return { id: userSnap.id, ...userSnap.data() };
    }

    // Si no existe perfil aún, comprobar si es el primer usuario (bootstrap Admin)
    const sysSnap = await getDoc(sysRef);
    if (!sysSnap.exists()) {
      const profile = {
        uid: user.uid,
        nombre: defaultNameFromEmail(user.email),
        email: (user.email || "").toLowerCase(),
        rol: "ADMIN",
        activo: true,
        dispositivoDefault: state.deviceName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      const batch = writeBatch(db);
      batch.set(sysRef, {
        adminUid: user.uid,
        initializedAt: serverTimestamp(),
      });
      batch.set(userRef, profile);
      await batch.commit();
      showToast("¡Bienvenido! Tu cuenta quedó configurada como Administrador.");
      return profile;
    }

    // Si ya existe sistema y este usuario fue creado en consola manualmente sin doc `usuarios`:
    // Si coincide con adminUid, restaurar; si no, permitir acceso básico como cajero hasta que Admin lo edite
    if (sysSnap.data()?.adminUid === user.uid) {
      const adminProfile = {
        uid: user.uid,
        nombre: defaultNameFromEmail(user.email),
        email: (user.email || "").toLowerCase(),
        rol: "ADMIN",
        activo: true,
        dispositivoDefault: state.deviceName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await setDoc(userRef, adminProfile);
      return adminProfile;
    }

    return {
      uid: user.uid,
      nombre: defaultNameFromEmail(user.email),
      email: (user.email || "").toLowerCase(),
      rol: "CAJERO",
      activo: false,
      unauthorized: true,
      dispositivoDefault: state.deviceName,
    };
  } catch (err) {
    console.warn("Perfil de usuario desde fallback:", err);
    return {
      uid: user.uid,
      nombre: defaultNameFromEmail(user.email),
      email: (user.email || "").toLowerCase(),
      rol: "ADMIN",
      activo: true,
      dispositivoDefault: state.deviceName,
    };
  }
}

function updateUserProfileUI() {
  const name = getCurrentUserName();
  const role = state.userProfile?.rol || "CAJERO";
  const initial = name.charAt(0).toUpperCase() || "U";

  document.getElementById("header-user-avatar").textContent = initial;
  document.getElementById("header-user-name").textContent = name;
  document.getElementById("profile-email-display").textContent = state.user?.email || "";
  document.getElementById("profile-name-input").value = name;

  const badge = document.getElementById("profile-role-badge");
  badge.textContent = role;
  badge.className = `px-2.5 py-1 rounded-full text-[11px] font-black ${
    role === "ADMIN"
      ? "bg-amber-100 text-amber-900"
      : role === "BODEGA"
      ? "bg-sky-100 text-sky-900"
      : "bg-teal-100 text-teal-900"
  }`;

  const adminSection = document.getElementById("admin-team-section");
  if (role === "ADMIN") {
    adminSection.classList.remove("hidden");
    subscribeTeamUsers();
  } else {
    adminSection.classList.add("hidden");
    if (state.unsubTeam) {
      state.unsubTeam();
      state.unsubTeam = null;
    }
  }
}

function subscribeTeamUsers() {
  if (state.unsubTeam) return;
  state.unsubTeam = onSnapshot(
    collection(db, "usuarios"),
    (snapshot) => {
      const list = [];
      snapshot.forEach((docSnap) => list.push({ id: docSnap.id, ...docSnap.data() }));
      list.sort((a, b) => (a.nombre || "").localeCompare(b.nombre || "", "es-CL"));
      state.teamUsers = list;
      renderTeamUsersList();
    },
    (err) => console.warn("Error leyendo equipo:", err)
  );
}

function renderTeamUsersList() {
  const container = document.getElementById("team-users-list");
  if (state.teamUsers.length === 0) {
    container.innerHTML = `<p class="p-4 text-center text-xs text-stone-400">Aún no hay otros usuarios registrados.</p>`;
    return;
  }

  container.innerHTML = state.teamUsers
    .map((u) => {
      const isSelf = u.uid === state.user?.uid;
      const isActive = u.activo !== false;
      return `
        <div class="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${isActive ? "" : "bg-stone-50 opacity-75"}">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <p class="font-extrabold text-sm text-stone-900 truncate">${escapeHtml(u.nombre || "Sin nombre")}</p>
              ${isSelf ? `<span class="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[10px] font-bold">Tú</span>` : ""}
              ${!isActive ? `<span class="px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 text-[10px] font-bold">Pausado</span>` : ""}
            </div>
            <p class="text-xs text-stone-500 truncate">${escapeHtml(u.email)} · ${escapeHtml(u.dispositivoDefault || "Caja 1")}</p>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <select data-user-role="${escapeHtml(u.uid)}" ${isSelf ? "disabled" : ""}
              class="text-xs font-bold bg-paper border border-stone-300 rounded-lg px-2 py-1 outline-none ${isSelf ? "opacity-60 cursor-not-allowed" : ""}">
              <option value="ADMIN" ${u.rol === "ADMIN" ? "selected" : ""}>Admin</option>
              <option value="CAJERO" ${u.rol === "CAJERO" ? "selected" : ""}>Cajero</option>
              <option value="BODEGA" ${u.rol === "BODEGA" ? "selected" : ""}>Bodega</option>
            </select>
            ${
              isSelf
                ? ""
                : `<button type="button" data-toggle-user="${escapeHtml(u.uid)}" data-next-active="${isActive ? "false" : "true"}"
                    class="px-2.5 py-1 rounded-lg text-xs font-bold border transition ${
                      isActive
                        ? "bg-rose-50 hover:bg-rose-100 text-rose-700 border-rose-200"
                        : "bg-teal-50 hover:bg-teal-100 text-teal-800 border-teal-200"
                    }">
                    ${isActive ? "Pausar" : "Activar"}
                  </button>`
            }
          </div>
        </div>`;
    })
    .join("");
}

async function handleLoginGateSubmit(e) {
  e.preventDefault();
  const email = document.getElementById("login-email").value.trim();
  const password = document.getElementById("login-password").value;
  const remember = document.getElementById("login-remember").checked;
  const chosenDevice = document.getElementById("login-device").value;
  const submitBtn = document.getElementById("btn-login-submit");
  const errBox = document.getElementById("login-error-box");

  errBox.classList.add("hidden");
  submitBtn.disabled = true;
  submitBtn.textContent = "Ingresando...";

  try {
    state.deviceName = chosenDevice;
    localStorage.setItem("controlpos_device", chosenDevice);
    syncDeviceSelectorUI();

    await setPersistence(
      auth,
      remember ? browserLocalPersistence : browserSessionPersistence
    );
    await signInWithEmailAndPassword(auth, email, password);
    document.getElementById("login-password").value = "";
  } catch (err) {
    errBox.textContent = mapAuthError(err);
    errBox.classList.remove("hidden");
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = "Ingresar al Sistema";
  }
}

async function handleCreateTeamUser(e) {
  e.preventDefault();
  if (state.userProfile?.rol !== "ADMIN") {
    showToast("Solo el Administrador puede crear usuarios.", "warning");
    return;
  }

  const nombre = document.getElementById("new-user-name").value.trim();
  const email = document.getElementById("new-user-email").value.trim().toLowerCase();
  const password = document.getElementById("new-user-password").value;
  const rol = document.getElementById("new-user-role").value;
  const dispositivoDefault = document.getElementById("new-user-device").value;
  const btn = document.getElementById("btn-create-user-submit");

  if (!nombre || !email || password.length < 6) {
    showToast("Completa nombre, correo y contraseña de al menos 6 caracteres.", "warning");
    return;
  }

  btn.disabled = true;
  btn.textContent = "Creando cuenta...";

  try {
    // 1) Crear cuenta en Firebase Auth usando app secundaria (no cierra la sesión del Admin)
    const secondaryAuth = getSecondaryAuth();
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    const newUid = cred.user.uid;
    await signOut(secondaryAuth);

    // 2) Guardar perfil y rol en Firestore usando la sesión Admin principal
    await setDoc(doc(db, "usuarios", newUid), {
      uid: newUid,
      nombre,
      email,
      rol,
      activo: true,
      dispositivoDefault,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    e.target.reset();
    playBeep("success");
    showToast(`Usuario "${nombre}" creado. Ya puede iniciar sesión en su celular.`);
  } catch (err) {
    showToast(mapAuthError(err), "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "+ Crear Cuenta de Usuario";
  }
}

async function handleUpdateOwnProfile(e) {
  e.preventDefault();
  if (!state.user) return;
  const newName = document.getElementById("profile-name-input").value.trim();
  if (!newName) return;

  try {
    await updateDoc(doc(db, "usuarios", state.user.uid), {
      nombre: newName,
      updatedAt: serverTimestamp(),
    });
    state.userProfile = { ...(state.userProfile || {}), nombre: newName };
    updateUserProfileUI();
    showToast("Nombre de usuario actualizado.");
  } catch (err) {
    handleFirestoreError("perfil", err);
  }
}

function initAuthObserver() {
  onAuthStateChanged(auth, async (user) => {
    if (!user) {
      state.user = null;
      state.userProfile = null;
      stopAllListeners();
      if (state.scannerRunning) await stopScanner();
      showAuthGate();
      return;
    }

    state.user = user;
    const profile = await ensureUserProfile(user);

    if (profile.activo === false) {
      await signOut(auth);
      showAuthGate(
        profile.unauthorized
          ? "Esta cuenta no está autorizada en el equipo. Pide al Administrador que te cree desde 'Cuenta & Equipo'."
          : "Tu cuenta se encuentra pausada por el Administrador."
      );
      return;
    }

    state.userProfile = profile;
    if (!localStorage.getItem("controlpos_device") && profile.dispositivoDefault) {
      state.deviceName = profile.dispositivoDefault;
      localStorage.setItem("controlpos_device", state.deviceName);
      syncDeviceSelectorUI();
    }

    updateUserProfileUI();
    showAppShell();
    startRealtimeListeners();
    if (!navigator.onLine) {
      setSyncStatus("offline", "Offline");
    }
  });
}

// =============================================================================
// 6. ESCUCHAS EN TIEMPO REAL (onSnapshot) DE FIRESTORE
// =============================================================================
function handleFirestoreError(context, err) {
  console.error(`Error Firestore (${context}):`, err);
  if (err?.code === "permission-denied") {
    setSyncStatus("error", "Sin permiso");
    showToast(
      "Permiso denegado en Firestore. Verifica haber publicado las nuevas firestore.rules.",
      "warning"
    );
  } else if (!navigator.onLine) {
    setSyncStatus("offline", "Offline");
  } else {
    setSyncStatus("error", "Error sync");
    showToast(`Error (${context}): ${err.message}`, "error");
  }
}

function updateSnapshotSyncBadge(snapshot) {
  if (!navigator.onLine) {
    setSyncStatus("offline", "Offline");
  } else if (snapshot.metadata.hasPendingWrites) {
    setSyncStatus("pending", "Sincronizando");
  } else if (snapshot.metadata.fromCache) {
    setSyncStatus("pending", "Caché local");
  } else {
    setSyncStatus("live", "En vivo");
  }
}

function startRealtimeListeners() {
  if (!state.user) return;

  if (state.unsubProducts) state.unsubProducts();
  state.unsubProducts = onSnapshot(
    collection(db, "productos"),
    { includeMetadataChanges: true },
    (snapshot) => {
      updateSnapshotSyncBadge(snapshot);
      state.productsMap.clear();
      state.aliasToMainMap.clear();
      const list = [];
      snapshot.forEach((docSnap) => {
        const data = { id: docSnap.id, ...docSnap.data() };
        state.productsMap.set(docSnap.id, data);
        if (Array.isArray(data.codigosAlternativos)) {
          data.codigosAlternativos.forEach((alt) => {
            const cleanAlt = sanitizeCode(alt);
            if (cleanAlt && cleanAlt !== docSnap.id) {
              state.aliasToMainMap.set(cleanAlt, docSnap.id);
            }
          });
        }
        list.push(data);
      });
      list.sort((a, b) => (a.nombre || "").localeCompare(b.nombre || "", "es-CL"));
      state.productsList = list;

      renderInventory();
      if (state.selectedProductCode && state.productsMap.has(state.selectedProductCode)) {
        renderScannedProductCard(state.productsMap.get(state.selectedProductCode));
      }
      // Si el modal de edición está abierto en este producto, refrescar sus códigos vinculados
      if (
        !document.getElementById("modal-producto").classList.contains("hidden") &&
        document.getElementById("prod-is-edit").value === "true"
      ) {
        const editingCode = document.getElementById("prod-codigo").value;
        if (state.productsMap.has(editingCode)) {
          renderProductAliasesList(state.productsMap.get(editingCode));
        }
      }
      renderCart();
      renderFinances();
    },
    (err) => handleFirestoreError("productos", err)
  );

  subscribeServices();
  subscribeFinanceConfig();
  subscribeLast30DaysSales();
  subscribeMonthMovements(state.selectedMonth);
  subscribeDailyMovements(state.selectedDate);
  subscribeDailyCaja(state.selectedDate);
  subscribeTodayMovements();
}

function subscribeFinanceConfig() {
  if (!state.user) return;
  if (state.unsubFinConfig) state.unsubFinConfig();

  state.unsubFinConfig = onSnapshot(
    doc(db, "config", "finanzas"),
    (docSnap) => {
      if (docSnap.exists()) {
        const d = docSnap.data();
        state.financeConfig = {
          gastosFijosMeta: Number(d.gastosFijosMeta) || 0,
          margenAlertaPct: Number(d.margenAlertaPct) || 15,
        };
      } else {
        state.financeConfig = { gastosFijosMeta: 0, margenAlertaPct: 15 };
      }
      const metaInput = document.getElementById("pe-meta-input");
      if (metaInput && document.activeElement !== metaInput) {
        metaInput.value = state.financeConfig.gastosFijosMeta || "";
      }
      renderFinances();
      renderInventory();
    },
    (err) => console.warn("Config finanzas:", err)
  );
}

function subscribeLast30DaysSales() {
  if (!state.user) return;
  if (state.unsubLast30) state.unsubLast30();

  const d30 = new Date();
  d30.setDate(d30.getDate() - 30);
  const cutoffStr = getLocalDateStr(d30);

  // Consulta de rango sobre 1 solo campo (no requiere índices compuestos manuales)
  const q = query(collection(db, "movimientos"), where("fechaDia", ">=", cutoffStr));
  state.unsubLast30 = onSnapshot(
    q,
    (snapshot) => {
      const movs = [];
      const velMap = new Map();
      snapshot.forEach((docSnap) => {
        const m = docSnap.data();
        movs.push(m);
        if ((m.tipo === "VENTA_B2C" || m.tipo === "VENTA_B2B") && m.productoCodigo) {
          const prev = velMap.get(m.productoCodigo) || {
            unidades: 0,
            monto: 0,
            ultimaFecha: "",
          };
          prev.unidades += Number(m.cantidad) || 0;
          prev.monto += Number(m.montoTotal) || 0;
          if ((m.fechaDia || "") > prev.ultimaFecha) prev.ultimaFecha = m.fechaDia || "";
          velMap.set(m.productoCodigo, prev);
        }
      });
      state.last30DaysMovements = movs;
      state.velocity30dMap = velMap;
      renderInventory();
      renderStockPredictor();
      renderInventoryHealth();
    },
    (err) => console.warn("Velocidad 30d:", err)
  );
}

function subscribeServices() {
  if (!state.user) return;
  if (state.unsubServices) state.unsubServices();

  state.unsubServices = onSnapshot(
    collection(db, "servicios"),
    (snapshot) => {
      const list = [];
      snapshot.forEach((docSnap) => list.push({ id: docSnap.id, ...docSnap.data() }));
      list.sort((a, b) => (Number(a.orden) || 0) - (Number(b.orden) || 0) || (a.nombre || "").localeCompare(b.nombre || "", "es-CL"));
      state.servicesList = list;
      renderQuickServices();
    },
    (err) => console.warn("Servicios rápidos:", err)
  );
}

function subscribeDailyCaja(fechaDia) {
  if (!state.user) return;
  if (state.unsubCaja) state.unsubCaja();

  state.unsubCaja = onSnapshot(
    doc(db, "cajas", fechaDia),
    (docSnap) => {
      state.dailyCaja = docSnap.exists() ? docSnap.data() : null;
      const fondoInput = document.getElementById("arqueo-fondo-inicial");
      const contadoInput = document.getElementById("arqueo-efectivo-contado");
      if (fondoInput && document.activeElement !== fondoInput) {
        fondoInput.value = state.dailyCaja ? Number(state.dailyCaja.fondoInicial) || 0 : 0;
      }
      if (contadoInput && document.activeElement !== contadoInput) {
        contadoInput.value =
          state.dailyCaja && state.dailyCaja.arqueoCerrado
            ? Number(state.dailyCaja.efectivoContado) || 0
            : "";
      }
      renderCashReconciliation();
    },
    (err) => console.warn("Arqueo caja:", err)
  );
}

function subscribeMonthMovements(mesAnio) {
  if (!state.user) return;
  if (state.unsubMonth) state.unsubMonth();

  const q = query(collection(db, "movimientos"), where("mesAnio", "==", mesAnio));
  state.unsubMonth = onSnapshot(
    q,
    { includeMetadataChanges: true },
    (snapshot) => {
      updateSnapshotSyncBadge(snapshot);
      const list = [];
      snapshot.forEach((docSnap) => list.push({ id: docSnap.id, ...docSnap.data() }));
      list.sort((a, b) => timestampToMillis(b.fecha) - timestampToMillis(a.fecha));
      state.monthMovements = list;
      renderFinances();
    },
    (err) => handleFirestoreError("finanzas-mes", err)
  );
}

function subscribeDailyMovements(fechaDia) {
  if (!state.user) return;
  if (state.unsubDaily) state.unsubDaily();

  const q = query(collection(db, "movimientos"), where("fechaDia", "==", fechaDia));
  state.unsubDaily = onSnapshot(
    q,
    { includeMetadataChanges: true },
    (snapshot) => {
      updateSnapshotSyncBadge(snapshot);
      const list = [];
      snapshot.forEach((docSnap) => list.push({ id: docSnap.id, ...docSnap.data() }));
      list.sort((a, b) => timestampToMillis(b.fecha) - timestampToMillis(a.fecha));
      state.dailyMovements = list;
      renderDailySummary();
    },
    (err) => handleFirestoreError("cierre-diario", err)
  );
}

function subscribeTodayMovements() {
  if (!state.user) return;
  if (state.unsubToday) state.unsubToday();

  const todayStr = getLocalDateStr();
  const q = query(collection(db, "movimientos"), where("fechaDia", "==", todayStr));
  state.unsubToday = onSnapshot(
    q,
    (snapshot) => {
      const list = [];
      snapshot.forEach((docSnap) => list.push({ id: docSnap.id, ...docSnap.data() }));
      list.sort((a, b) => timestampToMillis(b.fecha) - timestampToMillis(a.fecha));
      state.todayMovements = list;
      renderRecentHomeMovements();
    },
    (err) => handleFirestoreError("hoy", err)
  );
}

const PAYMENT_META = {
  EFECTIVO: { label: "Efectivo", short: "💵 Efectivo", badge: "bg-teal-50 text-teal-900 border-teal-200" },
  TARJETA: { label: "Tarjeta", short: "💳 Tarjeta", badge: "bg-indigo-50 text-indigo-900 border-indigo-200" },
  TRANSFERENCIA: { label: "Transferencia", short: "🏦 Transf.", badge: "bg-amber-50 text-amber-900 border-amber-200" },
  NO_APLICA: { label: "—", short: "", badge: "" },
};

// =============================================================================
// 7. OPERACIONES ATÓMICAS DE STOCK (INDIVIDUAL Y CARRITO MULTI-PRODUCTO)
// =============================================================================
function buildMovementDoc({
  now,
  tipo,
  productoCodigo,
  productoNombre,
  cantidad,
  montoTotal,
  metodoPago = "EFECTIVO",
  clienteEmpresa = "",
  rutCliente = "",
  documentoRef = "",
  nota = "",
}) {
  return {
    fecha: serverTimestamp(),
    fechaDia: getLocalDateStr(now),
    mesAnio: getLocalMonthStr(now),
    tipo,
    productoCodigo,
    productoNombre,
    cantidad,
    montoTotal,
    metodoPago,
    clienteEmpresa: clienteEmpresa.trim(),
    rutCliente: rutCliente.trim(),
    documentoRef: documentoRef.trim(),
    nota: nota.trim(),
    dispositivoUsuario: state.deviceName,
    usuarioNombre: getCurrentUserName(),
    usuarioUid: state.user?.uid || "",
  };
}

async function executeStockOperation({
  codigo,
  tipo,
  cantidad,
  montoTotal,
  metodoPago = "EFECTIVO",
  clienteEmpresa = "",
  rutCliente = "",
  documentoRef = "",
  nota = "",
}) {
  const qty = Math.max(1, Math.round(Number(cantidad)));
  const total = Math.max(0, Math.round(Number(montoTotal)));
  const isEntry = tipo === "ENTRADA_STOCK";
  const stockDelta = isEntry ? qty : -qty;

  const now = new Date();
  const prodRef = doc(db, "productos", codigo);
  const movRef = doc(collection(db, "movimientos"));

  if (navigator.onLine) {
    try {
      await runTransaction(db, async (tx) => {
        const prodSnap = await tx.get(prodRef);
        if (!prodSnap.exists()) {
          throw new Error("El producto ya no existe en el inventario.");
        }
        const prodData = prodSnap.data();
        const currentStock = Number(prodData.stockActual) || 0;
        const newStock = currentStock + stockDelta;

        if (!isEntry && newStock < 0) {
          throw new Error(`Stock insuficiente (${currentStock} disp.). No puedes descontar ${qty} u.`);
        }

        tx.update(prodRef, { stockActual: newStock, updatedAt: serverTimestamp() });
        tx.set(
          movRef,
          buildMovementDoc({
            now,
            tipo,
            productoCodigo: codigo,
            productoNombre: prodData.nombre || codigo,
            cantidad: qty,
            montoTotal: total,
            metodoPago,
            clienteEmpresa,
            rutCliente,
            documentoRef,
            nota,
          })
        );
      });
      return true;
    } catch (err) {
      const isOfflineErr =
        err?.code === "unavailable" ||
        (err?.code === "failed-precondition" &&
          String(err?.message || "").toLowerCase().includes("offline"));
      if (!isOfflineErr) throw err;
    }
  }

  // Fallback Offline atómico con IndexedDB
  const cachedProd = state.productsMap.get(codigo);
  if (!cachedProd) throw new Error("Producto no disponible en caché offline.");
  if (!isEntry && (Number(cachedProd.stockActual) || 0) - qty < 0) {
    throw new Error(`Stock insuficiente en caché local (${cachedProd.stockActual} disp.).`);
  }

  const batch = writeBatch(db);
  batch.update(prodRef, { stockActual: increment(stockDelta), updatedAt: serverTimestamp() });
  batch.set(
    movRef,
    buildMovementDoc({
      now,
      tipo,
      productoCodigo: codigo,
      productoNombre: cachedProd.nombre || codigo,
      cantidad: qty,
      montoTotal: total,
      metodoPago,
      clienteEmpresa,
      rutCliente,
      documentoRef,
      nota,
    })
  );
  batch.commit().catch((e) => console.warn("Error cola offline:", e));
  showToast("Guardado en modo Offline. Se sincronizará al volver señal.", "warning");
  return true;
}

// Cobro Atómico Multi-Producto del Carrito (soporta productos con stock + servicios sin stock)
async function checkoutCart() {
  if (state.cart.length === 0) return;

  const tipo = state.cartChannel === "B2B" ? "VENTA_B2B" : "VENTA_B2C";
  const metodoPago = state.cartPayMethod || "EFECTIVO";
  const clienteEmpresa = tipo === "VENTA_B2B" ? document.getElementById("cart-cliente-empresa").value.trim() : "";
  const rutCliente = tipo === "VENTA_B2B" ? document.getElementById("cart-rut-cliente").value.trim() : "";
  const documentoRef =
    tipo === "VENTA_B2B"
      ? document.getElementById("cart-b2b-factura").value.trim() || document.getElementById("cart-doc-ref").value.trim()
      : document.getElementById("cart-doc-ref").value.trim();
  const baseNota = document.getElementById("cart-nota").value.trim();
  const cartItems = state.cart.map((i) => ({ ...i }));
  const totalSale = cartItems.reduce((sum, i) => sum + i.cantidad * i.precioUnitario, 0);
  const now = new Date();
  const notaFinal = cartItems.length > 1
    ? (baseNota ? `Carrito (${cartItems.length} ítems) - ${baseNota}` : `Venta carrito (${cartItems.length} ítems)`).slice(0, 250)
    : baseNota;

  const btn = document.getElementById("btn-checkout-cart");
  btn.disabled = true;
  btn.textContent = "Procesando...";

  try {
    const physicalItems = cartItems.filter((i) => !i.esServicio);
    const serviceItems = cartItems.filter((i) => i.esServicio);

    if (navigator.onLine) {
      try {
        await runTransaction(db, async (tx) => {
          // 1) Leer solo productos físicos con stock
          const snapshots = [];
          for (const item of physicalItems) {
            const ref = doc(db, "productos", item.codigo);
            const snap = await tx.get(ref);
            if (!snap.exists()) {
              throw new Error(`El producto "${item.nombre}" ya no existe.`);
            }
            const currentStock = Number(snap.data().stockActual) || 0;
            if (currentStock < item.cantidad) {
              throw new Error(
                `Stock insuficiente para "${snap.data().nombre}" (quedan ${currentStock}, pides ${item.cantidad}).`
              );
            }
            snapshots.push({ ref, data: snap.data(), item });
          }

          // 2) Rebajar stock y registrar movimientos de productos físicos
          for (const { ref, data, item } of snapshots) {
            const newStock = (Number(data.stockActual) || 0) - item.cantidad;
            tx.update(ref, { stockActual: newStock, updatedAt: serverTimestamp() });
            tx.set(
              doc(collection(db, "movimientos")),
              buildMovementDoc({
                now,
                tipo,
                productoCodigo: item.codigo,
                productoNombre: data.nombre || item.nombre,
                cantidad: item.cantidad,
                montoTotal: item.cantidad * item.precioUnitario,
                metodoPago,
                clienteEmpresa,
                rutCliente,
                documentoRef,
                nota: notaFinal,
              })
            );
          }

          // 3) Registrar servicios rápidos (sin tocar stock)
          for (const item of serviceItems) {
            tx.set(
              doc(collection(db, "movimientos")),
              buildMovementDoc({
                now,
                tipo,
                productoCodigo: item.codigo,
                productoNombre: item.nombre,
                cantidad: item.cantidad,
                montoTotal: item.cantidad * item.precioUnitario,
                metodoPago,
                clienteEmpresa,
                rutCliente,
                documentoRef,
                nota: notaFinal,
              })
            );
          }
        });
      } catch (err) {
        const isOfflineErr =
          err?.code === "unavailable" ||
          (err?.code === "failed-precondition" &&
            String(err?.message || "").toLowerCase().includes("offline"));
        if (!isOfflineErr) throw err;

        commitOfflineCartBatch(cartItems, { now, tipo, metodoPago, clienteEmpresa, rutCliente, documentoRef, notaFinal });
      }
    } else {
      commitOfflineCartBatch(cartItems, { now, tipo, metodoPago, clienteEmpresa, rutCliente, documentoRef, notaFinal });
    }

    // Limpiar carrito y campos
    state.cart = [];
    document.getElementById("cart-cliente-empresa").value = "";
    document.getElementById("cart-rut-cliente").value = "";
    document.getElementById("cart-b2b-factura").value = "";
    document.getElementById("cart-doc-ref").value = "";
    document.getElementById("cart-nota").value = "";
    document.getElementById("cart-cash-received").value = "";
    renderCart();

    playBeep("checkout");
    vibrateFeedback([80, 50, 120]);
    showToast(`¡Venta cobrada (${PAYMENT_META[metodoPago]?.label})! ${formatCLP(totalSale)}`);
  } catch (err) {
    playBeep("error");
    showToast(err.message || "Error al cobrar el carrito.", "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "✅ Cobrar Carrito";
  }
}

function commitOfflineCartBatch(cartItems, meta) {
  for (const item of cartItems) {
    if (item.esServicio) continue;
    const cached = state.productsMap.get(item.codigo);
    if (!cached || (Number(cached.stockActual) || 0) < item.cantidad) {
      throw new Error(`Stock insuficiente en caché local para "${item.nombre}".`);
    }
  }
  const batch = writeBatch(db);
  for (const item of cartItems) {
    if (!item.esServicio) {
      batch.update(doc(db, "productos", item.codigo), {
        stockActual: increment(-item.cantidad),
        updatedAt: serverTimestamp(),
      });
    }
    batch.set(
      doc(collection(db, "movimientos")),
      buildMovementDoc({
        now: meta.now,
        tipo: meta.tipo,
        productoCodigo: item.codigo,
        productoNombre: item.nombre,
        cantidad: item.cantidad,
        montoTotal: item.cantidad * item.precioUnitario,
        metodoPago: meta.metodoPago,
        clienteEmpresa: meta.clienteEmpresa,
        rutCliente: meta.rutCliente,
        documentoRef: meta.documentoRef,
        nota: meta.notaFinal,
      })
    );
  }
  batch.commit().catch((e) => console.warn("Error cola carrito offline:", e));
  showToast("Carrito guardado Offline. Se sincronizará al volver señal.", "warning");
}

// =============================================================================
// 8. GESTIÓN DEL CARRITO MULTI-PRODUCTO (UI & INTERACCIONES)
// =============================================================================
function addToCart(product, qtyToAdd = 1) {
  if (!product) return;
  const stock = Number(product.stockActual) || 0;
  if (stock <= 0) {
    playBeep("error");
    showToast(`"${product.nombre}" está agotado (stock 0).`, "warning");
    return;
  }

  const existing = state.cart.find((i) => i.codigo === product.codigo);
  const unitPrice =
    state.cartChannel === "B2B"
      ? Number(product.precioVentaB2B) || Number(product.precioVentaB2C) || 0
      : Number(product.precioVentaB2C) || 0;

  if (existing) {
    if (existing.cantidad + qtyToAdd > stock) {
      playBeep("error");
      showToast(`Stock máximo alcanzado para "${product.nombre}" (${stock} disp.).`, "warning");
      return;
    }
    existing.cantidad += qtyToAdd;
  } else {
    state.cart.push({
      codigo: product.codigo,
      nombre: product.nombre,
      cantidad: Math.min(qtyToAdd, stock),
      precioUnitario: unitPrice,
    });
  }

  playBeep("success");
  vibrateFeedback(70);
  renderCart();
  showToast(`+${qtyToAdd} ${product.nombre} en carrito`, "info");
}

function setCartChannel(channel) {
  state.cartChannel = channel;
  const btnB2C = document.getElementById("btn-cart-b2c");
  const btnB2B = document.getElementById("btn-cart-b2b");
  const b2bBox = document.getElementById("cart-b2b-fields");

  if (channel === "B2C") {
    btnB2C.className = "py-2 rounded-lg text-xs sm:text-sm font-extrabold bg-white text-teal-800 shadow-xs transition";
    btnB2B.className = "py-2 rounded-lg text-xs sm:text-sm font-bold text-stone-500 hover:text-stone-800 transition";
    b2bBox.classList.add("hidden");
  } else {
    btnB2B.className = "py-2 rounded-lg text-xs sm:text-sm font-extrabold bg-white text-amber-800 shadow-xs transition";
    btnB2C.className = "py-2 rounded-lg text-xs sm:text-sm font-bold text-stone-500 hover:text-stone-800 transition";
    b2bBox.classList.remove("hidden");
  }

  // Actualizar precios sugeridos en ítems físicos del carrito según B2C/B2B
  state.cart.forEach((item) => {
    if (item.esServicio) return;
    const prod = state.productsMap.get(item.codigo);
    if (!prod) return;
    item.precioUnitario =
      channel === "B2B"
        ? Number(prod.precioVentaB2B) || Number(prod.precioVentaB2C) || 0
        : Number(prod.precioVentaB2C) || 0;
  });
  renderCart();
}

function setCartPayMethod(method) {
  state.cartPayMethod = method;
  document.querySelectorAll(".cart-pay-btn").forEach((btn) => {
    const active = btn.dataset.cartPay === method;
    btn.className = active
      ? "cart-pay-btn py-2 rounded-lg text-xs font-extrabold bg-white text-teal-900 shadow-xs transition"
      : "cart-pay-btn py-2 rounded-lg text-xs font-bold text-stone-500 hover:text-stone-800 transition";
  });
  document.getElementById("cart-cash-calc-box")?.classList.toggle("hidden", method !== "EFECTIVO");
}

function setMovPayMethod(method) {
  state.movPayMethod = method;
  document.querySelectorAll(".mov-pay-btn").forEach((btn) => {
    const active = btn.dataset.movPay === method;
    btn.className = active
      ? "mov-pay-btn py-2 rounded-lg text-xs font-extrabold bg-white text-teal-900 shadow-xs transition"
      : "mov-pay-btn py-2 rounded-lg text-xs font-bold text-stone-500 hover:text-stone-800 transition";
  });
}

function addServiceToCart(service) {
  if (!service) return;
  const code = `SRV-${service.id}`;
  const displayName = `${service.emoji ? service.emoji + " " : ""}${service.nombre}`.trim();
  const existing = state.cart.find((i) => i.codigo === code);
  if (existing) {
    existing.cantidad += 1;
  } else {
    state.cart.push({
      codigo: code,
      nombre: displayName,
      cantidad: 1,
      precioUnitario: Number(service.precio) || 0,
      esServicio: true,
    });
  }
  playBeep("success");
  vibrateFeedback(60);
  renderCart();
  showToast(`+1 ${service.nombre} en carrito`, "info");
}

function renderQuickServices() {
  const grid = document.getElementById("quick-services-grid");
  const manageList = document.getElementById("servicios-manage-list");
  if (!grid) return;

  if (state.servicesList.length === 0) {
    grid.innerHTML = `
      <button id="btn-seed-services-inline" type="button"
        class="col-span-2 sm:col-span-3 py-3 px-4 rounded-2xl border-2 border-dashed border-amber-300 bg-amber-50/60 hover:bg-amber-100/70 text-amber-900 text-xs sm:text-sm font-extrabold transition">
        ✨ Activar botones rápidos de Librería (Fotocopias, Impresión, Anillado, Bolsa...)
      </button>`;
    if (manageList) {
      manageList.innerHTML = `<p class="p-4 text-center text-xs text-stone-400">Aún no has creado botones rápidos.</p>`;
    }
    return;
  }

  grid.innerHTML = state.servicesList
    .map(
      (s) => `
      <button type="button" data-quick-srv="${escapeHtml(s.id)}"
        class="p-2.5 rounded-2xl bg-paper hover:bg-amber-50 active:scale-[0.98] border border-stone-200 hover:border-amber-300 text-left flex items-center justify-between gap-2 transition">
        <div class="min-w-0 flex items-center gap-2">
          <span class="text-lg shrink-0">${escapeHtml(s.emoji || "⚡")}</span>
          <span class="font-extrabold text-xs text-stone-800 truncate">${escapeHtml(s.nombre)}</span>
        </div>
        <span class="text-xs font-black text-teal-800 shrink-0">${formatCLP(s.precio)}</span>
      </button>`
    )
    .join("");

  if (manageList) {
    manageList.innerHTML = state.servicesList
      .map(
        (s) => `
        <div class="p-3 flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <span class="text-base">${escapeHtml(s.emoji || "⚡")}</span>
            <div class="min-w-0">
              <p class="font-extrabold text-sm text-stone-900 truncate">${escapeHtml(s.nombre)}</p>
              <p class="text-xs font-bold text-teal-800">${formatCLP(s.precio)}</p>
            </div>
          </div>
          <button type="button" data-del-srv="${escapeHtml(s.id)}"
            class="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-600 text-xs font-bold">
            Eliminar
          </button>
        </div>`
      )
      .join("");
  }
}

async function seedDefaultServices() {
  const defaults = [
    { id: "fotocopia-bn", emoji: "📄", nombre: "Fotocopia B/N", precio: 100, orden: 1 },
    { id: "fotocopia-color", emoji: "🎨", nombre: "Fotocopia Color", precio: 300, orden: 2 },
    { id: "impresion", emoji: "🖨️", nombre: "Impresión Hoja", precio: 200, orden: 3 },
    { id: "plastificado", emoji: "✨", nombre: "Plastificado", precio: 800, orden: 4 },
    { id: "anillado", emoji: "📚", nombre: "Anillado", precio: 1500, orden: 5 },
    { id: "bolsa", emoji: "🛍️", nombre: "Bolsa Comercio", precio: 100, orden: 6 },
  ];
  try {
    const batch = writeBatch(db);
    defaults.forEach((s) => {
      batch.set(
        doc(db, "servicios", s.id),
        { emoji: s.emoji, nombre: s.nombre, precio: s.precio, orden: s.orden, updatedAt: serverTimestamp() },
        { merge: true }
      );
    });
    await batch.commit();
    playBeep("success");
    showToast("6 botones rápidos de Librería activados en todas tus cajas.");
  } catch (err) {
    handleFirestoreError("servicios", err);
  }
}

async function handleAddServicio(e) {
  e.preventDefault();
  const emoji = (document.getElementById("srv-emoji").value || "⚡").trim().slice(0, 6);
  const nombre = document.getElementById("srv-nombre").value.trim().slice(0, 60);
  const precio = Math.max(0, Math.round(Number(document.getElementById("srv-precio").value) || 0));
  if (!nombre) return;

  try {
    await addDoc(collection(db, "servicios"), {
      emoji,
      nombre,
      precio,
      orden: state.servicesList.length + 1,
      updatedAt: serverTimestamp(),
    });
    document.getElementById("srv-nombre").value = "";
    document.getElementById("srv-precio").value = "";
    playBeep("success");
    showToast(`Botón "${nombre}" agregado.`);
  } catch (err) {
    handleFirestoreError("agregar-servicio", err);
  }
}

async function deleteServicio(id) {
  try {
    await deleteDoc(doc(db, "servicios", id));
    showToast("Botón rápido eliminado.", "info");
  } catch (err) {
    handleFirestoreError("eliminar-servicio", err);
  }
}

function updateCartChangeCalc() {
  const total = state.cart.reduce((s, i) => s + i.cantidad * i.precioUnitario, 0);
  const cash = Math.max(0, Math.round(Number(document.getElementById("cart-cash-received").value) || 0));
  const changeEl = document.getElementById("cart-change-output");
  if (!cash) {
    changeEl.textContent = "$0";
    changeEl.className = "text-xl font-black text-stone-400";
    return;
  }
  const diff = cash - total;
  changeEl.textContent = diff >= 0 ? formatCLP(diff) : `Faltan ${formatCLP(Math.abs(diff))}`;
  changeEl.className = `text-xl font-black ${diff >= 0 ? "text-teal-800" : "text-rose-600"}`;
}

function renderCart() {
  const card = document.getElementById("pos-cart-card");
  const navBadge = document.getElementById("nav-cart-badge");
  const totalUnits = state.cart.reduce((s, i) => s + i.cantidad, 0);

  if (state.cart.length === 0) {
    card.classList.add("hidden");
    navBadge.classList.add("hidden");
    return;
  }

  card.classList.remove("hidden");
  navBadge.textContent = totalUnits;
  navBadge.classList.remove("hidden");
  document.getElementById("cart-count-pill").textContent = `${totalUnits} u.`;

  const listEl = document.getElementById("cart-items-list");
  let grandTotal = 0;

  listEl.innerHTML = state.cart
    .map((item, idx) => {
      const prod = item.esServicio ? null : state.productsMap.get(item.codigo);
      const stockDisp = prod ? Number(prod.stockActual) || 0 : 9999;
      const lineTotal = item.cantidad * item.precioUnitario;
      grandTotal += lineTotal;
      const subLabel = item.esServicio
        ? `<span class="text-amber-700 font-bold">⚡ Servicio rápido</span>`
        : `Stock disp: <strong>${stockDisp}</strong> · ${escapeHtml(item.codigo)}`;

      return `
        <div class="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div class="min-w-0">
            <p class="font-extrabold text-sm text-stone-900 truncate">${escapeHtml(item.nombre)}</p>
            <p class="text-[11px] text-stone-500">${subLabel}</p>
          </div>
          <div class="flex items-center justify-between sm:justify-end gap-2">
            <!-- Qty stepper -->
            <div class="flex items-center border border-stone-300 rounded-lg overflow-hidden bg-white">
              <button type="button" data-cart-dec="${idx}" class="px-2.5 py-1 bg-sand hover:bg-stone-200 font-black text-stone-700 text-xs">−</button>
              <span class="px-2.5 text-xs font-extrabold text-stone-900">${item.cantidad}</span>
              <button type="button" data-cart-inc="${idx}" class="px-2.5 py-1 bg-sand hover:bg-stone-200 font-black text-stone-700 text-xs">+</button>
            </div>

            <!-- Editable unit price -->
            <input type="number" min="0" step="1" data-cart-price="${idx}" value="${item.precioUnitario}"
              class="w-20 px-2 py-1 rounded-lg border border-stone-300 text-right font-bold text-xs outline-none focus:border-teal-600" />

            <!-- Subtotal -->
            <span class="w-20 text-right font-black text-sm text-teal-900">${formatCLP(lineTotal)}</span>

            <!-- Remove -->
            <button type="button" data-cart-del="${idx}" class="p-1 text-stone-400 hover:text-rose-600 font-bold text-xs">✕</button>
          </div>
        </div>`;
    })
    .join("");

  document.getElementById("cart-total-display").textContent = formatCLP(grandTotal);
  updateCartChangeCalc();
}

// =============================================================================
// 9. LECTOR DUAL TURBO HD (BARRAS + QR) — NATIVO / ZXing-C++ WASM + ZOOM REAL
// =============================================================================
const FAST_BARCODE_FORMATS = [
  "ean_13",
  "ean_8",
  "upc_a",
  "upc_e",
  "code_128",
  "code_39",
  "itf",
  "codabar",
  "qr_code",
];

function showScannerError(msg = "") {
  const banner = document.getElementById("scanner-error-banner");
  if (!banner) return;
  if (msg) {
    banner.textContent = msg;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
  }
}

async function getFastBarcodeDetector() {
  if (state.barcodeDetector) return state.barcodeDetector;

  // 1) Motor nativo del navegador (Android Chrome / macOS Chrome: acelerado por hardware)
  if ("BarcodeDetector" in window) {
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      if (supported.includes("ean_13") && supported.includes("qr_code")) {
        const formats = FAST_BARCODE_FORMATS.filter((f) => supported.includes(f));
        state.barcodeDetector = new window.BarcodeDetector({ formats });
        state.barcodeEngineLabel = "⚡ HD Nativo";
        return state.barcodeDetector;
      }
    } catch (_) {}
  }

  // 2) Motor universal ZXing-C++ WebAssembly (iPhone Safari, Windows Chrome/Edge, Firefox)
  try {
    const mod = await import("https://cdn.jsdelivr.net/npm/barcode-detector/+esm");
    const DetectorClass = mod.BarcodeDetector || mod.default;
    const supported = await DetectorClass.getSupportedFormats();
    const formats = FAST_BARCODE_FORMATS.filter((f) => supported.includes(f));
    state.barcodeDetector = new DetectorClass({
      formats: formats.length > 0 ? formats : ["ean_13", "ean_8", "upc_a", "code_128", "qr_code"],
    });
    state.barcodeEngineLabel = "⚡ HD WASM";
    return state.barcodeDetector;
  } catch (err) {
    console.warn("No se pudo cargar barcode-detector WASM:", err);
    return null;
  }
}

function pickBestCameraIndex(cameras) {
  if (!Array.isArray(cameras) || cameras.length === 0) return 0;
  // Priorizar cámara trasera principal en celulares (evitando ultra-wide o macro que confunden)
  const mainBack = cameras.findIndex((c) => {
    const lbl = (c.label || "").toLowerCase();
    return (
      (lbl.includes("back") || lbl.includes("rear") || lbl.includes("trasera") || lbl.includes("environment")) &&
      !lbl.includes("ultra") &&
      !lbl.includes("wide")
    );
  });
  if (mainBack !== -1) return mainBack;

  const anyBack = cameras.findIndex((c) => {
    const lbl = (c.label || "").toLowerCase();
    return lbl.includes("back") || lbl.includes("rear") || lbl.includes("trasera") || lbl.includes("environment");
  });
  if (anyBack !== -1) return anyBack;

  return cameras.length > 1 ? cameras.length - 1 : 0;
}

function updateZoomControlsUI(zoomVal) {
  const rounded = Number(zoomVal).toFixed(1);
  const slider = document.getElementById("scanner-zoom-slider");
  const label = document.getElementById("scanner-zoom-label");
  const badge = document.getElementById("scanner-zoom-badge");

  if (slider) slider.value = String(zoomVal);
  if (label) label.textContent = `${rounded}x`;
  if (badge) badge.textContent = `${rounded}x`;

  document.querySelectorAll(".zoom-preset-btn").forEach((b) => {
    const isMatch = Math.abs(Number(b.dataset.zoomPreset) - zoomVal) < 0.08;
    b.className = isMatch
      ? "zoom-preset-btn px-2.5 py-1 rounded-lg bg-teal-700 text-white text-[11px] font-extrabold"
      : "zoom-preset-btn px-2.5 py-1 rounded-lg bg-white border border-stone-300 text-stone-700 text-[11px] font-bold hover:bg-stone-100";
  });
}

async function applyScannerZoom(rawZoom) {
  const slider = document.getElementById("scanner-zoom-slider");
  const maxAllowed = Number(slider?.max) || 4;
  const target = Math.min(Math.max(Number(rawZoom) || 1, 1), maxAllowed);

  state.currentZoom = target;
  localStorage.setItem("controlpos_zoom", String(target));
  updateZoomControlsUI(target);

  const video = document.getElementById("scanner-video");
  let digitalScale = target;

  // Si el lente soporta zoom óptico/sensor real, úsalo primero para máxima nitidez
  if (state.videoTrack && state.hwZoomRange) {
    const hwVal = Math.min(Math.max(target, state.hwZoomRange.min), state.hwZoomRange.max);
    try {
      await state.videoTrack.applyConstraints({ advanced: [{ zoom: hwVal }] });
      digitalScale = target > hwVal ? target / hwVal : 1;
    } catch (_) {
      digitalScale = target;
    }
  }

  state.digitalZoomScale = digitalScale;
  if (video) {
    video.style.transform = digitalScale > 1.02 ? `scale(${digitalScale.toFixed(2)})` : "scale(1)";
  }
}

function flashScanSuccess() {
  const reticle = document.getElementById("scanner-reticle");
  const frame = document.getElementById("scanner-frame-box");
  if (!reticle || !frame) return;
  reticle.classList.remove("border-amber-400/90");
  reticle.classList.add("border-emerald-400", "bg-emerald-400/15");
  frame.classList.remove("border-pine-800");
  frame.classList.add("border-emerald-400");
  setTimeout(() => {
    reticle.classList.add("border-amber-400/90");
    reticle.classList.remove("border-emerald-400", "bg-emerald-400/15");
    frame.classList.add("border-pine-800");
    frame.classList.remove("border-emerald-400");
  }, 260);
}

async function startScanner(explicitDeviceId = null) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showScannerError(
      "Este navegador no permite abrir la cámara aquí. Abre la app por HTTPS en Chrome o Safari, o usa el botón '📷 Foto'."
    );
    return;
  }

  showScannerError("");
  const wrapper = document.getElementById("scanner-viewport-wrapper");
  const video = document.getElementById("scanner-video");
  const btn = document.getElementById("btn-toggle-scanner");
  const label = document.getElementById("btn-scanner-label");
  const switchBtn = document.getElementById("btn-switch-camera");
  const enginePill = document.getElementById("scanner-engine-pill");

  btn.disabled = true;
  label.textContent = "Iniciando escáner HD...";

  try {
    // Detener stream previo si estaba corriendo
    await stopScanner(true);

    // 1) Preparar motor de decodificación rápido (Nativo o ZXing-C++ WASM)
    const detector = await getFastBarcodeDetector();
    if (!detector) {
      throw new Error("No se pudo cargar el motor lector de códigos. Verifica tu conexión a internet.");
    }
    if (enginePill) enginePill.textContent = state.barcodeEngineLabel || "⚡ HD";

    // 2) Solicitar video Full HD (1920x1080 -> 1280x720) para que las barras finas EAN-13 sean nítidas
    const videoConstraints = explicitDeviceId
      ? { deviceId: { exact: explicitDeviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
      : { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } };

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
    } catch (_) {
      // Fallback universal para cualquier webcam o celular antiguo
      stream = await navigator.mediaDevices.getUserMedia({
        video: explicitDeviceId ? { deviceId: { exact: explicitDeviceId } } : true,
        audio: false,
      });
    }

    state.mediaStream = stream;
    state.videoTrack = stream.getVideoTracks()[0] || null;
    video.srcObject = stream;
    await video.play();

    // 3) Enumerar cámaras reales ahora que tenemos permiso (para botón "🔄 Lente")
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter((d) => d.kind === "videoinput");
      state.availableCameras = cams;
      const activeId = state.videoTrack?.getSettings?.()?.deviceId;
      if (activeId) {
        const activeIdx = cams.findIndex((c) => c.deviceId === activeId);
        if (activeIdx !== -1) state.currentCameraIndex = activeIdx;
      }
      // Si es el primer arranque sin explicitDeviceId y eligió un lente ultra-wide, cambiar al principal
      if (!explicitDeviceId && cams.length > 1) {
        const bestIdx = pickBestCameraIndex(cams);
        if (bestIdx !== state.currentCameraIndex && (cams[state.currentCameraIndex]?.label || "").toLowerCase().includes("wide")) {
          state.currentCameraIndex = bestIdx;
          return await startScanner(cams[bestIdx].deviceId);
        }
      }
    } catch (_) {}

    // 4) Capacidades de enfoque continuo, zoom hardware y linterna
    state.hwZoomRange = null;
    const slider = document.getElementById("scanner-zoom-slider");
    try {
      const caps = state.videoTrack?.getCapabilities?.();
      if (caps?.focusMode && Array.isArray(caps.focusMode) && caps.focusMode.includes("continuous")) {
        await state.videoTrack.applyConstraints({ advanced: [{ focusMode: "continuous" }] });
      }
      if (caps?.zoom && typeof caps.zoom.max === "number" && caps.zoom.max > caps.zoom.min) {
        state.hwZoomRange = {
          min: caps.zoom.min || 1,
          max: Math.min(caps.zoom.max, 6),
          step: caps.zoom.step || 0.1,
        };
        if (slider) slider.max = String(Math.max(4, Math.min(Math.round(caps.zoom.max), 6)));
      } else if (slider) {
        slider.max = "4";
      }
    } catch (_) {
      if (slider) slider.max = "4";
    }

    // Mostrar visor y controles
    wrapper.classList.remove("hidden");
    state.scannerRunning = true;
    btn.classList.remove("bg-teal-700", "hover:bg-teal-800");
    btn.classList.add("bg-rose-600", "hover:bg-rose-700");
    label.textContent = "Detener Cámara";
    switchBtn.classList.toggle("hidden", state.availableCameras.length <= 1);
    checkTorchCapability();

    // Aplicar último nivel de Zoom preferido
    await applyScannerZoom(state.currentZoom);

    // 5) Iniciar bucle de escaneo ultra rápido (~15 fps sin acumulación)
    runScanLoop();
  } catch (err) {
    console.error("Error cámara:", err);
    await stopScanner(false);

    const msg = String(err?.message || err || "");
    if (msg.toLowerCase().includes("permission") || msg.toLowerCase().includes("notallowed")) {
      showScannerError(
        "Permiso de cámara bloqueado. Toca el candado en la barra de direcciones → Cámara → Permitir, o usa el botón '📷 Foto'."
      );
    } else if (msg.toLowerCase().includes("notfound") || msg.toLowerCase().includes("requested device not found")) {
      showScannerError("No se encontró cámara en este equipo. Usa '📷 Foto', ingreso manual o pistola USB/Bluetooth.");
    } else if (msg.toLowerCase().includes("notreadable") || msg.toLowerCase().includes("in use")) {
      showScannerError("La cámara está ocupada por otra app. Ciérrala y vuelve a intentar.");
    } else {
      showScannerError(`No se pudo iniciar la cámara (${msg || "error"}). Prueba el botón '📷 Foto'.`);
    }
    showToast("No se pudo abrir la cámara. Prueba '📷 Foto'.", "error");
  } finally {
    btn.disabled = false;
  }
}

async function runScanLoop() {
  if (!state.scannerRunning) return;

  const video = document.getElementById("scanner-video");
  const detector = state.barcodeDetector;

  if (video && detector && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
    try {
      let source = video;

      // Cuando hay zoom digital (>1x) o para enfocar mejor la banda central HD, recortar en canvas manteniendo alta resolución
      if (state.digitalZoomScale > 1.02) {
        if (!state.scanCanvas) state.scanCanvas = document.createElement("canvas");
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        const cropW = Math.floor(vw / state.digitalZoomScale);
        const cropH = Math.floor(vh / state.digitalZoomScale);
        const sx = Math.floor((vw - cropW) / 2);
        const sy = Math.floor((vh - cropH) / 2);

        const targetW = Math.min(cropW, 1280);
        const targetH = Math.max(1, Math.round((cropH / cropW) * targetW));
        state.scanCanvas.width = targetW;
        state.scanCanvas.height = targetH;
        const ctx = state.scanCanvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(video, sx, sy, cropW, cropH, 0, 0, targetW, targetH);
        source = state.scanCanvas;
      }

      let barcodes = [];
      try {
        barcodes = await detector.detect(source);
      } catch (_) {
        // Fallback Safari/WebKit si detect(video) requiere canvas
        if (source === video) {
          if (!state.scanCanvas) state.scanCanvas = document.createElement("canvas");
          const scale = Math.min(1, 1280 / video.videoWidth);
          state.scanCanvas.width = Math.round(video.videoWidth * scale);
          state.scanCanvas.height = Math.round(video.videoHeight * scale);
          state.scanCanvas.getContext("2d", { willReadFrequently: true }).drawImage(video, 0, 0, state.scanCanvas.width, state.scanCanvas.height);
          barcodes = await detector.detect(state.scanCanvas);
        }
      }

      if (barcodes && barcodes.length > 0 && state.scannerRunning) {
        const hit = barcodes[0];
        if (hit?.rawValue) {
          onCodeScanned(hit.rawValue, hit.format || "");
        }
      }
    } catch (_) {}
  }

  if (state.scannerRunning) {
    state.scanLoopTimer = setTimeout(runScanLoop, 65);
  }
}

async function switchCamera() {
  if (state.availableCameras.length <= 1) return;
  state.currentCameraIndex = (state.currentCameraIndex + 1) % state.availableCameras.length;
  const nextCam = state.availableCameras[state.currentCameraIndex];
  showToast(`Cambiando a: ${nextCam.label || `Lente ${state.currentCameraIndex + 1}`}`, "info");
  await startScanner(nextCam.deviceId);
}

async function scanFromPhotoFile(file) {
  if (!file) return;
  showScannerError("");
  try {
    if (state.scannerRunning) await stopScanner(false);

    // 1) Motor rápido Nativo / ZXing-C++ WASM sobre la imagen completa en alta resolución
    const detector = await getFastBarcodeDetector();
    if (detector) {
      let imgSource;
      if ("createImageBitmap" in window) {
        imgSource = await createImageBitmap(file);
      } else {
        imgSource = await new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = reject;
          img.src = URL.createObjectURL(file);
        });
      }
      const hits = await detector.detect(imgSource);
      if (imgSource?.close) imgSource.close();
      if (hits && hits.length > 0 && hits[0].rawValue) {
        processScannedCode(hits[0].rawValue, hits[0].format || "");
        return;
      }
    }

    // 2) Segundo intento con html5-qrcode si está disponible
    if (typeof Html5Qrcode !== "undefined") {
      const fb = new Html5Qrcode("scanner-reader-fallback", { verbose: false });
      const res = await fb.scanFileV2(file, false);
      fb.clear();
      if (res?.decodedText) {
        processScannedCode(res.decodedText, res.result?.format?.formatName || "");
        return;
      }
    }

    playBeep("error");
    showToast("No se detectó ningún código en la foto. Enfoca bien el código de barras.", "warning");
  } catch (err) {
    console.warn("Error leyendo foto:", err);
    playBeep("error");
    showToast("No se pudo leer el código en esa foto. Acércalo con buena luz.", "warning");
  }
}

async function stopScanner(keepVisible = false) {
  if (state.scanLoopTimer) {
    clearTimeout(state.scanLoopTimer);
    state.scanLoopTimer = null;
  }
  state.scannerRunning = false;
  state.torchOn = false;

  if (state.mediaStream) {
    state.mediaStream.getTracks().forEach((t) => {
      try { t.stop(); } catch (_) {}
    });
    state.mediaStream = null;
  }
  state.videoTrack = null;

  const video = document.getElementById("scanner-video");
  if (video) {
    video.srcObject = null;
    video.style.transform = "scale(1)";
  }

  if (!keepVisible) {
    document.getElementById("scanner-viewport-wrapper")?.classList.add("hidden");
    document.getElementById("btn-torch")?.classList.add("hidden");
    document.getElementById("btn-switch-camera")?.classList.add("hidden");
    const btn = document.getElementById("btn-toggle-scanner");
    const label = document.getElementById("btn-scanner-label");
    if (btn) {
      btn.classList.remove("bg-rose-600", "hover:bg-rose-700");
      btn.classList.add("bg-teal-700", "hover:bg-teal-800");
    }
    if (label) label.textContent = "Escanear Código (Barras / QR)";
  }
}

function checkTorchCapability() {
  const torchBtn = document.getElementById("btn-torch");
  if (!torchBtn) return;
  try {
    const caps = state.videoTrack?.getCapabilities?.();
    torchBtn.classList.toggle("hidden", !(caps && caps.torch));
    torchBtn.textContent = "🔦 Luz";
  } catch (_) {
    torchBtn.classList.add("hidden");
  }
}

async function toggleTorch() {
  if (!state.videoTrack || !state.scannerRunning) return;
  try {
    state.torchOn = !state.torchOn;
    await state.videoTrack.applyConstraints({ advanced: [{ torch: state.torchOn }] });
    document.getElementById("btn-torch").textContent = state.torchOn ? "💡 Apagar" : "🔦 Luz";
  } catch (_) {
    showToast("Linterna no soportada en este equipo.", "info");
  }
}

function onCodeScanned(decodedText, formatName = "") {
  const code = sanitizeCode(decodedText);
  if (!code) return;

  // 0ms de espera si escaneas un producto DISTINTO; 1.4s si sigues apuntando al MISMO código
  const now = Date.now();
  if (code === state.lastScanCode && now - state.lastScanTime < 1400) return;
  state.lastScanCode = code;
  state.lastScanTime = now;

  flashScanSuccess();
  processScannedCode(code, formatName);
}

function findProductByAnyCode(rawCode) {
  const code = sanitizeCode(rawCode);
  if (!code) return null;
  if (state.productsMap.has(code)) return state.productsMap.get(code);
  const mainCode = state.aliasToMainMap.get(code);
  if (mainCode && state.productsMap.has(mainCode)) return state.productsMap.get(mainCode);
  return null;
}

async function processScannedCode(rawCode, formatName = "") {
  const code = sanitizeCode(rawCode);
  if (!code) return;

  let product = findProductByAnyCode(code);
  if (!product) {
    try {
      const snap = await getDoc(doc(db, "productos", code));
      if (snap.exists()) product = { id: snap.id, ...snap.data() };
    } catch (_) {}
  }

  if (product) {
    state.selectedProductCode = product.codigo || product.id;
    renderScannedProductCard(product);

    if (state.autoCartMode) {
      // Modo Carrito Continuo: suma directo al carrito sin detener la cámara
      addToCart(product, 1);
    } else {
      playBeep("success");
      vibrateFeedback(100);
      document.getElementById("scanned-product-card").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  } else {
    playBeep("new");
    vibrateFeedback([80, 60, 80]);
    if (state.scannerRunning) await stopScanner();
    openProductModal(null, {
      prefillCode: code,
      prefillType: detectCodeType(code, formatName),
      detectedNew: true,
    });
  }
}

// =============================================================================
// 10. RENDERIZADO: TARJETA PRODUCTO ESCANEADO Y ACTIVIDAD RECIENTE
// =============================================================================
function renderScannedProductCard(product) {
  const card = document.getElementById("scanned-product-card");
  card.classList.remove("hidden");

  const stock = Number(product.stockActual) || 0;
  const min = Number(product.stockMinimo) || 0;
  const isLow = stock <= min;
  const altCount = Array.isArray(product.codigosAlternativos) ? product.codigosAlternativos.length : 0;

  document.getElementById("sp-type-badge").textContent = product.tipoCodigo || "BARRAS";
  document.getElementById("sp-category").textContent = product.categoria || "Otros";
  const aliasBadge = document.getElementById("sp-aliases-badge");
  if (aliasBadge) {
    aliasBadge.textContent = `🔗 +${altCount} cód.`;
    aliasBadge.classList.toggle("hidden", altCount === 0);
  }
  document.getElementById("sp-code").textContent = product.codigo || product.id;
  document.getElementById("sp-name").textContent = product.nombre || "Sin nombre";
  document.getElementById("sp-stock").textContent = stock;
  document.getElementById("sp-stock-min").textContent = `Mín: ${min}`;
  document.getElementById("sp-price-b2c").textContent = formatCLP(product.precioVentaB2C);
  document.getElementById("sp-price-b2b").textContent = formatCLP(product.precioVentaB2B);
  document.getElementById("sp-cost").textContent = formatCLP(product.precioCosto);

  const stockBox = document.getElementById("sp-stock-box");
  const stockNum = document.getElementById("sp-stock");
  stockBox.className = `rounded-2xl p-3 border ${
    stock === 0
      ? "bg-rose-50 border-rose-300"
      : isLow
      ? "bg-amber-50 border-amber-300"
      : "bg-paper border-stone-200"
  }`;
  stockNum.className = `text-xl font-black ${
    stock === 0 ? "text-rose-600" : isLow ? "text-amber-700" : "text-stone-900"
  }`;
}

function renderRecentHomeMovements() {
  const container = document.getElementById("recent-movements-list");
  const items = state.todayMovements.slice(0, 6);

  if (items.length === 0) {
    container.innerHTML = `<p class="py-4 text-center text-xs text-stone-400">Aún no hay movimientos registrados hoy.</p>`;
    return;
  }

  container.innerHTML = items
    .map((m) => {
      const meta = MOVEMENT_META[m.tipo] || MOVEMENT_META.VENTA_B2C;
      const amountDisplay =
        m.tipo === "ENTRADA_STOCK" && (Number(m.montoTotal) || 0) === 0
          ? `<span class="text-sky-700 font-bold">+${m.cantidad} u.</span>`
          : `<span class="${meta.amountClass} font-extrabold">${meta.sign}${formatCLP(m.montoTotal)}</span>`;
      const actor = [m.usuarioNombre, m.dispositivoUsuario].filter(Boolean).join(" · ");

      return `
        <div class="py-2.5 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span class="px-1.5 py-0.5 text-[10px] font-bold rounded border ${meta.badge}">${meta.label}</span>
              <span class="text-[11px] text-stone-400 font-mono">${formatTimeFromTimestamp(m.fecha)}</span>
            </div>
            <p class="font-bold text-stone-800 text-xs sm:text-sm truncate mt-0.5">
              ${escapeHtml(m.productoNombre)} ${m.tipo !== "GASTO_OPERATIVO" ? `<span class="text-stone-400 font-normal">×${m.cantidad}</span>` : ""}
            </p>
          </div>
          <div class="text-right shrink-0">
            <div class="text-xs sm:text-sm">${amountDisplay}</div>
            <p class="text-[10px] text-stone-400 truncate max-w-[130px]">${escapeHtml(actor)}</p>
          </div>
        </div>`;
    })
    .join("");
}

// =============================================================================
// 11. INVENTARIO COMPLETO (RENDERIZADO + MARGEN + PREDICTOR + CRUD)
// =============================================================================
function computeMarginInfo(costo, venta) {
  const c = Math.max(0, Number(costo) || 0);
  const v = Math.max(0, Number(venta) || 0);
  const gain = v - c;
  const pct = v > 0 ? Math.round((gain / v) * 100) : 0;
  const threshold = state.financeConfig?.margenAlertaPct || 15;
  const isLoss = (c > 0 && v <= c) || gain < 0;
  const isLow = !isLoss && v > 0 && pct < threshold;
  return { gain, pct, isLoss, isLow };
}

function updateProductModalMarginPreview() {
  const box = document.getElementById("prod-margin-preview");
  if (!box) return;
  const costo = Number(document.getElementById("prod-costo")?.value) || 0;
  const b2c = Number(document.getElementById("prod-b2c")?.value) || 0;
  const rawB2B = document.getElementById("prod-b2b")?.value;
  const b2b = rawB2B === "" ? b2c : Number(rawB2B) || 0;

  if (!b2c && !costo) {
    box.className = "p-2.5 rounded-xl bg-paper border border-stone-200 text-xs font-bold text-stone-500 flex flex-wrap items-center justify-between gap-1";
    box.innerHTML = `<span>Margen B2C: —</span><span>Margen B2B: —</span>`;
    return;
  }

  const mB2C = computeMarginInfo(costo, b2c);
  const mB2B = computeMarginInfo(costo, b2b);

  const tone = mB2C.isLoss
    ? "bg-rose-50 border-rose-300 text-rose-800"
    : mB2C.isLow
    ? "bg-amber-50 border-amber-300 text-amber-900"
    : "bg-teal-50/70 border-teal-200 text-teal-900";

  box.className = `p-2.5 rounded-xl border text-xs font-bold flex flex-wrap items-center justify-between gap-1 ${tone}`;
  box.innerHTML = `
    <span>${mB2C.isLoss ? "🔴 Bajo costo" : mB2C.isLow ? "⚠️ Margen bajo" : "📈"} B2C: ${mB2C.gain >= 0 ? "+" : ""}${formatCLP(mB2C.gain)} (${mB2C.pct}%)</span>
    <span class="opacity-80">B2B: ${mB2B.gain >= 0 ? "+" : ""}${formatCLP(mB2B.gain)} (${mB2B.pct}%)</span>`;
}

function renderInventory() {
  const listEl = document.getElementById("inventory-list");
  const search = (document.getElementById("inv-search").value || "").trim().toLowerCase();
  const catFilter = document.getElementById("inv-filter-cat").value;
  const stockFilter = document.getElementById("inv-filter-stock").value;

  let lowCount = 0;
  let outCount = 0;
  let totalCostVal = 0;

  state.productsList.forEach((p) => {
    const s = Number(p.stockActual) || 0;
    const min = Number(p.stockMinimo) || 0;
    const cost = Number(p.precioCosto) || 0;
    if (s === 0) outCount++;
    else if (s <= min) lowCount++;
    totalCostVal += s * cost;
  });

  document.getElementById("inv-kpi-total").textContent = state.productsList.length;
  document.getElementById("inv-kpi-low").textContent = lowCount;
  document.getElementById("inv-kpi-out").textContent = outCount;
  document.getElementById("inv-kpi-value").textContent = formatCLP(totalCostVal);

  const filtered = state.productsList.filter((p) => {
    const s = Number(p.stockActual) || 0;
    const min = Number(p.stockMinimo) || 0;
    const mInfo = computeMarginInfo(p.precioCosto, p.precioVentaB2C);
    const vel = state.velocity30dMap.get(p.codigo);

    if (catFilter !== "ALL" && p.categoria !== catFilter) return false;
    if (stockFilter === "OUT" && s !== 0) return false;
    if (stockFilter === "LOW" && !(s > 0 && s <= min)) return false;
    if (stockFilter === "OK" && s <= min) return false;
    if (stockFilter === "LOW_MARGIN" && !(mInfo.isLoss || mInfo.isLow)) return false;
    if (stockFilter === "DORMANT" && !(s > 0 && (!vel || vel.unidades === 0))) return false;
    if (search) {
      const alts = Array.isArray(p.codigosAlternativos) ? p.codigosAlternativos.join(" ") : "";
      const hay = `${p.nombre || ""} ${p.codigo || ""} ${alts} ${p.categoria || ""}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `
      <div class="warm-card rounded-2xl p-8 text-center space-y-2">
        <p class="text-stone-600 text-sm font-bold">No se encontraron productos.</p>
        <p class="text-xs text-stone-400">Escanea un código nuevo, cambia el filtro o carga los ejemplos.</p>
      </div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((p) => {
      const stock = Number(p.stockActual) || 0;
      const min = Number(p.stockMinimo) || 0;
      const isOut = stock === 0;
      const isLow = stock > 0 && stock <= min;
      const mInfo = computeMarginInfo(p.precioCosto, p.precioVentaB2C);
      const vel = state.velocity30dMap.get(p.codigo);

      const stockBadge = isOut
        ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-extrabold bg-rose-100 text-rose-700 border border-rose-200">Agotado (0)</span>`
        : isLow
        ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-extrabold bg-amber-100 text-amber-800 border border-amber-300">⚠️ Bajo: ${stock}</span>`
        : `<span class="px-2 py-0.5 rounded-full text-[11px] font-extrabold bg-teal-50 text-teal-900 border border-teal-200">Stock: ${stock}</span>`;

      const marginBadge = mInfo.isLoss
        ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-rose-600 text-white">🔴 Bajo costo (${mInfo.pct}%)</span>`
        : mInfo.isLow
        ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300">⚠️ Margen ${mInfo.pct}% (${formatCLP(mInfo.gain)})</span>`
        : `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">Margen ${mInfo.pct}% (+${formatCLP(mInfo.gain)})</span>`;

      let velocityBadge = "";
      if (vel && vel.unidades > 0) {
        const daysLeft = Math.floor(stock / (vel.unidades / 30));
        if (daysLeft <= 7) {
          velocityBadge = `<span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-rose-50 text-rose-700 border border-rose-200">⏳ ~${daysLeft}d stock</span>`;
        } else if (daysLeft <= 15) {
          velocityBadge = `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">⏳ ~${daysLeft}d stock</span>`;
        }
      } else if (stock > 0 && state.last30DaysMovements.length > 0) {
        velocityBadge = `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-stone-100 text-stone-500 border border-stone-200">🧊 +30d sin venta</span>`;
      }

      const cardBorder = mInfo.isLoss || isOut ? "border-rose-300" : isLow || mInfo.isLow ? "border-amber-200" : "";

      const altCount = Array.isArray(p.codigosAlternativos) ? p.codigosAlternativos.length : 0;
      const aliasPill =
        altCount > 0
          ? `<span class="px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-amber-100 text-amber-900">🔗 +${altCount} cód.</span>`
          : "";

      return `
        <div class="warm-card rounded-2xl ${cardBorder} p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="min-w-0 space-y-1.5">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="px-1.5 py-0.5 rounded text-[10px] font-extrabold ${p.tipoCodigo === "QR" ? "bg-amber-700 text-white" : "bg-pine-900 text-paper"}">${escapeHtml(p.tipoCodigo || "BARRAS")}</span>
              <span class="px-2 py-0.5 rounded text-[10px] font-bold bg-sand text-stone-700">${escapeHtml(p.categoria || "Otros")}</span>
              ${aliasPill}
              <span class="font-mono text-[11px] text-stone-400">${escapeHtml(p.codigo)}</span>
            </div>
            <h3 class="font-extrabold text-stone-900 text-sm sm:text-base truncate">${escapeHtml(p.nombre)}</h3>
            <div class="flex flex-wrap items-center gap-1.5 text-xs">
              ${stockBadge}
              ${marginBadge}
              ${velocityBadge}
            </div>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
              <span class="text-stone-500">B2C: <strong class="text-teal-800">${formatCLP(p.precioVentaB2C)}</strong></span>
              <span class="text-stone-500">B2B: <strong class="text-amber-800">${formatCLP(p.precioVentaB2B)}</strong></span>
              <span class="text-stone-400">Costo: ${formatCLP(p.precioCosto)}</span>
            </div>
          </div>

          <div class="flex flex-wrap sm:flex-nowrap items-center gap-1.5 shrink-0">
            <button type="button" data-action="cart" data-code="${escapeHtml(p.codigo)}"
              class="px-2.5 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-pine-950 text-xs font-extrabold transition" title="Agregar al carrito">
              🛒 +1
            </button>
            <button type="button" data-action="operate" data-code="${escapeHtml(p.codigo)}"
              class="flex-1 sm:flex-none px-3 py-2 rounded-xl bg-teal-700 hover:bg-teal-800 text-white text-xs font-bold transition">
              Operar
            </button>
            <button type="button" data-action="qr" data-code="${escapeHtml(p.codigo)}"
              class="px-2.5 py-2 rounded-xl bg-sand hover:bg-stone-200 text-stone-800 text-xs font-bold transition">
              QR
            </button>
            <button type="button" data-action="edit" data-code="${escapeHtml(p.codigo)}"
              class="px-2.5 py-2 rounded-xl bg-paper hover:bg-stone-200 border border-stone-200 text-stone-700 text-xs font-bold transition">
              Editar
            </button>
            <button type="button" data-action="delete" data-code="${escapeHtml(p.codigo)}"
              class="px-2.5 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-600 text-xs font-bold transition" title="Eliminar producto">
              🗑
            </button>
          </div>
        </div>`;
    })
    .join("");
}

function setLookupBanner(status, message = "") {
  const banner = document.getElementById("prod-lookup-status");
  if (!banner) return;
  if (!status || !message) {
    banner.classList.add("hidden");
    return;
  }
  const styles = {
    loading: "bg-amber-50 border border-amber-200 text-amber-900",
    found: "bg-teal-50 border border-teal-200 text-teal-900",
    notfound: "bg-sand border border-stone-200 text-stone-600",
  };
  banner.className = `p-2.5 rounded-xl text-xs font-semibold flex items-center gap-2 ${styles[status] || styles.notfound}`;
  banner.textContent = message;
  banner.classList.remove("hidden");
}

function guessCategoryFromText(text = "") {
  const t = text.toLowerCase();
  if (/(bebida|cola|agua|jugo|néctar|cerveza|café|té|leche|drink|beverage|soda)/.test(t)) return "Bebidas";
  if (/(snack|papa|galleta|chocolate|dulce|pan|empanada|comida|food|cookie|chips)/.test(t)) return "Comida";
  if (/(cuaderno|libro|lápiz|lapiz|pluma|carpeta|agenda|tijera|pegamento|papel|destacador|marcador|regla|goma|estuche|escolar)/.test(t)) return "Librería";
  if (/(arroz|fideo|aceite|azúcar|sal|harina|conserva|abarrote)/.test(t)) return "Abarrotes";
  return "Artículos";
}

async function lookupProductInPublicCatalogs(code) {
  const clean = String(code || "").replace(/\D/g, "");
  if (clean.length < 8 || clean.length > 14 || !navigator.onLine) return null;

  const fetchJsonWithTimeout = async (url, ms = 4500) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) return null;
      return await res.json();
    } catch (_) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  // 1) Libros por ISBN-13 (978 / 979) -> Google Books + Open Library
  if (clean.length === 13 && (clean.startsWith("978") || clean.startsWith("979"))) {
    const gb = await fetchJsonWithTimeout(`https://www.googleapis.com/books/v1/volumes?q=isbn:${clean}`);
    const info = gb?.items?.[0]?.volumeInfo;
    if (info?.title) {
      const author = info.authors?.[0] ? ` — ${info.authors[0]}` : "";
      return {
        nombre: `${info.title}${author}`.slice(0, 150),
        categoria: "Librería",
        fuente: "Google Books",
      };
    }

    const ol = await fetchJsonWithTimeout(
      `https://openlibrary.org/api/books?bibkeys=ISBN:${clean}&format=json&jscmd=data`
    );
    const book = ol?.[`ISBN:${clean}`];
    if (book?.title) {
      const author = book.authors?.[0]?.name ? ` — ${book.authors[0].name}` : "";
      return {
        nombre: `${book.title}${author}`.slice(0, 150),
        categoria: "Librería",
        fuente: "Open Library",
      };
    }
  }

  // 2) Bebidas, snacks y abarrotes -> Open Food Facts (muy bueno con códigos 780 de Chile)
  const off = await fetchJsonWithTimeout(
    `https://world.openfoodfacts.org/api/v2/product/${clean}.json?fields=product_name,product_name_es,brands,quantity,categories`
  );
  if (off?.status === 1 && off.product) {
    const p = off.product;
    const baseName = (p.product_name_es || p.product_name || "").trim();
    const brand = (p.brands || "").split(",")[0].trim();
    const qty = (p.quantity || "").trim();
    const parts = [];
    if (baseName) parts.push(baseName);
    if (brand && !baseName.toLowerCase().includes(brand.toLowerCase())) parts.push(brand);
    if (qty && !baseName.toLowerCase().includes(qty.toLowerCase())) parts.push(qty);
    if (parts.length > 0) {
      return {
        nombre: parts.join(" ").slice(0, 150),
        categoria: guessCategoryFromText(`${baseName} ${p.categories || ""}`),
        fuente: "Open Food Facts",
      };
    }
  }

  // 3) Productos generales / papelería -> Open Products Facts
  const opf = await fetchJsonWithTimeout(
    `https://world.openproductsfacts.org/api/v2/product/${clean}.json?fields=product_name,brands,quantity,categories`
  );
  if (opf?.status === 1 && opf.product) {
    const p = opf.product;
    const baseName = (p.product_name || "").trim();
    const brand = (p.brands || "").split(",")[0].trim();
    const qty = (p.quantity || "").trim();
    const parts = [baseName, brand && !baseName.toLowerCase().includes(brand.toLowerCase()) ? brand : "", qty].filter(Boolean);
    if (parts.length > 0) {
      return {
        nombre: parts.join(" ").slice(0, 150),
        categoria: guessCategoryFromText(`${baseName} ${p.categories || ""}`),
        fuente: "Open Products Facts",
      };
    }
  }

  return null;
}

async function triggerProductLookup(code) {
  const clean = sanitizeCode(code);
  if (!clean || !/^\d{8,14}$/.test(clean)) {
    setLookupBanner("notfound", "Ingresa un código de barras numérico (8 a 14 dígitos) para buscarlo en catálogos públicos.");
    return;
  }

  setLookupBanner("loading", "🔍 Buscando producto automáticamente en catálogos globales (Libros, Bebidas, Productos)...");
  const result = await lookupProductInPublicCatalogs(clean);

  // Asegurar que seguimos en el mismo código
  if (sanitizeCode(document.getElementById("prod-codigo").value) !== clean) return;

  if (result) {
    const nameInput = document.getElementById("prod-nombre");
    if (!nameInput.value.trim()) {
      nameInput.value = result.nombre;
    }
    document.getElementById("prod-categoria").value = result.categoria;
    setLookupBanner("found", `✅ Encontrado en ${result.fuente}: "${result.nombre}". Solo falta poner tu stock y precios CLP.`);
    playBeep("success");
  } else {
    setLookupBanner(
      "notfound",
      "ℹ️ No aparece en catálogos públicos. Escribe el nombre una sola vez y quedará guardado para siempre en tu inventario."
    );
  }
}

function populateLinkExistingSelect(filterText = "") {
  const sel = document.getElementById("link-prod-select");
  if (!sel) return;
  const q = (filterText || "").trim().toLowerCase();
  const matches = state.productsList.filter((p) => {
    if (!q) return true;
    return `${p.nombre || ""} ${p.categoria || ""} ${p.codigo || ""}`.toLowerCase().includes(q);
  });

  if (matches.length === 0) {
    sel.innerHTML = `<option value="">Sin coincidencias...</option>`;
    return;
  }

  sel.innerHTML = matches
    .map(
      (p) =>
        `<option value="${escapeHtml(p.codigo)}">${escapeHtml(p.nombre)} — ${formatCLP(p.precioVentaB2C)} (Stock: ${p.stockActual})</option>`
    )
    .join("");
}

function renderProductAliasesList(product) {
  const countEl = document.getElementById("prod-aliases-count");
  const listEl = document.getElementById("prod-aliases-list");
  if (!countEl || !listEl) return;

  const aliases = Array.isArray(product?.codigosAlternativos) ? product.codigosAlternativos : [];
  countEl.textContent = aliases.length;

  if (aliases.length === 0) {
    listEl.innerHTML = `<span class="text-[11px] text-stone-400">Ningún código alternativo vinculado aún.</span>`;
    return;
  }

  listEl.innerHTML = aliases
    .map(
      (code) => `
      <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white border border-stone-300 font-mono text-[11px] font-bold text-stone-800">
        ${escapeHtml(code)}
        <button type="button" data-remove-alias="${escapeHtml(code)}" class="text-rose-500 hover:text-rose-700 font-black">✕</button>
      </span>`
    )
    .join("");
}

async function linkBarcodeToProduct(mainCode, rawNewCode) {
  const newCode = sanitizeCode(rawNewCode);
  if (!mainCode || !newCode) {
    showToast("Ingresa un código válido para vincular.", "warning");
    return false;
  }
  const targetProd = state.productsMap.get(mainCode);
  if (!targetProd) {
    showToast("Producto destino no encontrado.", "error");
    return false;
  }
  const existingOwner = findProductByAnyCode(newCode);
  if (existingOwner) {
    showToast(`El código ${newCode} ya pertenece a "${existingOwner.nombre}".`, "warning");
    return false;
  }
  const currentAlts = Array.isArray(targetProd.codigosAlternativos) ? targetProd.codigosAlternativos : [];
  if (currentAlts.length >= 100) {
    showToast("Máximo de 100 códigos vinculados alcanzado para este producto.", "warning");
    return false;
  }

  try {
    await updateDoc(doc(db, "productos", mainCode), {
      codigosAlternativos: arrayUnion(newCode),
      updatedAt: serverTimestamp(),
    });
    playBeep("success");
    vibrateFeedback(80);
    return true;
  } catch (err) {
    handleFirestoreError("vincular-codigo", err);
    return false;
  }
}

async function handleLinkCodeToExisting() {
  const newCode = sanitizeCode(document.getElementById("prod-codigo").value);
  const targetMainCode = document.getElementById("link-prod-select").value;
  if (!targetMainCode) {
    showToast("Selecciona el producto existente al que quieres vincular este código.", "warning");
    return;
  }
  const targetProd = state.productsMap.get(targetMainCode);
  const ok = await linkBarcodeToProduct(targetMainCode, newCode);
  if (!ok) return;

  closeModal("modal-producto");
  showToast(`🔗 Código vinculado a "${targetProd.nombre}". ¡Ya lo reconoce al instante!`);

  state.selectedProductCode = targetMainCode;
  renderScannedProductCard(targetProd);
  if (state.autoCartMode) {
    addToCart(targetProd, 1);
  }
}

async function handleAddManualAlias() {
  const mainCode = document.getElementById("prod-codigo").value;
  const input = document.getElementById("prod-add-alias-input");
  const ok = await linkBarcodeToProduct(mainCode, input.value);
  if (ok) {
    input.value = "";
    showToast("Código alternativo vinculado correctamente.");
  }
}

async function handleRemoveAlias(aliasCode) {
  const mainCode = document.getElementById("prod-codigo").value;
  if (!mainCode || !aliasCode) return;
  try {
    await updateDoc(doc(db, "productos", mainCode), {
      codigosAlternativos: arrayRemove(aliasCode),
      updatedAt: serverTimestamp(),
    });
    showToast(`Código ${aliasCode} desvinculado.`, "info");
  } catch (err) {
    handleFirestoreError("desvincular-codigo", err);
  }
}

function applyLastProductTemplate() {
  const tpl = state.lastProductTemplate;
  if (!tpl) return;
  document.getElementById("prod-categoria").value = tpl.categoria || "Librería";
  document.getElementById("prod-stock-min").value = Number(tpl.stockMinimo) || 5;
  document.getElementById("prod-costo").value = Number(tpl.precioCosto) || 0;
  document.getElementById("prod-b2c").value = Number(tpl.precioVentaB2C) || 0;
  document.getElementById("prod-b2b").value = Number(tpl.precioVentaB2B) || 0;
  updateProductModalMarginPreview();
  showToast("Precios y categoría repetidos del producto anterior.", "info");
}

function openProductModal(product = null, opts = {}) {
  const isEdit = Boolean(product);
  document.getElementById("prod-is-edit").value = isEdit ? "true" : "false";
  setLookupBanner("");

  const titleEl = document.getElementById("modal-prod-title");
  const subEl = document.getElementById("modal-prod-subtitle");
  const codeInput = document.getElementById("prod-codigo");
  const genBtn = document.getElementById("btn-gen-code");
  const lookupBtn = document.getElementById("btn-lookup-barcode");
  const linkBox = document.getElementById("link-existing-box");
  const aliasesSec = document.getElementById("prod-aliases-section");
  const repeatWrap = document.getElementById("prod-repeat-wrap");

  if (isEdit) {
    titleEl.textContent = "Editar Producto";
    subEl.textContent = `Editando código ${product.codigo}`;
    codeInput.value = product.codigo;
    codeInput.readOnly = true;
    codeInput.classList.add("bg-stone-100", "text-stone-500");
    genBtn.classList.add("hidden");
    lookupBtn.classList.add("hidden");
    linkBox.classList.add("hidden");
    repeatWrap.classList.add("hidden");
    aliasesSec.classList.remove("hidden");
    document.getElementById("prod-add-alias-input").value = "";
    renderProductAliasesList(product);

    document.getElementById("prod-tipo-codigo").value = product.tipoCodigo || "BARRAS";
    document.getElementById("prod-nombre").value = product.nombre || "";
    document.getElementById("prod-categoria").value = product.categoria || "Librería";
    document.getElementById("prod-stock").value = Number(product.stockActual) || 0;
    document.getElementById("prod-stock-min").value = Number(product.stockMinimo) || 5;
    document.getElementById("prod-costo").value = Number(product.precioCosto) || 0;
    document.getElementById("prod-b2c").value = Number(product.precioVentaB2C) || 0;
    document.getElementById("prod-b2b").value = Number(product.precioVentaB2B) || 0;
  } else {
    titleEl.textContent = opts.detectedNew ? "✨ Producto Nuevo Detectado" : "Nuevo Producto";
    subEl.textContent = opts.detectedNew
      ? "Vincúlalo a un producto existente arriba o créalo como producto nuevo."
      : "Ingresa o genera un código para agregar al inventario.";

    codeInput.value = opts.prefillCode || "";
    codeInput.readOnly = false;
    codeInput.classList.remove("bg-stone-100", "text-stone-500");
    genBtn.classList.remove("hidden");
    lookupBtn.classList.remove("hidden");
    aliasesSec.classList.add("hidden");

    // Mostrar bloque "Vincular a producto existente" si ya hay productos en el inventario
    if (state.productsList.length > 0) {
      linkBox.classList.remove("hidden");
      document.getElementById("link-prod-search").value = "";
      populateLinkExistingSelect("");
    } else {
      linkBox.classList.add("hidden");
    }

    // Mostrar botón "Repetir último precio/categoría" si hay plantilla previa
    if (state.lastProductTemplate) {
      repeatWrap.classList.remove("hidden");
      const t = state.lastProductTemplate;
      document.getElementById("prod-repeat-summary").textContent = `Último: ${t.categoria} · B2C ${formatCLP(t.precioVentaB2C)}`;
    } else {
      repeatWrap.classList.add("hidden");
    }

    document.getElementById("prod-tipo-codigo").value = opts.prefillType || "BARRAS";
    document.getElementById("prod-nombre").value = "";
    document.getElementById("prod-categoria").value = "Librería";
    document.getElementById("prod-stock").value = 1;
    document.getElementById("prod-stock-min").value = 5;
    document.getElementById("prod-costo").value = "";
    document.getElementById("prod-b2c").value = "";
    document.getElementById("prod-b2b").value = "";
  }

  updateProductModalMarginPreview();
  openModal("modal-producto");
  setTimeout(() => {
    (opts.prefillCode ? document.getElementById("prod-nombre") : codeInput).focus();
  }, 80);

  // Autocompletar nombre automáticamente si es un código de barras comercial nuevo
  if (!isEdit && opts.prefillCode && /^\d{8,14}$/.test(opts.prefillCode)) {
    triggerProductLookup(opts.prefillCode);
  }
}

async function handleProductFormSubmit(e) {
  e.preventDefault();

  const isEdit = document.getElementById("prod-is-edit").value === "true";
  const codigo = sanitizeCode(document.getElementById("prod-codigo").value);
  const nombre = document.getElementById("prod-nombre").value.trim();
  const tipoCodigo = document.getElementById("prod-tipo-codigo").value;
  const categoria = document.getElementById("prod-categoria").value;
  const stockActual = Math.max(0, Math.round(Number(document.getElementById("prod-stock").value) || 0));
  const stockMinimo = Math.max(0, Math.round(Number(document.getElementById("prod-stock-min").value) || 0));
  const precioCosto = Math.max(0, Math.round(Number(document.getElementById("prod-costo").value) || 0));
  const precioVentaB2C = Math.max(0, Math.round(Number(document.getElementById("prod-b2c").value) || 0));
  const rawB2B = document.getElementById("prod-b2b").value;
  const precioVentaB2B = rawB2B === "" ? precioVentaB2C : Math.max(0, Math.round(Number(rawB2B) || 0));

  if (!codigo || !nombre) {
    showToast("Código y nombre son obligatorios.", "warning");
    return;
  }
  const dupOwner = findProductByAnyCode(codigo);
  if (!isEdit && dupOwner) {
    showToast(`Este código ya pertenece a "${dupOwner.nombre}".`, "warning");
    return;
  }

  const payload = {
    nombre,
    codigo,
    tipoCodigo,
    categoria,
    stockActual,
    stockMinimo,
    precioCosto,
    precioVentaB2C,
    precioVentaB2B,
    updatedAt: serverTimestamp(),
  };

  try {
    await setDoc(doc(db, "productos", codigo), payload, { merge: isEdit });

    // Guardar plantilla para repetir rápido en el siguiente producto
    state.lastProductTemplate = { categoria, stockMinimo, precioCosto, precioVentaB2C, precioVentaB2B };
    try {
      localStorage.setItem("controlpos_last_prod_tpl", JSON.stringify(state.lastProductTemplate));
    } catch (_) {}

    closeModal("modal-producto");
    playBeep("success");
    showToast(isEdit ? "Producto actualizado en tiempo real." : `Producto "${nombre}" registrado.`);

    if (state.activeTab === "escaner") {
      state.selectedProductCode = codigo;
      renderScannedProductCard(payload);
    }
  } catch (err) {
    handleFirestoreError("guardar-producto", err);
  }
}

async function deleteProduct(codigo) {
  const prod = state.productsMap.get(codigo);
  if (!prod) return;
  if (!window.confirm(`¿Eliminar "${prod.nombre}" (${codigo}) del inventario?\n\nEl historial previo se mantiene intacto.`)) {
    return;
  }
  try {
    await deleteDoc(doc(db, "productos", codigo));
    if (state.selectedProductCode === codigo) {
      state.selectedProductCode = null;
      document.getElementById("scanned-product-card").classList.add("hidden");
    }
    state.cart = state.cart.filter((i) => i.codigo !== codigo);
    renderCart();
    showToast("Producto eliminado del catálogo.", "info");
  } catch (err) {
    handleFirestoreError("eliminar-producto", err);
  }
}

// =============================================================================
// 12. MODAL DE MOVIMIENTO INDIVIDUAL (VENTA, MERMA, REPOSICIÓN)
// =============================================================================
function openMovementModal(mode, product) {
  if (!product) return;

  document.getElementById("mov-mode").value = mode;
  document.getElementById("mov-prod-codigo").value = product.codigo;
  document.getElementById("mov-cantidad").value = 1;
  document.getElementById("mov-cliente-empresa").value = "";
  document.getElementById("mov-rut-cliente").value = "";
  document.getElementById("mov-b2b-factura").value = "";
  document.getElementById("mov-doc-ref").value = "";
  document.getElementById("mov-nota").value = "";

  const titleEl = document.getElementById("mov-modal-title");
  const prodEl = document.getElementById("mov-modal-product");
  const saleToggle = document.getElementById("mov-sale-type-wrap");
  const b2bFields = document.getElementById("mov-b2b-fields");
  const mermaWrap = document.getElementById("mov-merma-reason-wrap");
  const restockWrap = document.getElementById("mov-restock-cost-wrap");
  const docRefWrap = document.getElementById("mov-docref-wrap");
  const priceLabel = document.getElementById("mov-unit-price-label");
  const priceInput = document.getElementById("mov-precio-unitario");
  const submitBtn = document.getElementById("btn-submit-movimiento");

  prodEl.textContent = `${product.nombre} · Stock actual: ${product.stockActual}`;
  saleToggle.classList.add("hidden");
  b2bFields.classList.add("hidden");
  mermaWrap.classList.add("hidden");
  restockWrap.classList.add("hidden");
  docRefWrap.classList.remove("hidden");
  const payWrap = document.getElementById("mov-pay-method-wrap");
  setMovPayMethod("EFECTIVO");

  if (mode === "VENTA") {
    titleEl.textContent = "Registrar Venta Rápida";
    saleToggle.classList.remove("hidden");
    payWrap.classList.remove("hidden");
    priceLabel.textContent = "Precio Venta Unit. (CLP)";
    setSaleChannel("B2C", product);
    submitBtn.className = "flex-[2] py-3 rounded-xl bg-teal-700 hover:bg-teal-800 text-white text-sm font-extrabold shadow-xs";
    submitBtn.textContent = "Confirmar Venta";
  } else if (mode === "GASTO_INVENTARIO") {
    titleEl.textContent = "Salida como Gasto / Merma";
    mermaWrap.classList.remove("hidden");
    payWrap.classList.add("hidden");
    priceLabel.textContent = "Costo Unit. (CLP)";
    priceInput.value = Number(product.precioCosto) || 0;
    submitBtn.className = "flex-[2] py-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-sm font-extrabold shadow-xs";
    submitBtn.textContent = "Registrar Salida";
  } else {
    titleEl.textContent = "Entrada de Stock (Reposición)";
    restockWrap.classList.remove("hidden");
    payWrap.classList.remove("hidden");
    document.getElementById("mov-restock-as-expense").checked = true;
    priceLabel.textContent = "Costo Compra Unit. (CLP)";
    priceInput.value = Number(product.precioCosto) || 0;
    submitBtn.className = "flex-[2] py-3 rounded-xl bg-sky-700 hover:bg-sky-800 text-white text-sm font-extrabold shadow-xs";
    submitBtn.textContent = "Sumar al Inventario";
  }

  updateMovementTotalPreview();
  openModal("modal-movimiento");
}

function setSaleChannel(channel, productOverride = null) {
  state.saleChannel = channel;
  const code = document.getElementById("mov-prod-codigo").value;
  const product = productOverride || state.productsMap.get(code);

  const btnB2C = document.getElementById("btn-sale-b2c");
  const btnB2B = document.getElementById("btn-sale-b2b");
  const b2bFields = document.getElementById("mov-b2b-fields");
  const docRefWrap = document.getElementById("mov-docref-wrap");
  const priceInput = document.getElementById("mov-precio-unitario");

  if (channel === "B2C") {
    btnB2C.className = "py-2 rounded-lg text-xs sm:text-sm font-extrabold bg-white text-teal-800 shadow-xs transition";
    btnB2B.className = "py-2 rounded-lg text-xs sm:text-sm font-bold text-stone-500 hover:text-stone-800 transition";
    b2bFields.classList.add("hidden");
    docRefWrap.classList.remove("hidden");
    if (product) priceInput.value = Number(product.precioVentaB2C) || 0;
  } else {
    btnB2B.className = "py-2 rounded-lg text-xs sm:text-sm font-extrabold bg-white text-amber-800 shadow-xs transition";
    btnB2C.className = "py-2 rounded-lg text-xs sm:text-sm font-bold text-stone-500 hover:text-stone-800 transition";
    b2bFields.classList.remove("hidden");
    docRefWrap.classList.add("hidden");
    if (product) priceInput.value = Number(product.precioVentaB2B) || Number(product.precioVentaB2C) || 0;
  }
  updateMovementTotalPreview();
}

function updateMovementTotalPreview() {
  const mode = document.getElementById("mov-mode").value;
  const qty = Math.max(1, Math.round(Number(document.getElementById("mov-cantidad").value) || 1));
  const unitPrice = Math.max(0, Math.round(Number(document.getElementById("mov-precio-unitario").value) || 0));
  const asExpense = document.getElementById("mov-restock-as-expense").checked;
  const total = mode === "ENTRADA_STOCK" && !asExpense ? 0 : qty * unitPrice;

  const preview = document.getElementById("mov-total-preview");
  preview.textContent = formatCLP(total);
  preview.className = `text-2xl font-black ${
    mode === "VENTA" ? "text-amber-300" : mode === "GASTO_INVENTARIO" ? "text-rose-400" : "text-sky-300"
  }`;
}

async function handleMovementSubmit(e) {
  e.preventDefault();
  const mode = document.getElementById("mov-mode").value;
  const codigo = document.getElementById("mov-prod-codigo").value;
  const qty = Math.max(1, Math.round(Number(document.getElementById("mov-cantidad").value) || 1));
  const unitPrice = Math.max(0, Math.round(Number(document.getElementById("mov-precio-unitario").value) || 0));

  let tipo = mode;
  let montoTotal = qty * unitPrice;
  let metodoPago = state.movPayMethod || "EFECTIVO";
  let clienteEmpresa = "";
  let rutCliente = "";
  let documentoRef = document.getElementById("mov-doc-ref").value.trim();
  let nota = document.getElementById("mov-nota").value.trim();

  if (mode === "VENTA") {
    tipo = state.saleChannel === "B2B" ? "VENTA_B2B" : "VENTA_B2C";
    if (tipo === "VENTA_B2B") {
      clienteEmpresa = document.getElementById("mov-cliente-empresa").value.trim();
      rutCliente = document.getElementById("mov-rut-cliente").value.trim();
      documentoRef = document.getElementById("mov-b2b-factura").value.trim();
    }
  } else if (mode === "GASTO_INVENTARIO") {
    metodoPago = "NO_APLICA";
    const motivo = document.getElementById("mov-merma-motivo").value;
    nota = nota ? `${motivo} - ${nota}` : motivo;
  } else if (mode === "ENTRADA_STOCK") {
    if (!document.getElementById("mov-restock-as-expense").checked) {
      montoTotal = 0;
      metodoPago = "NO_APLICA";
    } else if (!nota) {
      nota = "Reposición con costo registrado";
    }
  }

  const submitBtn = document.getElementById("btn-submit-movimiento");
  submitBtn.disabled = true;

  try {
    await executeStockOperation({
      codigo,
      tipo,
      cantidad: qty,
      montoTotal,
      metodoPago,
      clienteEmpresa,
      rutCliente,
      documentoRef,
      nota,
    });
    closeModal("modal-movimiento");
    playBeep("success");
    vibrateFeedback(80);
    showToast(`${MOVEMENT_META[tipo]?.label || "Operación"} registrada (${qty} u. · ${formatCLP(montoTotal)}).`);
  } catch (err) {
    playBeep("error");
    showToast(err.message || "No se pudo completar la operación.", "error");
  } finally {
    submitBtn.disabled = false;
  }
}

// =============================================================================
// 13. GASTOS OPERATIVOS EXTERNOS
// =============================================================================
async function handleOperationalExpenseSubmit(e) {
  e.preventDefault();
  const categoria = document.getElementById("op-categoria").value;
  const descripcion = document.getElementById("op-descripcion").value.trim();
  const monto = Math.max(1, Math.round(Number(document.getElementById("op-monto").value) || 0));
  const documentoRef = document.getElementById("op-docref").value.trim();
  const metodoPago = document.getElementById("op-metodo-pago").value || "EFECTIVO";
  const nota = document.getElementById("op-nota").value.trim();

  if (!descripcion || monto <= 0) {
    showToast("Ingresa descripción y monto mayor a $0.", "warning");
    return;
  }

  try {
    await addDoc(
      collection(db, "movimientos"),
      buildMovementDoc({
        now: new Date(),
        tipo: "GASTO_OPERATIVO",
        productoCodigo: "",
        productoNombre: `${categoria}: ${descripcion}`,
        cantidad: 1,
        montoTotal: monto,
        metodoPago,
        documentoRef,
        nota,
      })
    );
    e.target.reset();
    closeModal("modal-gasto-operativo");
    playBeep("success");
    showToast(`Gasto operativo registrado (${formatCLP(monto)}).`);
  } catch (err) {
    handleFirestoreError("gasto-operativo", err);
  }
}

// =============================================================================
// 14. FINANZAS MENSUALES, PUNTO DE EQUILIBRIO, RENTABILIDAD Y SALUD DE STOCK
// =============================================================================
function renderBreakEven({ ingresosTotales, utilidadBruta, gastosOp }) {
  const metaGuardada = Number(state.financeConfig?.gastosFijosMeta) || 0;
  const target = Math.max(metaGuardada, gastosOp);
  const avgMarginPct = ingresosTotales > 0 ? Math.round((utilidadBruta / ingresosTotales) * 100) : 0;

  document.getElementById("pe-gross-profit").textContent = formatCLP(utilidadBruta);
  document.getElementById("pe-avg-margin").textContent = `(${avgMarginPct}% margen prom.)`;
  document.getElementById("pe-fixed-target").textContent = formatCLP(target);

  const bar = document.getElementById("pe-progress-bar");
  const badge = document.getElementById("pe-status-badge");
  const msg = document.getElementById("pe-message");

  if (target <= 0) {
    bar.style.width = "0%";
    bar.className = "h-full bg-stone-400 rounded-full transition-all duration-500";
    badge.textContent = "Sin meta";
    badge.className = "px-2.5 py-1 rounded-full text-[11px] font-black bg-sand text-stone-600";
    msg.textContent = "Ingresa tu meta de gastos fijos mensuales abajo (arriendo, luz, sueldos) para medir tu punto de equilibrio.";
    return;
  }

  const rawPct = Math.round((Math.max(0, utilidadBruta) / target) * 100);
  const clampedPct = Math.min(100, Math.max(0, rawPct));
  bar.style.width = `${clampedPct}%`;

  if (utilidadBruta >= target) {
    const excedente = utilidadBruta - target;
    bar.className = "h-full bg-teal-600 rounded-full transition-all duration-500";
    badge.textContent = `🎉 ${rawPct}% cubierto`;
    badge.className = "px-2.5 py-1 rounded-full text-[11px] font-black bg-teal-100 text-teal-900";
    msg.textContent = `¡Punto de equilibrio superado! Ya cubriste tus gastos fijos del mes y llevas +${formatCLP(excedente)} de utilidad libre.`;
  } else {
    const faltanteUtilidad = target - Math.max(0, utilidadBruta);
    const ventasNecesarias = avgMarginPct > 5 ? Math.ceil(faltanteUtilidad / (avgMarginPct / 100)) : 0;
    bar.className = `h-full rounded-full transition-all duration-500 ${clampedPct >= 70 ? "bg-amber-500" : "bg-orange-500"}`;
    badge.textContent = `${clampedPct}% cubierto`;
    badge.className = "px-2.5 py-1 rounded-full text-[11px] font-black bg-amber-100 text-amber-900";
    msg.textContent =
      ventasNecesarias > 0
        ? `Te faltan ${formatCLP(faltanteUtilidad)} de utilidad bruta (≈ ${formatCLP(ventasNecesarias)} en ventas a tu margen promedio del ${avgMarginPct}%).`
        : `Te faltan ${formatCLP(faltanteUtilidad)} de utilidad bruta para cubrir tus gastos fijos del mes.`;
  }
}

async function handleSavePeMeta(e) {
  e.preventDefault();
  const meta = Math.max(0, Math.round(Number(document.getElementById("pe-meta-input").value) || 0));
  try {
    await setDoc(doc(db, "config", "finanzas"), {
      gastosFijosMeta: meta,
      margenAlertaPct: state.financeConfig?.margenAlertaPct || 15,
      updatedBy: getCurrentUserName(),
      updatedAt: serverTimestamp(),
    });
    playBeep("success");
    showToast(`Meta de gastos fijos guardada (${formatCLP(meta)}).`);
  } catch (err) {
    handleFirestoreError("config-finanzas", err);
  }
}

function renderStockPredictor() {
  const container = document.getElementById("stock-predictor-list");
  const countPill = document.getElementById("predictor-urgent-count");
  if (!container) return;

  const predictions = [];
  state.productsList.forEach((p) => {
    const vel = state.velocity30dMap.get(p.codigo);
    if (!vel || vel.unidades <= 0) return;

    const stock = Number(p.stockActual) || 0;
    const dailyRate = vel.unidades / 30;
    const weeklyRate = (dailyRate * 7).toFixed(1);
    const daysLeft = Math.floor(stock / dailyRate);
    const suggestedOrder = Math.max(0, Math.ceil(dailyRate * 30) - stock);
    const estCost = suggestedOrder * (Number(p.precioCosto) || 0);

    predictions.push({
      producto: p,
      stock,
      unidades30d: vel.unidades,
      weeklyRate,
      daysLeft,
      suggestedOrder,
      estCost,
    });
  });

  predictions.sort((a, b) => a.daysLeft - b.daysLeft || b.unidades30d - a.unidades30d);

  const urgentCount = predictions.filter((x) => x.daysLeft <= 10).length;
  if (countPill) {
    countPill.textContent = urgentCount > 0 ? `⚠️ ${urgentCount} urgentes` : `${predictions.length} activos`;
    countPill.className =
      urgentCount > 0
        ? "px-2.5 py-1 rounded-full text-[11px] font-black bg-rose-100 text-rose-800"
        : "px-2.5 py-1 rounded-full text-[11px] font-black bg-teal-50 text-teal-900";
  }

  if (predictions.length === 0) {
    container.innerHTML = `<p class="p-6 text-center text-xs text-stone-400">Registra ventas para predecir cuántos días te alcanza el stock de cada producto.</p>`;
    return;
  }

  container.innerHTML = predictions
    .slice(0, 12)
    .map((item) => {
      const p = item.producto;
      const badge =
        item.daysLeft === 0
          ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-black bg-rose-600 text-white">🔴 Agotado</span>`
          : item.daysLeft <= 7
          ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-black bg-rose-100 text-rose-800 border border-rose-200">⏳ ~${item.daysLeft} días</span>`
          : item.daysLeft <= 15
          ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-extrabold bg-amber-100 text-amber-900 border border-amber-200">⏳ ~${item.daysLeft} días</span>`
          : `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-teal-50 text-teal-900 border border-teal-200">✅ ~${item.daysLeft} días</span>`;

      const suggestText =
        item.suggestedOrder > 0
          ? `Pedir +${item.suggestedOrder} u. (${formatCLP(item.estCost)})`
          : "Stock cubierto para 30 días";

      return `
        <div class="p-3.5 sm:px-5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-paper/60">
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center gap-1.5">
              ${badge}
              <span class="text-[11px] font-bold text-stone-500">Ritmo: ${item.weeklyRate} u./sem · Stock: ${item.stock}</span>
            </div>
            <p class="font-extrabold text-sm text-stone-900 truncate">${escapeHtml(p.nombre)}</p>
            <p class="text-[11px] text-stone-500">${suggestText}</p>
          </div>
          <button type="button" data-predict-restock="${escapeHtml(p.codigo)}"
            class="px-3 py-1.5 rounded-xl bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-900 text-xs font-extrabold shrink-0 transition">
            📦 Reponer
          </button>
        </div>`;
    })
    .join("");
}

function renderInventoryHealth() {
  const listEl = document.getElementById("inventory-health-list");
  const summaryBar = document.getElementById("dormant-summary-bar");
  const capitalEl = document.getElementById("dormant-capital-total");
  if (!listEl) return;

  if (state.healthTab === "dormant") {
    summaryBar.classList.remove("hidden");
    const dormant = [];
    let totalTrapped = 0;

    state.productsList.forEach((p) => {
      const stock = Number(p.stockActual) || 0;
      const vel = state.velocity30dMap.get(p.codigo);
      if (stock > 0 && (!vel || vel.unidades === 0)) {
        const trapped = stock * (Number(p.precioCosto) || 0);
        totalTrapped += trapped;
        dormant.push({ producto: p, stock, trapped });
      }
    });

    dormant.sort((a, b) => b.trapped - a.trapped || b.stock - a.stock);
    capitalEl.textContent = formatCLP(totalTrapped);

    if (dormant.length === 0) {
      listEl.innerHTML = `<p class="p-6 text-center text-xs text-teal-800 font-bold">✅ ¡Excelente! Todo tu inventario con stock tuvo ventas en los últimos 30 días.</p>`;
      return;
    }

    listEl.innerHTML = dormant
      .slice(0, 15)
      .map(
        ({ producto: p, stock, trapped }) => `
        <div class="p-3.5 sm:px-5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-paper/60">
          <div class="min-w-0">
            <p class="font-extrabold text-sm text-stone-900 truncate">${escapeHtml(p.nombre)}</p>
            <p class="text-xs text-stone-500">Stock parado: <strong>${stock} u.</strong> · Capital estancado: <strong class="text-amber-800">${formatCLP(trapped)}</strong></p>
          </div>
          <button type="button" data-health-edit="${escapeHtml(p.codigo)}"
            class="px-3 py-1.5 rounded-xl bg-amber-50 hover:bg-amber-100 border border-amber-200 text-amber-900 text-xs font-extrabold shrink-0 transition">
            🏷️ Editar / Oferta
          </button>
        </div>`
      )
      .join("");
  } else {
    summaryBar.classList.add("hidden");
    const alerts = [];

    state.productsList.forEach((p) => {
      const m = computeMarginInfo(p.precioCosto, p.precioVentaB2C);
      if (m.isLoss || m.isLow) {
        alerts.push({ producto: p, margin: m });
      }
    });

    alerts.sort((a, b) => a.margin.pct - b.margin.pct);

    if (alerts.length === 0) {
      listEl.innerHTML = `<p class="p-6 text-center text-xs text-teal-800 font-bold">✅ ¡Súper! Ningún producto tiene margen bajo (&lt;${state.financeConfig.margenAlertaPct || 15}%) ni precio bajo costo.</p>`;
      return;
    }

    listEl.innerHTML = alerts
      .slice(0, 15)
      .map(
        ({ producto: p, margin: m }) => `
        <div class="p-3.5 sm:px-5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-paper/60">
          <div class="min-w-0 space-y-0.5">
            <div class="flex items-center gap-1.5">
              <span class="px-2 py-0.5 rounded-full text-[10px] font-black ${m.isLoss ? "bg-rose-600 text-white" : "bg-amber-100 text-amber-900"}">
                ${m.isLoss ? `🔴 Pérdida (${m.pct}%)` : `⚠️ Margen ${m.pct}%`}
              </span>
              <span class="text-xs text-stone-500">Costo ${formatCLP(p.precioCosto)} → B2C ${formatCLP(p.precioVentaB2C)}</span>
            </div>
            <p class="font-extrabold text-sm text-stone-900 truncate">${escapeHtml(p.nombre)}</p>
          </div>
          <button type="button" data-health-edit="${escapeHtml(p.codigo)}"
            class="px-3 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-800 text-xs font-extrabold shrink-0 transition">
            ✏️ Ajustar Precio
          </button>
        </div>`
      )
      .join("");
  }
}

function renderFinances() {
  const movs = state.monthMovements;

  let b2cTotal = 0;
  let b2bTotal = 0;
  let gastosInvMerma = 0;
  let gastosReposicion = 0;
  let gastosOp = 0;
  let costoMercaderiaVendida = 0;

  const dailyIncome = {};
  const dailyExpense = {};
  const sellersMap = new Map();

  movs.forEach((m) => {
    const monto = Number(m.montoTotal) || 0;
    const qty = Number(m.cantidad) || 0;
    const dayKey = (m.fechaDia || "").slice(8, 10) || "01";

    if (m.tipo === "VENTA_B2C") {
      b2cTotal += monto;
      dailyIncome[dayKey] = (dailyIncome[dayKey] || 0) + monto;
    } else if (m.tipo === "VENTA_B2B") {
      b2bTotal += monto;
      dailyIncome[dayKey] = (dailyIncome[dayKey] || 0) + monto;
    } else if (m.tipo === "GASTO_INVENTARIO") {
      gastosInvMerma += monto;
      dailyExpense[dayKey] = (dailyExpense[dayKey] || 0) + monto;
    } else if (m.tipo === "ENTRADA_STOCK" && monto > 0) {
      gastosReposicion += monto;
      dailyExpense[dayKey] = (dailyExpense[dayKey] || 0) + monto;
    } else if (m.tipo === "GASTO_OPERATIVO") {
      gastosOp += monto;
      dailyExpense[dayKey] = (dailyExpense[dayKey] || 0) + monto;
    }

    if (m.tipo === "VENTA_B2C" || m.tipo === "VENTA_B2B") {
      const prod = state.productsMap.get(m.productoCodigo);
      const unitCost = prod ? Number(prod.precioCosto) || 0 : 0;
      const lineCost = unitCost * qty;
      costoMercaderiaVendida += lineCost;

      const key = m.productoCodigo || m.productoNombre;
      const prev = sellersMap.get(key) || {
        codigo: m.productoCodigo || "",
        nombre: m.productoNombre || key,
        unidades: 0,
        monto: 0,
        costoTotal: 0,
      };
      prev.unidades += qty;
      prev.monto += monto;
      prev.costoTotal += lineCost;
      sellersMap.set(key, prev);
    }
  });

  const ingresosTotales = b2cTotal + b2bTotal;
  const utilidadBruta = ingresosTotales - costoMercaderiaVendida;
  const gastosInvTotal = gastosInvMerma + gastosReposicion;
  const gastosTotales = gastosInvTotal + gastosOp;
  const gananciaNeta = ingresosTotales - gastosTotales;
  const margen = ingresosTotales > 0 ? Math.round((gananciaNeta / ingresosTotales) * 100) : 0;

  document.getElementById("fin-ingresos-total").textContent = formatCLP(ingresosTotales);
  document.getElementById("fin-ingresos-b2c").textContent = formatCLP(b2cTotal);
  document.getElementById("fin-ingresos-b2b").textContent = formatCLP(b2bTotal);
  document.getElementById("fin-gastos-total").textContent = formatCLP(gastosTotales);
  document.getElementById("fin-gastos-inv").textContent = formatCLP(gastosInvTotal);
  document.getElementById("fin-gastos-op").textContent = formatCLP(gastosOp);

  const netoEl = document.getElementById("fin-neto-total");
  netoEl.textContent = formatCLP(gananciaNeta);
  netoEl.className = `text-2xl font-black mt-1 ${gananciaNeta >= 0 ? "text-teal-800" : "text-rose-600"}`;
  document.getElementById("fin-margen-pct").textContent = `${margen}%`;

  // Render Punto de Equilibrio del Mes
  renderBreakEven({ ingresosTotales, utilidadBruta, gastosOp });

  const sortBy = document.getElementById("top-sellers-sort").value;
  const sellers = Array.from(sellersMap.values())
    .map((s) => ({
      ...s,
      utilidad: s.monto - s.costoTotal,
      margenPct: s.monto > 0 ? Math.round(((s.monto - s.costoTotal) / s.monto) * 100) : 0,
    }))
    .sort((a, b) =>
      sortBy === "unidades"
        ? b.unidades - a.unidades
        : sortBy === "monto"
        ? b.monto - a.monto
        : b.utilidad - a.utilidad
    );

  const tbody = document.getElementById("top-sellers-tbody");
  if (sellers.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="px-4 py-6 text-center text-stone-400">Sin ventas registradas en este mes.</td></tr>`;
  } else {
    tbody.innerHTML = sellers
      .slice(0, 15)
      .map((item, idx) => {
        const prod = state.productsMap.get(item.codigo);
        const stockText = prod
          ? prod.stockActual <= prod.stockMinimo
            ? `<span class="text-rose-600 font-extrabold">⚠️ ${prod.stockActual}</span>`
            : `<span class="text-teal-800 font-bold">${prod.stockActual}</span>`
          : `<span class="text-stone-400">—</span>`;

        const utilClass = item.utilidad <= 0 ? "text-rose-600" : item.margenPct < 15 ? "text-amber-700" : "text-emerald-700";

        return `
          <tr class="hover:bg-paper/70">
            <td class="px-3 sm:px-4 py-2.5 font-extrabold text-stone-400">${idx + 1}</td>
            <td class="px-3 sm:px-4 py-2.5">
              <div class="font-bold text-stone-900">${escapeHtml(item.nombre)}</div>
              <div class="text-[10px] font-mono text-stone-400">${escapeHtml(item.codigo)}</div>
            </td>
            <td class="px-3 py-2.5 text-right font-extrabold text-stone-800">${item.unidades}</td>
            <td class="px-3 py-2.5 text-right font-bold text-stone-700">${formatCLP(item.monto)}</td>
            <td class="px-3 py-2.5 text-right">
              <div class="font-black ${utilClass}">${formatCLP(item.utilidad)}</div>
              <div class="text-[10px] font-bold text-stone-400">${item.margenPct}% mg.</div>
            </td>
            <td class="px-3 sm:px-4 py-2.5 text-right">${stockText}</td>
          </tr>`;
      })
      .join("");
  }

  renderStockPredictor();
  renderInventoryHealth();

  if (state.activeTab === "finanzas") {
    renderFinanceChart({
      dailyIncome,
      dailyExpense,
      b2cTotal,
      b2bTotal,
      gastosInvMerma,
      gastosReposicion,
      gastosOp,
    });
  }
}

function renderFinanceChart(metrics) {
  if (typeof Chart === "undefined") return;
  const canvas = document.getElementById("finance-chart");
  if (!canvas) return;

  if (state.financeChart) {
    state.financeChart.destroy();
    state.financeChart = null;
  }

  const ctx = canvas.getContext("2d");

  if (state.chartMode === "daily") {
    const daysSet = new Set([...Object.keys(metrics.dailyIncome), ...Object.keys(metrics.dailyExpense)]);
    const sortedDays = Array.from(daysSet).sort();
    const labels = sortedDays.length > 0 ? sortedDays.map((d) => `Día ${d}`) : ["Sin datos"];
    const incData = sortedDays.length > 0 ? sortedDays.map((d) => metrics.dailyIncome[d] || 0) : [0];
    const expData = sortedDays.length > 0 ? sortedDays.map((d) => metrics.dailyExpense[d] || 0) : [0];

    state.financeChart = new Chart(ctx, {
      type: "bar",
      data: {
        labels,
        datasets: [
          { label: "Ingresos (CLP)", data: incData, backgroundColor: "rgba(15, 118, 110, 0.85)", borderRadius: 6 },
          { label: "Gastos (CLP)", data: expData, backgroundColor: "rgba(225, 29, 72, 0.78)", borderRadius: 6 },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: "bottom", labels: { boxWidth: 12, font: { weight: "bold" } } },
          tooltip: { callbacks: { label: (item) => `${item.dataset.label}: ${formatCLP(item.raw)}` } },
        },
        scales: { y: { beginAtZero: true, ticks: { callback: (val) => formatCLP(val) } } },
      },
    });
  } else {
    state.financeChart = new Chart(ctx, {
      type: "bar",
      data: {
        labels: ["Ventas B2C", "Ventas B2B", "Mermas/Salidas", "Compras Stock", "Gastos Operat."],
        datasets: [
          {
            label: "Monto Mensual (CLP)",
            data: [
              metrics.b2cTotal,
              metrics.b2bTotal,
              metrics.gastosInvMerma,
              metrics.gastosReposicion,
              metrics.gastosOp,
            ],
            backgroundColor: [
              "rgba(15, 118, 110, 0.88)",
              "rgba(217, 119, 6, 0.88)",
              "rgba(225, 29, 72, 0.82)",
              "rgba(2, 132, 199, 0.82)",
              "rgba(234, 88, 12, 0.82)",
            ],
            borderRadius: 8,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: (item) => formatCLP(item.raw) } },
        },
        scales: { y: { beginAtZero: true, ticks: { callback: (val) => formatCLP(val) } } },
      },
    });
  }
}

// =============================================================================
// 15. CIERRE DIARIO + ARQUEO DE CAJA + WHATSAPP + CSV
// =============================================================================
function computeDailyStats(movs) {
  let b2c = 0;
  let b2b = 0;
  let gastosInv = 0;
  let gastosOp = 0;
  let gastosReposicion = 0;
  let reposicionUnidades = 0;

  let ventasEfectivo = 0;
  let ventasTarjeta = 0;
  let ventasTransferencia = 0;
  let gastosEfectivo = 0;

  movs.forEach((m) => {
    const monto = Number(m.montoTotal) || 0;
    const pay = m.metodoPago || "EFECTIVO";

    if (m.tipo === "VENTA_B2C" || m.tipo === "VENTA_B2B") {
      if (m.tipo === "VENTA_B2C") b2c += monto;
      else b2b += monto;

      if (pay === "TARJETA") ventasTarjeta += monto;
      else if (pay === "TRANSFERENCIA") ventasTransferencia += monto;
      else ventasEfectivo += monto;
    } else if (m.tipo === "GASTO_INVENTARIO") {
      gastosInv += monto;
    } else if (m.tipo === "GASTO_OPERATIVO") {
      gastosOp += monto;
      if (pay === "EFECTIVO") gastosEfectivo += monto;
    } else if (m.tipo === "ENTRADA_STOCK") {
      reposicionUnidades += Number(m.cantidad) || 0;
      if (monto > 0) {
        gastosReposicion += monto;
        if (pay === "EFECTIVO") gastosEfectivo += monto;
      }
    }
  });

  const totalVendido = b2c + b2b;
  const totalGastos = gastosInv + gastosOp + gastosReposicion;
  return {
    b2c,
    b2b,
    totalVendido,
    gastosInv,
    gastosOp,
    gastosReposicion,
    totalGastos,
    balanceNeto: totalVendido - totalGastos,
    reposicionUnidades,
    ventasEfectivo,
    ventasTarjeta,
    ventasTransferencia,
    gastosEfectivo,
    count: movs.length,
  };
}

function renderCashReconciliation(statsOverride = null) {
  const stats = statsOverride || computeDailyStats(state.dailyMovements);
  document.getElementById("day-pay-efectivo").textContent = formatCLP(stats.ventasEfectivo);
  document.getElementById("day-pay-tarjeta").textContent = formatCLP(stats.ventasTarjeta);
  document.getElementById("day-pay-transferencia").textContent = formatCLP(stats.ventasTransferencia);

  const fondo = Math.max(0, Math.round(Number(document.getElementById("arqueo-fondo-inicial")?.value) || 0));
  const rawContado = document.getElementById("arqueo-efectivo-contado")?.value ?? "";
  const esperado = fondo + stats.ventasEfectivo - stats.gastosEfectivo;

  document.getElementById("arqueo-gastos-efectivo").textContent = formatCLP(stats.gastosEfectivo);
  document.getElementById("arqueo-esperado").textContent = formatCLP(esperado);

  const diffEl = document.getElementById("arqueo-diferencia");
  const pill = document.getElementById("arqueo-status-pill");

  if (rawContado === "") {
    diffEl.textContent = "—";
    diffEl.className = "text-base font-black text-stone-400";
    pill.textContent = "Sin conteo final";
    pill.className = "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-sand text-stone-600";
    return;
  }

  const contado = Math.max(0, Math.round(Number(rawContado) || 0));
  const diff = contado - esperado;

  if (diff === 0) {
    diffEl.textContent = "$0 (Exacto)";
    diffEl.className = "text-base font-black text-teal-800";
    pill.textContent = "✅ Caja Cuadrada";
    pill.className = "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-teal-100 text-teal-900";
  } else if (diff > 0) {
    diffEl.textContent = `+${formatCLP(diff)}`;
    diffEl.className = "text-base font-black text-amber-700";
    pill.textContent = "⚠️ Sobrante";
    pill.className = "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-amber-100 text-amber-900";
  } else {
    diffEl.textContent = `-${formatCLP(Math.abs(diff))}`;
    diffEl.className = "text-base font-black text-rose-600";
    pill.textContent = "❌ Faltante";
    pill.className = "px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-rose-100 text-rose-800";
  }
}

async function handleSaveArqueo(e) {
  e.preventDefault();
  const fechaDia = state.selectedDate;
  const fondoInicial = Math.max(0, Math.round(Number(document.getElementById("arqueo-fondo-inicial").value) || 0));
  const rawContado = document.getElementById("arqueo-efectivo-contado").value;
  const arqueoCerrado = rawContado !== "";
  const efectivoContado = arqueoCerrado ? Math.max(0, Math.round(Number(rawContado) || 0)) : 0;

  try {
    await setDoc(doc(db, "cajas", fechaDia), {
      fechaDia,
      fondoInicial,
      efectivoContado,
      arqueoCerrado,
      nota: "",
      updatedBy: getCurrentUserName(),
      updatedAt: serverTimestamp(),
    });
    playBeep("success");
    showToast(`Arqueo de caja guardado para ${fechaDia}.`);
  } catch (err) {
    handleFirestoreError("arqueo-caja", err);
  }
}

function renderDailySummary() {
  const movs = state.dailyMovements;
  const stats = computeDailyStats(movs);

  document.getElementById("day-kpi-sales").textContent = formatCLP(stats.totalVendido);
  document.getElementById("day-kpi-sales-sub").textContent = `B2C ${formatCLP(stats.b2c)} · B2B ${formatCLP(stats.b2b)}`;
  document.getElementById("day-kpi-expenses").textContent = formatCLP(stats.totalGastos);

  const netEl = document.getElementById("day-kpi-net");
  netEl.textContent = formatCLP(stats.balanceNeto);
  netEl.className = `text-lg sm:text-xl font-black mt-0.5 ${stats.balanceNeto >= 0 ? "text-teal-800" : "text-rose-600"}`;
  document.getElementById("day-kpi-count").textContent = stats.count;

  renderCashReconciliation(stats);

  const filterType = document.getElementById("daily-filter-type").value;
  const filtered = filterType === "ALL" ? movs : movs.filter((m) => m.tipo === filterType);

  const listEl = document.getElementById("daily-movements-list");
  if (filtered.length === 0) {
    listEl.innerHTML = `<p class="p-8 text-center text-sm text-stone-400">Sin movimientos registrados para este filtro y fecha.</p>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((m) => {
      const meta = MOVEMENT_META[m.tipo] || MOVEMENT_META.VENTA_B2C;
      const payMeta = PAYMENT_META[m.metodoPago];
      const payBadge =
        payMeta && payMeta.short
          ? `<span class="px-2 py-0.5 rounded-md text-[10px] font-bold border ${payMeta.badge}">${payMeta.short}</span>`
          : "";
      const details = [];
      if (m.clienteEmpresa) details.push(`🏢 ${escapeHtml(m.clienteEmpresa)}`);
      if (m.rutCliente) details.push(`RUT: ${escapeHtml(m.rutCliente)}`);
      if (m.documentoRef) details.push(`Doc: ${escapeHtml(m.documentoRef)}`);
      if (m.nota) details.push(`📝 ${escapeHtml(m.nota)}`);

      const amountHtml =
        m.tipo === "ENTRADA_STOCK" && (Number(m.montoTotal) || 0) === 0
          ? `<span class="text-sky-700 font-extrabold">+${m.cantidad} u. (Sin costo)</span>`
          : `<span class="${meta.amountClass} font-black text-sm sm:text-base">${meta.sign}${formatCLP(m.montoTotal)}</span>`;

      return `
        <div class="p-3.5 sm:px-5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-paper/60">
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="font-mono text-xs font-bold text-stone-500">${formatTimeFromTimestamp(m.fecha)}</span>
              <span class="px-2 py-0.5 rounded-md text-[10px] font-extrabold border ${meta.badge}">${meta.label}</span>
              ${payBadge}
              ${m.usuarioNombre ? `<span class="px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-50 text-amber-900 border border-amber-200/70">👤 ${escapeHtml(m.usuarioNombre)}</span>` : ""}
              <span class="px-2 py-0.5 rounded-md text-[10px] font-bold bg-sand text-stone-700">📱 ${escapeHtml(m.dispositivoUsuario || "Caja")}</span>
            </div>
            <p class="font-extrabold text-stone-900 text-sm">
              ${escapeHtml(m.productoNombre)}
              ${m.tipo !== "GASTO_OPERATIVO" ? `<span class="text-stone-500 font-semibold text-xs">(${m.cantidad} u.)</span>` : ""}
            </p>
            ${details.length > 0 ? `<p class="text-xs text-stone-500">${details.join(" · ")}</p>` : ""}
          </div>
          <div class="sm:text-right shrink-0">${amountHtml}</div>
        </div>`;
    })
    .join("");
}

function buildDailyWhatsAppText() {
  const stats = computeDailyStats(state.dailyMovements);
  const fondo = Math.max(0, Math.round(Number(document.getElementById("arqueo-fondo-inicial")?.value) || 0));
  const esperadoCaja = fondo + stats.ventasEfectivo - stats.gastosEfectivo;

  const lines = [
    `📊 *CIERRE DIARIO - ControlPOS*`,
    `📅 Fecha: ${state.selectedDate}`,
    `────────────────────`,
    `💰 *VENTAS DEL DÍA:* ${formatCLP(stats.totalVendido)}`,
    `  • Directas (B2C): ${formatCLP(stats.b2c)}`,
    `  • Empresas (B2B): ${formatCLP(stats.b2b)}`,
    ``,
    `💳 *POR MEDIO DE PAGO:*`,
    `  • Efectivo: ${formatCLP(stats.ventasEfectivo)}`,
    `  • Tarjeta: ${formatCLP(stats.ventasTarjeta)}`,
    `  • Transferencia: ${formatCLP(stats.ventasTransferencia)}`,
    ``,
    `📉 *GASTOS Y SALIDAS:* ${formatCLP(stats.totalGastos)}`,
    `  • Mermas / Consumo: ${formatCLP(stats.gastosInv)}`,
    `  • Compras Reposición: ${formatCLP(stats.gastosReposicion)}`,
    `  • Gastos Operativos: ${formatCLP(stats.gastosOp)}`,
    `────────────────────`,
    `💵 *CAJA FÍSICA (BILLETES):*`,
    `  • Fondo inicial: ${formatCLP(fondo)}`,
    `  • Esperado en caja: *${formatCLP(esperadoCaja)}*`,
    ``,
    `✅ *BALANCE NETO DEL DÍA:* ${formatCLP(stats.balanceNeto)}`,
    `🧾 Total operaciones: ${stats.count}`,
  ];

  if (stats.reposicionUnidades > 0) {
    lines.push(`📦 Unidades repuestas hoy: +${stats.reposicionUnidades} u.`);
  }

  const byUser = {};
  state.dailyMovements.forEach((m) => {
    const key = `${m.usuarioNombre || "Usuario"} (${m.dispositivoUsuario || "Caja"})`;
    byUser[key] = (byUser[key] || 0) + 1;
  });
  const entries = Object.entries(byUser);
  if (entries.length > 0) {
    lines.push(``);
    lines.push(`👥 *Actividad por usuario:*`);
    entries.forEach(([label, cnt]) => lines.push(`  • ${label}: ${cnt} mov.`));
  }

  return lines.join("\n");
}

function openShareDailyModal() {
  const summary = buildDailyWhatsAppText();
  document.getElementById("whatsapp-summary-text").value = summary;
  document.getElementById("btn-open-whatsapp").href = `https://wa.me/?text=${encodeURIComponent(summary)}`;
  openModal("modal-whatsapp");
}

// =============================================================================
// 16. EXPORTACIÓN CSV + ETIQUETAS QR + EJEMPLOS
// =============================================================================
function downloadCSV(filename, headers, rows) {
  const escapeCell = (val) => `"${String(val ?? "").replace(/"/g, '""')}"`;
  const csvLines = [headers.map(escapeCell).join(";"), ...rows.map((r) => r.map(escapeCell).join(";"))];
  const blob = new Blob(["\uFEFF" + csvLines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(`Archivo ${filename} descargado.`);
}

function exportInventoryCSV() {
  if (state.productsList.length === 0) return showToast("No hay productos para exportar.", "info");
  downloadCSV(
    `inventario_controlpos_${getLocalDateStr()}.csv`,
    ["Codigo", "TipoCodigo", "Nombre", "Categoria", "StockActual", "StockMinimo", "PrecioCosto_CLP", "PrecioB2C_CLP", "PrecioB2B_CLP"],
    state.productsList.map((p) => [p.codigo, p.tipoCodigo, p.nombre, p.categoria, p.stockActual, p.stockMinimo, p.precioCosto, p.precioVentaB2C, p.precioVentaB2B])
  );
}

function exportDailyCSV() {
  if (state.dailyMovements.length === 0) return showToast("No hay movimientos en esta fecha.", "info");
  downloadCSV(
    `cierre_diario_${state.selectedDate}.csv`,
    ["Fecha", "Hora", "Tipo", "MedioPago", "CodigoProducto", "Producto_Concepto", "Cantidad", "MontoTotal_CLP", "ClienteEmpresa", "RUT", "DocumentoRef", "Nota", "Usuario", "Dispositivo"],
    state.dailyMovements.map((m) => [
      m.fechaDia,
      formatTimeFromTimestamp(m.fecha),
      m.tipo,
      m.metodoPago || "EFECTIVO",
      m.productoCodigo,
      m.productoNombre,
      m.cantidad,
      m.montoTotal,
      m.clienteEmpresa,
      m.rutCliente,
      m.documentoRef,
      m.nota,
      m.usuarioNombre || "",
      m.dispositivoUsuario,
    ])
  );
}

function openQrModal(product) {
  if (typeof QRCode === "undefined") return showToast("Librería QR cargando. Reintenta.", "warning");
  state.currentQrProduct = product;
  document.getElementById("qr-prod-name").textContent = product.nombre;
  document.getElementById("qr-prod-code").textContent = product.codigo;
  document.getElementById("qr-prod-price").textContent = formatCLP(product.precioVentaB2C);

  const container = document.getElementById("qr-code-container");
  container.innerHTML = "";
  new QRCode(container, {
    text: product.codigo,
    width: 200,
    height: 200,
    colorDark: "#113B35",
    colorLight: "#ffffff",
    correctLevel: QRCode.CorrectLevel.M,
  });
  openModal("modal-qr");
}

function buildLabelDataUrl() {
  const product = state.currentQrProduct;
  const qrCanvas = document.querySelector("#qr-code-container canvas");
  const qrImg = document.querySelector("#qr-code-container img");
  if (!product || (!qrCanvas && !qrImg)) return null;

  const out = document.createElement("canvas");
  out.width = 400;
  out.height = 480;
  const ctx = out.getContext("2d");

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.strokeStyle = "#d6cfc2";
  ctx.lineWidth = 4;
  ctx.strokeRect(10, 10, 380, 460);

  ctx.fillStyle = "#1c1917";
  ctx.font = "bold 22px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText((product.nombre || "").slice(0, 30), 200, 56);

  ctx.drawImage(qrCanvas || qrImg, 80, 82, 240, 240);

  ctx.fillStyle = "#57534e";
  ctx.font = "bold 18px monospace";
  ctx.fillText(product.codigo, 200, 360);

  ctx.fillStyle = "#0f766e";
  ctx.font = "900 34px system-ui, -apple-system, sans-serif";
  ctx.fillText(formatCLP(product.precioVentaB2C), 200, 420);

  ctx.fillStyle = "#a8a29e";
  ctx.font = "12px system-ui, sans-serif";
  ctx.fillText("ControlPOS & Inventario", 200, 452);

  return out.toDataURL("image/png");
}

function downloadQrLabelPng() {
  const dataUrl = buildLabelDataUrl();
  if (!dataUrl || !state.currentQrProduct) return;
  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = `etiqueta_qr_${state.currentQrProduct.codigo}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  showToast("Etiqueta QR descargada en PNG.");
}

function printQrLabel() {
  const dataUrl = buildLabelDataUrl();
  if (!dataUrl) return;
  const printArea = document.getElementById("print-label-area");
  printArea.innerHTML = `<img src="${dataUrl}" alt="Etiqueta QR" style="max-width: 280px; height: auto;" />`;
  printArea.classList.remove("hidden");
  window.print();
  setTimeout(() => {
    printArea.classList.add("hidden");
    printArea.innerHTML = "";
  }, 400);
}

async function seedSampleProducts() {
  const samples = [
    {
      codigo: "7806500100125",
      tipoCodigo: "BARRAS",
      nombre: "Cuaderno Universitario 100 Hojas Cuadro",
      categoria: "Librería",
      stockActual: 40,
      stockMinimo: 10,
      precioCosto: 890,
      precioVentaB2C: 1790,
      precioVentaB2B: 1390,
    },
    {
      codigo: "7806500200344",
      tipoCodigo: "BARRAS",
      nombre: "Set Lápices Pasta Azul/Negro/Rojo (3 u.)",
      categoria: "Papelería",
      stockActual: 28,
      stockMinimo: 8,
      precioCosto: 650,
      precioVentaB2C: 1490,
      precioVentaB2B: 1100,
    },
    {
      codigo: "7801610001622",
      tipoCodigo: "BARRAS",
      nombre: "Coca-Cola Original Lata 350ml",
      categoria: "Bebidas",
      stockActual: 36,
      stockMinimo: 12,
      precioCosto: 620,
      precioVentaB2C: 1200,
      precioVentaB2B: 950,
    },
    {
      codigo: "QR-LIB-001",
      tipoCodigo: "QR",
      nombre: "Pack Destacadores Pastel x6 (Etiqueta Local)",
      categoria: "Librería",
      stockActual: 14,
      stockMinimo: 4,
      precioCosto: 2100,
      precioVentaB2C: 4490,
      precioVentaB2B: 3600,
    },
    {
      codigo: "QR-ART-002",
      tipoCodigo: "QR",
      nombre: "Agenda Semanal Tapa Dura Artesanal",
      categoria: "Artículos",
      stockActual: 4,
      stockMinimo: 5,
      precioCosto: 4500,
      precioVentaB2C: 9990,
      precioVentaB2B: 7990,
    },
  ];

  try {
    const batch = writeBatch(db);
    samples.forEach((item) => {
      batch.set(doc(db, "productos", item.codigo), { ...item, updatedAt: serverTimestamp() }, { merge: true });
    });
    await batch.commit();
    playBeep("success");
    showToast("5 productos de ejemplo cargados en Firestore.");
  } catch (err) {
    handleFirestoreError("ejemplos", err);
  }
}

// =============================================================================
// 17. NAVEGACIÓN, SELECTOR DE DISPOSITIVO Y EVENTOS
// =============================================================================
function openModal(id) {
  document.getElementById(id)?.classList.remove("hidden");
}

function closeModal(id) {
  document.getElementById(id)?.classList.add("hidden");
}

async function switchTab(tabName) {
  if (state.activeTab === "escaner" && tabName !== "escaner" && state.scannerRunning) {
    await stopScanner();
  }
  state.activeTab = tabName;

  document.querySelectorAll(".tab-section").forEach((sec) => {
    sec.classList.toggle("hidden", sec.id !== `tab-${tabName}`);
  });

  document.querySelectorAll(".nav-tab-btn").forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle("text-teal-800", active);
    btn.classList.toggle("font-extrabold", active);
    btn.classList.toggle("text-stone-500", !active);
    btn.classList.toggle("font-semibold", !active);
  });

  if (tabName === "finanzas") {
    setTimeout(() => renderFinances(), 50);
  }
}

function syncDeviceSelectorUI() {
  const sel = document.getElementById("device-selector");
  const existingOpt = Array.from(sel.options).find((o) => o.value === state.deviceName);
  if (!existingOpt && state.deviceName) {
    const opt = document.createElement("option");
    opt.value = state.deviceName;
    opt.textContent = state.deviceName;
    sel.insertBefore(opt, sel.lastElementChild);
  }
  sel.value = state.deviceName;
  const loginDev = document.getElementById("login-device");
  if (loginDev && Array.from(loginDev.options).some((o) => o.value === state.deviceName)) {
    loginDev.value = state.deviceName;
  }
}

function updateBeepButtonUI() {
  document.getElementById("icon-beep-on").classList.toggle("hidden", !state.beepEnabled);
  document.getElementById("icon-beep-off").classList.toggle("hidden", state.beepEnabled);
}

function bindEvents() {
  // Login Gate
  document.getElementById("form-login-gate").addEventListener("submit", handleLoginGateSubmit);
  document.getElementById("btn-toggle-pw").addEventListener("click", () => {
    const pw = document.getElementById("login-password");
    const btn = document.getElementById("btn-toggle-pw");
    const show = pw.type === "password";
    pw.type = show ? "text" : "password";
    btn.textContent = show ? "Ocultar" : "Ver";
  });

  // Device Selector
  syncDeviceSelectorUI();
  const sel = document.getElementById("device-selector");
  sel.addEventListener("change", () => {
    if (sel.value === "__custom__") {
      const custom = window.prompt("Nombre de este puesto/dispositivo (ej. Caja 3, Reparto):", state.deviceName);
      if (custom && custom.trim()) {
        state.deviceName = custom.trim().slice(0, 30);
        localStorage.setItem("controlpos_device", state.deviceName);
        syncDeviceSelectorUI();
        showToast(`Dispositivo: ${state.deviceName}`, "info");
      } else {
        sel.value = state.deviceName;
      }
    } else {
      state.deviceName = sel.value;
      localStorage.setItem("controlpos_device", state.deviceName);
    }
  });

  // Bottom Nav
  document.querySelectorAll(".nav-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Modales
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) backdrop.classList.add("hidden");
    });
  });

  // Beep & Auto-Cart toggles
  updateBeepButtonUI();
  document.getElementById("btn-toggle-beep").addEventListener("click", () => {
    state.beepEnabled = !state.beepEnabled;
    localStorage.setItem("controlpos_beep", String(state.beepEnabled));
    updateBeepButtonUI();
    if (state.beepEnabled) playBeep("success");
    showToast(state.beepEnabled ? "Sonido de escáner activado" : "Sonido silenciado", "info");
  });

  const autoCartToggle = document.getElementById("toggle-auto-cart");
  autoCartToggle.checked = state.autoCartMode;
  autoCartToggle.addEventListener("change", () => {
    state.autoCartMode = autoCartToggle.checked;
    localStorage.setItem("controlpos_autocart", String(state.autoCartMode));
    showToast(
      state.autoCartMode
        ? "Modo Carrito Continuo activado: cada escaneo suma directo al carrito."
        : "Modo normal: cada escaneo abre la tarjeta del producto.",
      "info"
    );
  });

  // Escáner Turbo HD, Zoom, Cambio de Lente, Foto & Manual Input
  document.getElementById("btn-toggle-scanner").addEventListener("click", () => {
    if (state.scannerRunning) stopScanner();
    else startScanner();
  });
  document.getElementById("btn-switch-camera").addEventListener("click", switchCamera);
  document.getElementById("btn-torch").addEventListener("click", toggleTorch);
  document.getElementById("scanner-zoom-slider").addEventListener("input", (e) => {
    applyScannerZoom(e.target.value);
  });
  document.querySelectorAll(".zoom-preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => applyScannerZoom(btn.dataset.zoomPreset));
  });
  const photoInput = document.getElementById("input-scan-photo");
  document.getElementById("btn-scan-photo").addEventListener("click", () => photoInput.click());
  photoInput.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (file) await scanFromPhotoFile(file);
    photoInput.value = "";
  });

  const manualInput = document.getElementById("input-manual-code");
  const clearManual = document.getElementById("btn-clear-manual");
  manualInput.addEventListener("input", () => clearManual.classList.toggle("hidden", !manualInput.value));
  clearManual.addEventListener("click", () => {
    manualInput.value = "";
    clearManual.classList.add("hidden");
    manualInput.focus();
  });
  document.getElementById("form-manual-code").addEventListener("submit", (e) => {
    e.preventDefault();
    const val = manualInput.value.trim();
    if (!val) return;
    processScannedCode(val);
    manualInput.value = "";
    clearManual.classList.add("hidden");
  });

  // Carrito Multi-Producto Events
  document.getElementById("btn-clear-cart").addEventListener("click", () => {
    state.cart = [];
    renderCart();
  });
  document.getElementById("btn-cart-b2c").addEventListener("click", () => setCartChannel("B2C"));
  document.getElementById("btn-cart-b2b").addEventListener("click", () => setCartChannel("B2B"));
  document.querySelectorAll(".cart-pay-btn").forEach((btn) => {
    btn.addEventListener("click", () => setCartPayMethod(btn.dataset.cartPay));
  });
  document.getElementById("cart-cash-received").addEventListener("input", updateCartChangeCalc);
  document.getElementById("btn-checkout-cart").addEventListener("click", checkoutCart);

  // Botones Rápidos de Servicios
  document.getElementById("btn-open-servicios").addEventListener("click", () => openModal("modal-servicios"));
  document.getElementById("btn-seed-services-modal").addEventListener("click", seedDefaultServices);
  document.getElementById("form-add-servicio").addEventListener("submit", handleAddServicio);
  document.getElementById("quick-services-grid").addEventListener("click", (e) => {
    if (e.target.closest("#btn-seed-services-inline")) {
      seedDefaultServices();
      return;
    }
    const btn = e.target.closest("[data-quick-srv]");
    if (!btn) return;
    const srv = state.servicesList.find((s) => s.id === btn.dataset.quickSrv);
    if (srv) addServiceToCart(srv);
  });
  document.getElementById("servicios-manage-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-del-srv]");
    if (btn) deleteServicio(btn.dataset.delSrv);
  });

  document.getElementById("cart-items-list").addEventListener("click", (e) => {
    const dec = e.target.closest("[data-cart-dec]");
    const inc = e.target.closest("[data-cart-inc]");
    const del = e.target.closest("[data-cart-del]");

    if (dec) {
      const idx = Number(dec.dataset.cartDec);
      if (state.cart[idx].cantidad > 1) state.cart[idx].cantidad--;
      else state.cart.splice(idx, 1);
      renderCart();
    } else if (inc) {
      const idx = Number(inc.dataset.cartInc);
      const item = state.cart[idx];
      if (item.esServicio) {
        item.cantidad++;
        renderCart();
      } else {
        const maxStock = Number(state.productsMap.get(item.codigo)?.stockActual) || 9999;
        if (item.cantidad + 1 > maxStock) {
          showToast(`Stock máximo alcanzado (${maxStock} u.).`, "warning");
        } else {
          item.cantidad++;
          renderCart();
        }
      }
    } else if (del) {
      state.cart.splice(Number(del.dataset.cartDel), 1);
      renderCart();
    }
  });

  document.getElementById("cart-items-list").addEventListener("input", (e) => {
    const priceInput = e.target.closest("[data-cart-price]");
    if (!priceInput) return;
    const idx = Number(priceInput.dataset.cartPrice);
    state.cart[idx].precioUnitario = Math.max(0, Math.round(Number(priceInput.value) || 0));
    const grandTotal = state.cart.reduce((s, i) => s + i.cantidad * i.precioUnitario, 0);
    document.getElementById("cart-total-display").textContent = formatCLP(grandTotal);
    updateCartChangeCalc();
  });

  // Tarjeta Producto Escaneado
  document.getElementById("btn-close-scanned-card").addEventListener("click", () => {
    state.selectedProductCode = null;
    document.getElementById("scanned-product-card").classList.add("hidden");
  });
  document.getElementById("btn-quick-add-cart").addEventListener("click", () => {
    const prod = state.productsMap.get(state.selectedProductCode);
    if (prod) addToCart(prod, 1);
  });
  document.getElementById("btn-quick-sale").addEventListener("click", () => {
    const prod = state.productsMap.get(state.selectedProductCode);
    if (prod) openMovementModal("VENTA", prod);
  });
  document.getElementById("btn-quick-expense").addEventListener("click", () => {
    const prod = state.productsMap.get(state.selectedProductCode);
    if (prod) openMovementModal("GASTO_INVENTARIO", prod);
  });
  document.getElementById("btn-quick-restock").addEventListener("click", () => {
    const prod = state.productsMap.get(state.selectedProductCode);
    if (prod) openMovementModal("ENTRADA_STOCK", prod);
  });
  document.getElementById("btn-sp-qr").addEventListener("click", () => {
    const prod = state.productsMap.get(state.selectedProductCode);
    if (prod) openQrModal(prod);
  });
  document.getElementById("btn-sp-edit").addEventListener("click", () => {
    const prod = state.productsMap.get(state.selectedProductCode);
    if (prod) openProductModal(prod);
  });

  // Inventario
  document.getElementById("btn-new-product").addEventListener("click", () => openProductModal(null));
  document.getElementById("btn-export-inv-csv").addEventListener("click", exportInventoryCSV);
  document.getElementById("btn-seed-demo-home").addEventListener("click", seedSampleProducts);
  document.getElementById("btn-seed-demo-inv").addEventListener("click", seedSampleProducts);
  document.getElementById("inv-search").addEventListener("input", renderInventory);
  document.getElementById("inv-filter-cat").addEventListener("change", renderInventory);
  document.getElementById("inv-filter-stock").addEventListener("change", renderInventory);

  document.getElementById("inventory-list").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const prod = state.productsMap.get(btn.dataset.code);
    if (!prod) return;

    if (btn.dataset.action === "cart") {
      addToCart(prod, 1);
    } else if (btn.dataset.action === "operate") {
      state.selectedProductCode = prod.codigo;
      renderScannedProductCard(prod);
      switchTab("escaner");
    } else if (btn.dataset.action === "qr") {
      openQrModal(prod);
    } else if (btn.dataset.action === "edit") {
      openProductModal(prod);
    } else if (btn.dataset.action === "delete") {
      deleteProduct(prod.codigo);
    }
  });

  // Form Producto, Vincular Códigos Alternativos & Plantilla Rápida
  document.getElementById("link-prod-search").addEventListener("input", (e) => {
    populateLinkExistingSelect(e.target.value);
  });
  document.getElementById("btn-link-to-existing").addEventListener("click", handleLinkCodeToExisting);
  document.getElementById("btn-repeat-last-template").addEventListener("click", applyLastProductTemplate);
  document.getElementById("btn-add-alias-manual").addEventListener("click", handleAddManualAlias);
  document.getElementById("prod-aliases-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-remove-alias]");
    if (btn) handleRemoveAlias(btn.dataset.removeAlias);
  });
  document.getElementById("btn-lookup-barcode").addEventListener("click", () => {
    triggerProductLookup(document.getElementById("prod-codigo").value);
  });
  document.getElementById("btn-gen-code").addEventListener("click", () => {
    const rand = Math.random().toString(36).substring(2, 7).toUpperCase();
    document.getElementById("prod-codigo").value = `QR-${rand}`;
    document.getElementById("prod-tipo-codigo").value = "QR";
    setLookupBanner("");
  });
  document.getElementById("prod-costo").addEventListener("input", updateProductModalMarginPreview);
  document.getElementById("prod-b2c").addEventListener("input", updateProductModalMarginPreview);
  document.getElementById("prod-b2b").addEventListener("input", updateProductModalMarginPreview);
  document.getElementById("form-producto").addEventListener("submit", handleProductFormSubmit);

  // Form Movimiento Individual
  document.getElementById("btn-sale-b2c").addEventListener("click", () => setSaleChannel("B2C"));
  document.getElementById("btn-sale-b2b").addEventListener("click", () => setSaleChannel("B2B"));
  document.querySelectorAll(".mov-pay-btn").forEach((btn) => {
    btn.addEventListener("click", () => setMovPayMethod(btn.dataset.movPay));
  });
  document.getElementById("btn-qty-minus").addEventListener("click", () => {
    const el = document.getElementById("mov-cantidad");
    el.value = Math.max(1, (Number(el.value) || 1) - 1);
    updateMovementTotalPreview();
  });
  document.getElementById("btn-qty-plus").addEventListener("click", () => {
    const el = document.getElementById("mov-cantidad");
    el.value = (Number(el.value) || 0) + 1;
    updateMovementTotalPreview();
  });
  document.getElementById("mov-cantidad").addEventListener("input", updateMovementTotalPreview);
  document.getElementById("mov-precio-unitario").addEventListener("input", updateMovementTotalPreview);
  document.getElementById("mov-restock-as-expense").addEventListener("change", (e) => {
    document.getElementById("mov-pay-method-wrap").classList.toggle("hidden", !e.target.checked);
    updateMovementTotalPreview();
  });
  document.getElementById("form-movimiento").addEventListener("submit", handleMovementSubmit);

  // Finanzas
  const monthInput = document.getElementById("finance-month-input");
  monthInput.value = state.selectedMonth;
  monthInput.addEventListener("change", () => {
    if (!monthInput.value) return;
    state.selectedMonth = monthInput.value;
    subscribeMonthMovements(state.selectedMonth);
  });
  document.getElementById("btn-open-op-expense").addEventListener("click", () => openModal("modal-gasto-operativo"));
  document.getElementById("form-gasto-operativo").addEventListener("submit", handleOperationalExpenseSubmit);
  document.getElementById("form-pe-meta").addEventListener("submit", handleSavePeMeta);
  document.getElementById("top-sellers-sort").addEventListener("change", renderFinances);

  document.getElementById("btn-health-dormant").addEventListener("click", () => {
    state.healthTab = "dormant";
    document.getElementById("btn-health-dormant").className = "px-2.5 py-1 rounded-lg bg-white text-stone-900 shadow-xs";
    document.getElementById("btn-health-margin").className = "px-2.5 py-1 rounded-lg text-stone-500 hover:text-stone-800";
    renderInventoryHealth();
  });
  document.getElementById("btn-health-margin").addEventListener("click", () => {
    state.healthTab = "margin";
    document.getElementById("btn-health-margin").className = "px-2.5 py-1 rounded-lg bg-white text-stone-900 shadow-xs";
    document.getElementById("btn-health-dormant").className = "px-2.5 py-1 rounded-lg text-stone-500 hover:text-stone-800";
    renderInventoryHealth();
  });

  document.getElementById("stock-predictor-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-predict-restock]");
    if (!btn) return;
    const prod = state.productsMap.get(btn.dataset.predictRestock);
    if (prod) openMovementModal("ENTRADA_STOCK", prod);
  });

  document.getElementById("inventory-health-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-health-edit]");
    if (!btn) return;
    const prod = state.productsMap.get(btn.dataset.healthEdit);
    if (prod) openProductModal(prod);
  });

  document.getElementById("btn-chart-daily").addEventListener("click", () => {
    state.chartMode = "daily";
    document.getElementById("btn-chart-daily").className = "px-3 py-1 rounded-lg bg-white text-stone-900 shadow-xs";
    document.getElementById("btn-chart-type").className = "px-3 py-1 rounded-lg text-stone-500 hover:text-stone-800";
    renderFinances();
  });
  document.getElementById("btn-chart-type").addEventListener("click", () => {
    state.chartMode = "type";
    document.getElementById("btn-chart-type").className = "px-3 py-1 rounded-lg bg-white text-stone-900 shadow-xs";
    document.getElementById("btn-chart-daily").className = "px-3 py-1 rounded-lg text-stone-500 hover:text-stone-800";
    renderFinances();
  });

  // Cierre Diario & Arqueo de Caja
  const dateInput = document.getElementById("daily-date-input");
  dateInput.value = state.selectedDate;
  dateInput.addEventListener("change", () => {
    if (!dateInput.value) return;
    state.selectedDate = dateInput.value;
    subscribeDailyMovements(state.selectedDate);
    subscribeDailyCaja(state.selectedDate);
  });
  document.getElementById("btn-daily-today").addEventListener("click", () => {
    const today = getLocalDateStr();
    dateInput.value = today;
    state.selectedDate = today;
    subscribeDailyMovements(today);
    subscribeDailyCaja(today);
  });
  document.getElementById("arqueo-fondo-inicial").addEventListener("input", () => renderCashReconciliation());
  document.getElementById("arqueo-efectivo-contado").addEventListener("input", () => renderCashReconciliation());
  document.getElementById("form-arqueo-caja").addEventListener("submit", handleSaveArqueo);
  document.getElementById("daily-filter-type").addEventListener("change", renderDailySummary);
  document.getElementById("btn-share-daily").addEventListener("click", openShareDailyModal);
  document.getElementById("btn-export-daily-csv").addEventListener("click", exportDailyCSV);
  document.getElementById("btn-copy-summary").addEventListener("click", async () => {
    const text = document.getElementById("whatsapp-summary-text").value;
    try {
      await navigator.clipboard.writeText(text);
      showToast("Resumen copiado al portapapeles.");
    } catch (_) {
      document.getElementById("whatsapp-summary-text").select();
      document.execCommand("copy");
      showToast("Resumen copiado.");
    }
  });

  // Etiquetas QR
  document.getElementById("btn-download-qr").addEventListener("click", downloadQrLabelPng);
  document.getElementById("btn-print-qr").addEventListener("click", printQrLabel);

  // Cuenta & Equipo (Admin)
  document.getElementById("btn-open-equipo").addEventListener("click", () => openModal("modal-equipo"));
  document.getElementById("form-update-profile").addEventListener("submit", handleUpdateOwnProfile);
  document.getElementById("form-create-user").addEventListener("submit", handleCreateTeamUser);
  document.getElementById("btn-logout-main").addEventListener("click", async () => {
    closeModal("modal-equipo");
    await signOut(auth);
    showToast("Sesión cerrada correctamente.", "info");
  });

  document.getElementById("team-users-list").addEventListener("change", async (e) => {
    const roleSel = e.target.closest("select[data-user-role]");
    if (!roleSel) return;
    const uid = roleSel.dataset.userRole;
    try {
      await updateDoc(doc(db, "usuarios", uid), { rol: roleSel.value, updatedAt: serverTimestamp() });
      showToast(`Rol actualizado a ${roleSel.value}.`);
    } catch (err) {
      handleFirestoreError("rol-usuario", err);
    }
  });

  document.getElementById("team-users-list").addEventListener("click", async (e) => {
    const toggleBtn = e.target.closest("button[data-toggle-user]");
    if (!toggleBtn) return;
    const uid = toggleBtn.dataset.toggleUser;
    const nextActive = toggleBtn.dataset.nextActive === "true";
    try {
      await updateDoc(doc(db, "usuarios", uid), { activo: nextActive, updatedAt: serverTimestamp() });
      showToast(nextActive ? "Usuario reactivado." : "Usuario pausado.", "info");
    } catch (err) {
      handleFirestoreError("estado-usuario", err);
    }
  });

  // Red en vivo
  window.addEventListener("online", () => {
    setSyncStatus("live", "En vivo");
    showToast("Conexión restablecida. Sincronizando datos...", "success");
  });
  window.addEventListener("offline", () => {
    setSyncStatus("offline", "Offline");
    showToast("Sin internet. Modo Offline activo (IndexedDB).", "warning");
  });
}

// =============================================================================
// 18. ARRANQUE + SERVICE WORKER PWA
// =============================================================================
function registerServiceWorker() {
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
}

bindEvents();
registerServiceWorker();
initAuthObserver();
// Pre-calentar motor ZXing-C++ WASM / BarcodeDetector en segundo plano para arranque instantáneo
setTimeout(() => { getFastBarcodeDetector().catch(() => {}); }, 1000);
