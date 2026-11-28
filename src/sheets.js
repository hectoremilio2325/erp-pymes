// Google Sheets como base de datos.
//
// En cada solicitud a la API se leen las hojas del archivo, se cargan en una base SQLite en memoria
// (para reutilizar las mismas consultas de la app) y, al terminar, solo las filas que cambiaron se
// escriben de vuelta en el archivo: filas nuevas se agregan al final, las modificadas se actualizan
// en su lugar y las borradas se eliminan. Así el archivo de Google Sheets es la única fuente de datos.
const crypto = require('node:crypto');
const { createClient } = require('@libsql/client');

// Tabla de la app -> hoja del archivo. Las tareas se reparten en dos hojas según sean personales o no.
const TABLAS = {
  users: { hojas: ['Usuarios'], clave: ['id'] },
  tasks: { hojas: ['Tareas', 'Pendientes'], clave: ['id'], hojaDe: (fila) => (Number(fila.personal) === 1 ? 'Pendientes' : 'Tareas') },
  task_assignees: { hojas: ['Responsables'], clave: ['task_id', 'user_id'] },
  task_history: { hojas: ['Historial_Tareas'], clave: ['id'] },
  time_logs: { hojas: ['Horas'], clave: ['id'] },
  events: { hojas: ['Calendario'], clave: ['id'] },
  incidents: { hojas: ['Incidencias'], clave: ['id'] },
  settings: { hojas: ['Configuracion'], clave: ['clave'] },
  sessions: { hojas: ['Sesiones'], clave: ['token'] },
  login_attempts: { hojas: ['Intentos_Login'], clave: ['clave'] },
};
const COLUMNAS_FECHA = new Set(['fecha_limite', 'fecha_inicio', 'fecha_fin', 'fecha_ingreso', 'cumpleanos', 'fecha']);

// ---------- autenticación con cuenta de servicio ----------
function credenciales() {
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    let raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON.trim();
    if (!raw.startsWith('{')) raw = Buffer.from(raw, 'base64').toString('utf8');
    const j = JSON.parse(raw);
    return { email: j.client_email, key: j.private_key };
  }
  if (process.env.GOOGLE_CLIENT_EMAIL && process.env.GOOGLE_PRIVATE_KEY) {
    return { email: process.env.GOOGLE_CLIENT_EMAIL, key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n') };
  }
  throw new Error('Faltan las credenciales de Google: define GOOGLE_SERVICE_ACCOUNT_JSON.');
}

let tokenCache = null;
async function tokenGoogle(fetchImpl) {
  if (tokenCache && tokenCache.expira > Date.now() + 60e3) return tokenCache.token;
  const { email, key } = credenciales();
  const ahora = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sinFirma = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: email, scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token', iat: ahora, exp: ahora + 3600,
  })}`;
  const firma = crypto.sign('RSA-SHA256', Buffer.from(sinFirma), key).toString('base64url');
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${sinFirma}.${firma}` }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Google rechazó la cuenta de servicio: ${data.error_description || data.error || res.status}`);
  tokenCache = { token: data.access_token, expira: Date.now() + data.expires_in * 1000 };
  return tokenCache.token;
}

// ---------- cliente REST mínimo de Google Sheets ----------
// Google limita las llamadas por minuto (con una cuenta de servicio: 60 lecturas y 60 escrituras por minuto
// para toda la app). Si responde 429, se espera y se reintenta (1 s, 2 s, 4 s, 8 s... más un poco al azar).
// Una lectura también se reintenta si Google falla momentáneamente (500/502/503); una escritura no,
// porque pudo haberse aplicado.
const ESPERA_MAX_MS = 20e3; // la función de Vercel tiene 30 s en total
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

function crearApi(opciones = {}) {
  const fetchImpl = opciones.fetch || fetch;
  const base = opciones.base || 'https://sheets.googleapis.com';
  const id = opciones.spreadsheetId || process.env.GOOGLE_SHEET_ID;
  const token = opciones.token || (() => tokenGoogle(fetchImpl));
  const esperaBase = opciones.esperaBaseMs ?? 1000;
  let idsHojas = null;

  async function llamar(metodo, ruta, cuerpo) {
    let esperado = 0;
    for (let intento = 0; ; intento++) {
      const res = await fetchImpl(`${base}/v4/spreadsheets/${encodeURIComponent(id)}${ruta}`, {
        method: metodo,
        headers: { Authorization: `Bearer ${await token()}`, ...(cuerpo ? { 'Content-Type': 'application/json' } : {}) },
        body: cuerpo ? JSON.stringify(cuerpo) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) return data;
      const reintentable = res.status === 429 || (metodo === 'GET' && [500, 502, 503].includes(res.status));
      const espera = esperaBase * 2 ** intento + Math.random() * esperaBase;
      if (reintentable && esperado + espera <= ESPERA_MAX_MS) { esperado += espera; await dormir(espera); continue; }
      const msg = data.error && data.error.message ? data.error.message : `HTTP ${res.status}`;
      throw Object.assign(new Error(`Google Sheets: ${msg}`), { status: res.status });
    }
  }
  const rango = (hoja) => `'${hoja.replace(/'/g, "''")}'`;

  const api = {
    async leer(hojas) {
      const qs = hojas.map((h) => `ranges=${encodeURIComponent(rango(h))}`).join('&');
      const data = await llamar('GET', `/values:batchGet?${qs}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`);
      const out = {};
      hojas.forEach((h, i) => { out[h] = (data.valueRanges[i] && data.valueRanges[i].values) || []; });
      return out;
    },
    async idsDeHojas(recargar = false) {
      if (!idsHojas || recargar) {
        const data = await llamar('GET', '?fields=sheets.properties.sheetId,sheets.properties.title');
        idsHojas = Object.fromEntries(data.sheets.map((s) => [s.properties.title, s.properties.sheetId]));
      }
      return idsHojas;
    },
    // Varias operaciones en una sola llamada: Google las aplica juntas (todas o ninguna)
    lote: (requests) => llamar('POST', ':batchUpdate', { requests }),
    // Crea la hoja de folios (oculta) si no existe
    async asegurarHoja(nombre, encabezados) {
      if ((await api.idsDeHojas())[nombre] !== undefined) return;
      if ((await api.idsDeHojas(true))[nombre] === undefined) {
        try {
          await api.lote([{ addSheet: { properties: { title: nombre, hidden: true } } }]);
          const ids = await api.idsDeHojas(true);
          await api.lote([filasAlFinal(ids[nombre], [encabezados])]);
        } catch (e) {
          // Otra solicitud la creó al mismo tiempo
          if (!/already exists|ya existe/i.test(e.message)) throw e;
        }
        await api.idsDeHojas(true);
      }
    },
  };
  return api;
}

// Valor -> celda de Google Sheets (como texto o número tal cual, sin interpretar fórmulas)
function celda(v) {
  if (v === null || v === undefined || v === '') return {};
  if (typeof v === 'number') return { userEnteredValue: { numberValue: v } };
  if (typeof v === 'boolean') return { userEnteredValue: { boolValue: v } };
  return { userEnteredValue: { stringValue: String(v) } };
}
const filasAlFinal = (sheetId, filas) => ({
  appendCells: { sheetId, rows: filas.map((f) => ({ values: f.map(celda) })), fields: 'userEnteredValue' },
});
// Escribe en la fila r (1 = encabezados) solo las columnas con valor distinto de null
function escribirFila(sheetId, r, valores) {
  const out = [];
  for (let j = 0; j < valores.length; j++) {
    if (valores[j] === null) continue;
    let k = j;
    while (k + 1 < valores.length && valores[k + 1] !== null) k++;
    out.push({
      updateCells: {
        start: { sheetId, rowIndex: r - 1, columnIndex: j },
        rows: [{ values: valores.slice(j, k + 1).map(celda) }],
        fields: 'userEnteredValue',
      },
    });
    j = k;
  }
  return out;
}

// ---------- conversión de valores ----------
function serialAFecha(n) {
  const d = new Date(Math.round((n - 25569) * 864e5));
  return d.toISOString().slice(0, 10);
}
function serialAHora(n) {
  const min = Math.round((n % 1) * 1440);
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}
// Valor de una celda -> valor para SQLite (undefined = celda vacía)
const COLUMNAS_SI_NO = new Set(['activo', 'personal', 'general', 'debe_cambiar_password']);
const COLUMNAS_OPCION = new Set(['rol', 'prioridad', 'estado', 'tipo']);
const sinAcentos = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
function deCelda(col, v) {
  if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return undefined;
  // Valores escritos a mano: "sí"/"no", "Admin", "En progreso", "Home Office"...
  if (COLUMNAS_SI_NO.has(col) && typeof v === 'string') {
    const t = sinAcentos(v.trim().toLowerCase());
    if (['si', 's', 'yes', 'true', 'verdadero', 'x', '1', 'activo'].includes(t)) return 1;
    if (['no', 'n', 'false', 'falso', '0', 'inactivo'].includes(t)) return 0;
  }
  if (COLUMNAS_OPCION.has(col) && typeof v === 'string') {
    const t = sinAcentos(v.trim().toLowerCase()).replace(/\s+/g, '_');
    if (col === 'rol') return t.startsWith('admin') || t === 'jefe' ? 'admin' : 'empleado';
    return t;
  }
  // Horas escritas a mano con coma decimal: "1,5"
  if (col === 'horas' && typeof v === 'string') { const n = Number(v.trim().replace(',', '.')); return Number.isFinite(n) ? n : v.trim(); }
  if (typeof v === 'number' && COLUMNAS_FECHA.has(col)) return serialAFecha(v);
  if (typeof v === 'number' && col === 'hora') return serialAHora(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  return typeof v === 'string' ? v.trim() : v;
}
// Valor de SQLite -> valor para escribir en la hoja
const aCelda = (v) => (v === null || v === undefined ? '' : typeof v === 'bigint' ? Number(v) : v);

// ---------- carga y guardado ----------
function letraColumna(i) {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

async function columnasDe(client, tabla) {
  const rs = await client.execute(`PRAGMA table_info(${tabla})`);
  return rs.rows.map((r) => r[1]);
}
const claveDe = (def, fila) => JSON.stringify(def.clave.map((c) => (fila[c] === undefined || fila[c] === null ? '' : String(fila[c]))));

async function todasLasFilas(client, tabla) {
  const rs = await client.execute(`SELECT * FROM ${tabla}`);
  return rs.rows.map((r) => Object.fromEntries(rs.columns.map((c, i) => [c, aCelda(r[i])])));
}

// ---------- números (id) únicos con varias personas a la vez ----------
// Cada solicitud lee el archivo al empezar. Si dos personas guardan casi al mismo tiempo, las dos ven el
// mismo "último id" y, si cada una calculara el siguiente por su cuenta, las dos usarían el mismo número.
// Por eso, durante la solicitud las filas nuevas usan un id provisional (un número muy grande y distinto
// por tabla) y el id definitivo se aparta al guardar en la hoja oculta "Folios": cada solicitud agrega
// ahí una fila por id que necesita. Google agrega las filas una tras otra, así que el orden de la hoja
// Folios decide el número de cada una: el id de una fila es el mayor entre el último id que su solicitud
// vio en el archivo y el id de la fila anterior de la misma tabla, más uno. Todas las solicitudes calculan
// lo mismo, ningún número se repite y los id siguen al mayor del archivo.
const HOJA_FOLIOS = 'Folios';
const ENCABEZADOS_FOLIOS = ['tabla', 'ultimo_id_visto', 'solicitud', 'fecha'];
const TABLAS_CON_ID = Object.keys(TABLAS).filter((t) => TABLAS[t].clave.length === 1 && TABLAS[t].clave[0] === 'id');
const PROVISIONAL = Object.fromEntries(TABLAS_CON_ID.map((t, i) => [t, (i + 1) * 1e12]));
const esProvisional = (v) => typeof v === 'number' && v > 1e12 && TABLAS_CON_ID.some((t) => v > PROVISIONAL[t] && v < PROVISIONAL[t] + 1e12);

// Cambia los id provisionales por los definitivos en cualquier valor (filas o respuesta de la API)
function cambiarIds(valor, mapa) {
  if (!mapa.size) return valor;
  if (typeof valor === 'number') return mapa.has(valor) ? mapa.get(valor) : valor;
  if (Array.isArray(valor)) return valor.map((v) => cambiarIds(v, mapa));
  if (valor && typeof valor === 'object') return Object.fromEntries(Object.entries(valor).map(([k, v]) => [k, cambiarIds(v, mapa)]));
  return valor;
}

// Lee el archivo y prepara la base en memoria para una solicitud
async function cargar(api, esquema) {
  const hojas = Object.values(TABLAS).flatMap((t) => t.hojas);
  const datos = await api.leer(hojas);
  const client = createClient({ url: ':memory:' });
  // En memoria se quitan las restricciones CHECK para que un dato escrito a mano no impida cargar el archivo
  await client.executeMultiple(esquema.replace(/CHECK \(\w+ IN \([^)]*\)\)/g, ''));
  await client.execute("DELETE FROM settings");

  const columnas = {};
  const base = {};
  const idsNuevos = [];
  const maxIds = {};
  for (const [tabla, def] of Object.entries(TABLAS)) {
    const cols = await columnasDe(client, tabla);
    columnas[tabla] = cols;
    // Primera pasada: leer las filas y encontrar el id más alto del archivo
    let maxId = 0;
    const pendientes = [];
    for (const hoja of def.hojas) {
      const filas = datos[hoja];
      if (!filas.length) throw new Error(`La hoja "${hoja}" no tiene encabezados en la fila 1.`);
      const enc = filas[0].map((h) => String(h).trim());
      const faltan = cols.filter((c) => !enc.includes(c));
      if (faltan.length) throw new Error(`A la hoja "${hoja}" le faltan las columnas: ${faltan.join(', ')}.`);
      for (let i = 1; i < filas.length; i++) {
        const valores = {};
        enc.forEach((h, j) => { if (cols.includes(h)) { const v = deCelda(h, filas[i][j]); if (v !== undefined) valores[h] = v; } });
        if (!Object.keys(valores).length) continue; // fila vacía
        if (cols.includes('id') && Number(valores.id) > maxId) maxId = Number(valores.id);
        if (tabla === 'tasks') valores.personal = hoja === 'Pendientes' ? 1 : 0;
        pendientes.push({ hoja, fila: i + 1, valores, colId: enc.indexOf('id') });
      }
    }
    maxIds[tabla] = maxId;
    // Los id nuevos de esta solicitud son provisionales hasta guardar (ver "Folios" arriba)
    let siguiente = PROVISIONAL[tabla];
    // Segunda pasada: insertar. Una fila agregada a mano sin id recibe uno nuevo, que se escribe en la hoja al guardar.
    for (const p of pendientes) {
      if (cols.includes('id') && p.valores.id === undefined) {
        p.valores.id = ++siguiente;
        idsNuevos.push({ hoja: p.hoja, fila: p.fila, colId: p.colId, id: p.valores.id, tabla });
      }
      const nombres = Object.keys(p.valores);
      try {
        await client.execute({ sql: `INSERT INTO ${tabla} (${nombres.join(', ')}) VALUES (${nombres.map(() => '?').join(', ')})`, args: nombres.map((n) => p.valores[n]) });
      } catch (e) {
        console.warn(`Fila ${p.fila} de la hoja "${p.hoja}" ignorada: ${e.message}`);
      }
    }
    if (tabla === 'settings') {
      // Valores por defecto para las claves que no estén en la hoja
      for (const ins of esquema.match(/INSERT OR IGNORE INTO settings[^;]*;/g) || []) await client.execute(ins);
    }
    if (PROVISIONAL[tabla]) {
      await client.execute({ sql: 'DELETE FROM sqlite_sequence WHERE name = ?', args: [tabla] });
      await client.execute({ sql: 'INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', args: [tabla, siguiente] });
    }
    base[tabla] = new Map((await todasLasFilas(client, tabla)).map((f) => [claveDe(def, f), f]));
  }
  return { client, base, columnas, idsNuevos, maxIds };
}

// Aparta en la hoja Folios los id definitivos y devuelve provisional -> definitivo
async function apartarIds(api, ctx, provisionales, hojasALeer) {
  const solicitud = crypto.randomBytes(8).toString('hex');
  const fecha = new Date().toISOString();
  const filas = [];
  for (const [tabla, ids] of Object.entries(provisionales)) for (const _ of ids) filas.push([tabla, ctx.maxIds[tabla] || 0, solicitud, fecha]);
  await api.asegurarHoja(HOJA_FOLIOS, ENCABEZADOS_FOLIOS);
  const ids = await api.idsDeHojas();
  await api.lote([filasAlFinal(ids[HOJA_FOLIOS], filas)]);
  // Una sola lectura: la hoja Folios y las hojas que se van a escribir
  const actuales = await api.leer([...hojasALeer, HOJA_FOLIOS]);
  const ultimo = {};
  const mios = {};
  for (const f of actuales[HOJA_FOLIOS].slice(1)) {
    const tabla = String(f[0] || '');
    if (!PROVISIONAL[tabla]) continue;
    ultimo[tabla] = Math.max(Number(f[1]) || 0, ultimo[tabla] || 0) + 1;
    if (String(f[2]) === solicitud) (mios[tabla] ||= []).push(ultimo[tabla]);
  }
  const mapa = new Map();
  for (const [tabla, prov] of Object.entries(provisionales)) {
    const definitivos = mios[tabla] || [];
    if (definitivos.length !== prov.length) throw new Error('No se pudieron apartar los números de las filas nuevas.');
    [...prov].sort((a, b) => a - b).forEach((p, i) => mapa.set(p, definitivos[i]));
  }
  return { mapa, actuales };
}

// Escribe en el archivo solo lo que cambió durante la solicitud, en una sola operación de Google.
// Devuelve provisional -> definitivo, para corregir los id en la respuesta de la API.
//
// Las filas borradas se vacían en lugar de eliminarse: así ninguna fila cambia de lugar, y otra solicitud
// que esté guardando al mismo tiempo nunca escribe ni borra la fila equivocada. La app ignora las filas vacías.
async function guardar(api, ctx) {
  const porHoja = {}; // hoja -> { nuevas: [], cambiadas: [], borradas: [] }
  const de = (hoja) => (porHoja[hoja] ||= { nuevas: [], cambiadas: [], borradas: [] });
  const provisionales = {};
  for (const [tabla, def] of Object.entries(TABLAS)) {
    const antes = ctx.base[tabla];
    const despues = new Map((await todasLasFilas(ctx.client, tabla)).map((f) => [claveDe(def, f), f]));
    const hojaDe = (f) => (def.hojaDe ? def.hojaDe(f) : def.hojas[0]);
    for (const [k, f] of despues) {
      const previa = antes.get(k);
      if (!previa) de(hojaDe(f)).nuevas.push({ tabla, k, f });
      else if (JSON.stringify(previa) !== JSON.stringify(f)) de(hojaDe(f)).cambiadas.push({ tabla, k, f });
    }
    for (const [k, f] of antes) if (!despues.has(k)) de(hojaDe(f)).borradas.push({ tabla, k, f });
  }
  const hojas = Object.keys(porHoja).filter((h) => porHoja[h].cambiadas.length || porHoja[h].borradas.length || porHoja[h].nuevas.length);
  // Id provisionales que siguen existiendo al final de la solicitud (filas nuevas y filas sin id agregadas a mano)
  for (const h of hojas) for (const n of porHoja[h].nuevas) if (esProvisional(n.f.id)) (provisionales[n.tabla] ||= new Set()).add(n.f.id);
  const { idsNuevos } = ctx;
  for (const x of idsNuevos) (provisionales[x.tabla] ||= new Set()).add(x.id);
  const hojasIds = [...new Set(idsNuevos.map((x) => x.hoja))];
  const hojasALeer = [...new Set([...hojas, ...hojasIds])];
  if (!hojasALeer.length) return new Map();

  let mapa = new Map();
  let actuales;
  if (Object.keys(provisionales).length) {
    const prov = Object.fromEntries(Object.entries(provisionales).map(([t, s]) => [t, [...s]]));
    ({ mapa, actuales } = await apartarIds(api, ctx, prov, hojasALeer));
  } else {
    // Vuelve a leer las hojas afectadas para ubicar cada fila por su clave justo antes de escribir
    actuales = await api.leer(hojasALeer);
  }
  const definitivo = (v) => cambiarIds(v, mapa);
  const ids = await api.idsDeHojas();
  const operaciones = [];
  const agregar = [];
  // Escribe el id asignado a las filas que se agregaron a mano sin id (si la fila sigue en su lugar y sin id)
  for (const x of idsNuevos) {
    const f = actuales[x.hoja][x.fila - 1];
    if (f && deCelda('id', f[x.colId]) === undefined && f.some((v) => v !== '' && v !== null && v !== undefined)) {
      operaciones.push(...escribirFila(ids[x.hoja], x.fila, [...Array(x.colId).fill(null), definitivo(x.id)]));
    }
  }
  for (const hoja of hojas) {
    const filas = actuales[hoja];
    const enc = filas[0].map((h) => String(h).trim());
    const { cambiadas, borradas, nuevas } = porHoja[hoja];
    const tabla = (cambiadas[0] || borradas[0] || nuevas[0]).tabla;
    const def = TABLAS[tabla];
    const posicion = new Map();
    for (let i = 1; i < filas.length; i++) {
      const f = {};
      enc.forEach((h, j) => { f[h] = deCelda(h, filas[i][j]); });
      if (f.id === undefined) { const x = idsNuevos.find((n) => n.hoja === hoja && n.fila === i + 1); if (x) f.id = x.id; }
      if (def.clave.every((c) => f[c] !== undefined)) posicion.set(claveDe(def, f), i + 1);
    }
    // Las columnas que no son de la app (si el usuario agregó alguna) no se tocan: null = no escribir
    const cols = new Set(ctx.columnas[tabla]);
    const aFila = (f) => enc.map((h) => (h in f ? definitivo(f[h]) : null));
    const nuevasHoja = [...nuevas];
    for (const c of cambiadas) {
      const r = posicion.get(c.k);
      if (r) operaciones.push(...escribirFila(ids[hoja], r, aFila(c.f)));
      else nuevasHoja.push(c); // la fila ya no está en la hoja: se vuelve a agregar
    }
    for (const b of borradas) {
      const r = posicion.get(b.k);
      if (r) operaciones.push(...escribirFila(ids[hoja], r, enc.map((h) => (cols.has(h) ? '' : null))));
    }
    if (nuevasHoja.length) agregar.push(filasAlFinal(ids[hoja], nuevasHoja.map(({ f }) => enc.map((h) => (h in f ? definitivo(f[h]) : '')))));
  }
  // Primero las filas modificadas y vaciadas (por su lugar actual) y al final las nuevas
  const todas = [...operaciones, ...agregar];
  if (todas.length) await api.lote(todas);
  return mapa;
}

module.exports = { crearApi, cargar, guardar, cambiarIds, TABLAS };
