// Servidor falso de Google Sheets en memoria (implementa solo lo que usa la app)
const ENCABEZADOS = {
  Usuarios: ['id', 'username', 'password_hash', 'nombre', 'rol', 'puesto', 'departamento', 'email', 'telefono', 'fecha_ingreso', 'cumpleanos', 'activo', 'creado_en', 'debe_cambiar_password'],
  Tareas: ['id', 'titulo', 'descripcion', 'prioridad', 'fecha_limite', 'estado', 'personal', 'creado_por', 'creado_en', 'actualizado_en'],
  Pendientes: ['id', 'titulo', 'descripcion', 'prioridad', 'fecha_limite', 'estado', 'personal', 'creado_por', 'creado_en', 'actualizado_en'],
  Responsables: ['task_id', 'user_id'],
  Historial_Tareas: ['id', 'task_id', 'user_id', 'accion', 'detalle', 'creado_en'],
  Horas: ['id', 'task_id', 'user_id', 'fecha', 'horas', 'nota', 'creado_en'],
  Calendario: ['id', 'titulo', 'descripcion', 'tipo', 'fecha_inicio', 'fecha_fin', 'hora', 'general', 'creado_por', 'creado_en'],
  Incidencias: ['id', 'user_id', 'tipo', 'fecha_inicio', 'fecha_fin', 'motivo', 'estado', 'revisado_por', 'comentario_revision', 'creado_en', 'revisado_en'],
  Configuracion: ['clave', 'valor'],
  Sesiones: ['token', 'user_id', 'expira_en'],
  Intentos_Login: ['clave', 'intentos', 'desde'],
};

// opciones.demoraMs: demora al azar de cada llamada (como la red), para probar solicitudes simultáneas.
// opciones.cuota: { lecturas, escrituras, ventanaMs }: responde 429 como Google si se pasa del límite.
function crearHojaFalsa(opciones = {}) {
  const hojas = { Instrucciones: [['Texto libre']] };
  Object.entries(ENCABEZADOS).forEach(([h, e]) => { hojas[h] = [[...e]]; });
  hojas.Configuracion.push(['nombre_empresa', 'Mi Empresa'], ['admin_ve_pendientes_personales', '0']);
  const ids = Object.fromEntries(Object.keys(hojas).map((h, i) => [h, i]));
  let llamadas = 0;
  let rechazadas = 0;
  const usadas = { lecturas: [], escrituras: [] };
  const valor = (c) => {
    const v = c && c.userEnteredValue;
    if (!v) return '';
    return 'numberValue' in v ? v.numberValue : 'boolValue' in v ? v.boolValue : v.stringValue;
  };
  const hojaPorId = (sheetId) => Object.keys(ids).find((k) => ids[k] === sheetId);
  const nombre = (r) => decodeURIComponent(r).split('!')[0].replace(/^'|'$/g, '').replace(/''/g, "'");
  const ok = (data) => ({ ok: true, status: 200, json: async () => data });
  const recortar = (filas) => {
    const out = filas.map((f) => { const c = [...f]; while (c.length && (c[c.length - 1] === '' || c[c.length - 1] == null)) c.pop(); return c; });
    while (out.length && !out[out.length - 1].length) out.pop();
    return out;
  };

  async function fetchFalso(url, opt = {}) {
    if (opciones.demoraMs) await new Promise((r) => setTimeout(r, Math.random() * opciones.demoraMs));
    llamadas++;
    if (opciones.cuota) {
      const tipo = (opt.method || 'GET') === 'GET' ? 'lecturas' : 'escrituras';
      const ahora = Date.now();
      usadas[tipo] = usadas[tipo].filter((t) => ahora - t < opciones.cuota.ventanaMs);
      if (usadas[tipo].length >= opciones.cuota[tipo]) {
        rechazadas++;
        return { ok: false, status: 429, json: async () => ({ error: { message: 'Quota exceeded' } }) };
      }
      usadas[tipo].push(ahora);
    }
    const u = new URL(url);
    const ruta = decodeURIComponent(u.pathname.replace(/^\/v4\/spreadsheets\/[^/:]+/, ''));
    const cuerpo = opt.body ? JSON.parse(opt.body) : null;
    if (ruta === '/values:batchGet') {
      return ok({ valueRanges: u.searchParams.getAll('ranges').map((r) => ({ values: structuredClone(recortar(hojas[nombre(r)] || [])) })) });
    }
    if (ruta === '' && u.searchParams.get('fields')) {
      return ok({ sheets: Object.keys(hojas).map((t) => ({ properties: { title: t, sheetId: ids[t] } })) });
    }
    if (ruta === '/values:batchUpdate') {
      for (const d of cuerpo.data) {
        const h = hojas[nombre(d.range)];
        const [, letras, num] = d.range.split('!')[1].match(/^([A-Z]+)(\d+)$/);
        const col = [...letras].reduce((a, c) => a * 26 + c.charCodeAt(0) - 64, 0) - 1;
        const fila = Number(num) - 1;
        h[fila] ||= [];
        d.values[0].forEach((v, j) => { if (v !== null) h[fila][col + j] = v; });
      }
      return ok({});
    }
    if (ruta.startsWith('/values/') && ruta.endsWith(':append')) {
      const h = hojas[nombre(ruta.slice(8, -7))];
      const ultima = recortar(h).length;
      h.splice(ultima, 0, ...cuerpo.values.map((f) => [...f]));
      return ok({});
    }
    if (ruta === ':batchUpdate') {
      // Como Google: todas las operaciones se aplican juntas o ninguna
      const copia = structuredClone(hojas);
      const copiaIds = { ...ids };
      try {
        for (const r of cuerpo.requests) {
          if (r.addSheet) {
            const t = r.addSheet.properties.title;
            if (hojas[t]) throw new Error(`A sheet with the name "${t}" already exists.`);
            hojas[t] = []; ids[t] = Math.max(...Object.values(ids)) + 1;
          } else if (r.appendCells) {
            const h = hojas[hojaPorId(r.appendCells.sheetId)];
            const ultima = recortar(h).length;
            h.splice(ultima, h.length - ultima, ...r.appendCells.rows.map((f) => f.values.map(valor)));
          } else if (r.updateCells) {
            const { sheetId, rowIndex, columnIndex } = r.updateCells.start;
            const h = hojas[hojaPorId(sheetId)];
            r.updateCells.rows.forEach((f, i) => {
              h[rowIndex + i] ||= [];
              f.values.forEach((c, j) => { h[rowIndex + i][columnIndex + j] = valor(c); });
            });
          } else if (r.deleteDimension) {
            const { sheetId, startIndex, endIndex } = r.deleteDimension.range;
            hojas[hojaPorId(sheetId)].splice(startIndex, endIndex - startIndex);
          } else throw new Error('Operación falsa no soportada');
        }
      } catch (e) {
        Object.keys(hojas).forEach((k) => { if (!(k in copia)) delete hojas[k]; });
        Object.assign(hojas, copia);
        Object.keys(ids).forEach((k) => { if (!(k in copiaIds)) delete ids[k]; });
        return { ok: false, status: 400, json: async () => ({ error: { message: e.message } }) };
      }
      return ok({});
    }
    return { ok: false, status: 404, json: async () => ({ error: { message: `Ruta falsa no soportada: ${ruta}` } }) };
  }

  // Convierte una hoja en objetos (como la vería una persona)
  // (las filas vacías no cuentan: así quedan las filas borradas por la app)
  const filas = (h) => recortar(hojas[h]).slice(1).filter((f) => f.some((v) => v !== '' && v != null))
    .map((f) => Object.fromEntries(hojas[h][0].map((c, i) => [c, f[i]])));
  return { hojas, fetch: fetchFalso, filas, llamadas: () => llamadas, rechazadas: () => rechazadas };
}

module.exports = { crearHojaFalsa };
