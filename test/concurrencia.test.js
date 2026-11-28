// 20 personas usando la app al mismo tiempo con Google Sheets como base de datos.
// El servidor falso tarda al azar en responder (como la red) y aplica un límite de llamadas como el de Google,
// así que las solicitudes se cruzan de verdad y algunas reciben 429 y se reintentan.
const test = require('node:test');
const assert = require('node:assert');

process.env.GOOGLE_SHEET_ID = 'hoja-de-prueba';
const app = require('../src/app');
const { db } = require('../src/db');
const { iniciar, cliente } = require('./escenario');
const { crearHojaFalsa } = require('./hoja-falsa');

const N = 20;
const sinRepetidos = (lista) => new Set(lista).size === lista.length;

test('20 personas a la vez: pendientes, tareas, horas, eventos e incidencias sin perder ni repetir filas', async () => {
  const falsa = crearHojaFalsa({ demoraMs: 80, cuota: { lecturas: 60, escrituras: 60, ventanaMs: 1000 } });
  db.configurarSheets({ fetch: falsa.fetch, token: async () => 'token-falso', spreadsheetId: 'hoja-de-prueba', esperaBaseMs: 100 });
  const { server, base } = await iniciar(app);
  try {
    const jefa = cliente(base);
    assert.equal((await jefa('POST', '/api/setup', { empresa: 'Acme', nombre: 'Jefa', username: 'jefa', password: 'Secreta123' })).status, 200);
    const nombres = Array.from({ length: N }, (_, i) => `persona${i + 1}`);
    // El alta de colaboradores también va en paralelo
    const altas = await Promise.all(nombres.map((n) => jefa('POST', '/api/users', { nombre: n, username: n })));
    assert.ok(altas.every((r) => r.status === 200), JSON.stringify(altas.map((r) => r.data)));
    assert.ok(sinRepetidos(altas.map((r) => r.data.id)), 'cada colaborador tiene su propio id');
    const idDe = Object.fromEntries(nombres.map((n, i) => [n, altas[i].data.id]));

    // Todos entran y cambian su contraseña a la vez
    const c = Object.fromEntries(nombres.map((n) => [n, cliente(base)]));
    const logins = await Promise.all(nombres.map((n) => c[n]('POST', '/api/login', { username: n, password: n })));
    assert.ok(logins.every((r) => r.status === 200));
    const claves = await Promise.all(nombres.map((n) => c[n]('POST', '/api/me/password', { nueva: `${n}Clave1` })));
    assert.ok(claves.every((r) => r.status === 200), JSON.stringify(claves.map((r) => r.data)));

    // A la vez: cada persona crea un pendiente, un evento y una incidencia, y la jefa asigna una tarea a cada quien
    const [pendientes, eventos, incidencias, tareas] = await Promise.all([
      Promise.all(nombres.map((n) => c[n]('POST', '/api/tasks', { titulo: `Pendiente de ${n}` }))),
      Promise.all(nombres.map((n) => c[n]('POST', '/api/events', { titulo: `Evento de ${n}`, fecha_inicio: '2026-12-10' }))),
      Promise.all(nombres.map((n) => c[n]('POST', '/api/incidents', { tipo: 'permiso', fecha_inicio: '2026-12-15', motivo: `Motivo de ${n}` }))),
      Promise.all(nombres.map((n) => jefa('POST', '/api/tasks', { titulo: `Tarea para ${n}`, personal: false, responsables: [idDe[n]] }))),
    ]);
    for (const lote of [pendientes, eventos, incidencias, tareas]) {
      assert.ok(lote.every((r) => r.status === 200), JSON.stringify(lote.map((r) => r.data)));
    }
    assert.ok(sinRepetidos([...pendientes, ...tareas].map((r) => r.data.id)), 'tareas y pendientes con id distintos');
    assert.ok(sinRepetidos(eventos.map((r) => r.data.id)));
    assert.ok(sinRepetidos(incidencias.map((r) => r.data.id)));

    // A la vez: cada persona registra horas en su pendiente y en su tarea, y avanza su tarea
    const horas = await Promise.all(nombres.flatMap((n, i) => [
      c[n]('POST', `/api/tasks/${pendientes[i].data.id}/horas`, { horas: '0.30', fecha: '2026-11-27' }),
      c[n]('POST', `/api/tasks/${tareas[i].data.id}/horas`, { horas: '1.15', fecha: '2026-11-27' }),
      c[n]('PUT', `/api/tasks/${tareas[i].data.id}`, { estado: 'en_progreso', comentario: `Avance de ${n}` }),
    ]));
    assert.ok(horas.every((r) => r.status === 200), JSON.stringify(horas.map((r) => r.data)));

    // A la vez: la mitad borra su evento mientras la otra mitad cambia el suyo (borrar no debe mover otras filas)
    const cambios = await Promise.all(nombres.map((n, i) => (i % 2
      ? c[n]('DELETE', `/api/events/${eventos[i].data.id}`)
      : c[n]('PUT', `/api/events/${eventos[i].data.id}`, { titulo: `Evento de ${n} (cambiado)`, fecha_inicio: '2026-12-11' }))));
    assert.ok(cambios.every((r) => r.status === 200), JSON.stringify(cambios.map((r) => r.data)));

    // ---- Lo que quedó en Google Sheets ----
    const ids = (h) => falsa.filas(h).map((f) => f.id);
    for (const h of ['Usuarios', 'Historial_Tareas', 'Horas', 'Calendario', 'Incidencias']) assert.ok(sinRepetidos(ids(h)), `sin id repetidos en ${h}`);
    assert.ok(sinRepetidos([...ids('Tareas'), ...ids('Pendientes')]), 'sin id repetidos entre Tareas y Pendientes');
    assert.equal(falsa.filas('Usuarios').length, N + 1);
    assert.equal(falsa.filas('Pendientes').length, N);
    assert.equal(falsa.filas('Tareas').length, N);
    assert.equal(falsa.filas('Incidencias').length, N);
    assert.equal(falsa.filas('Horas').length, 2 * N);
    assert.deepEqual(falsa.filas('Calendario').map((e) => e.titulo).sort(),
      nombres.filter((_, i) => i % 2 === 0).map((n) => `Evento de ${n} (cambiado)`).sort());
    // Cada pendiente y cada tarea con su responsable correcto, y cada hora en la tarea correcta
    for (const [i, n] of nombres.entries()) {
      const p = falsa.filas('Pendientes').find((f) => f.id === pendientes[i].data.id);
      assert.equal(p.titulo, `Pendiente de ${n}`); assert.equal(p.creado_por, idDe[n]);
      const t = falsa.filas('Tareas').find((f) => f.id === tareas[i].data.id);
      assert.equal(t.titulo, `Tarea para ${n}`); assert.equal(t.estado, 'en_progreso');
      assert.deepEqual(falsa.filas('Responsables').filter((r) => r.task_id === t.id).map((r) => r.user_id), [idDe[n]]);
      assert.deepEqual(falsa.filas('Horas').filter((h) => h.user_id === idDe[n]).map((h) => h.task_id).sort(), [p.id, t.id].sort());
      assert.equal(falsa.filas('Incidencias').find((f) => f.id === incidencias[i].data.id).motivo, `Motivo de ${n}`);
    }
    assert.ok(falsa.rechazadas() > 0, 'la prueba sí llegó al límite de llamadas de Google');

    // ---- Lo que ve cada persona en el ERP ----
    const vistas = await Promise.all(nombres.map(async (n) => {
      const nuevo = cliente(base);
      const l = await nuevo('POST', '/api/login', { username: n, password: `${n}Clave1` });
      return { l, tareas: await nuevo('GET', '/api/tasks'), inc: await nuevo('GET', '/api/incidents') };
    }));
    for (const [i, n] of nombres.entries()) {
      const v = vistas[i];
      assert.equal(v.l.status, 200, `${n} entra con su nueva contraseña`);
      assert.deepEqual(v.tareas.data.map((t) => t.titulo).sort(), [`Pendiente de ${n}`, `Tarea para ${n}`].sort());
      assert.deepEqual(v.tareas.data.map((t) => t.horas_total).sort(), [0.3, 1.15].sort());
      assert.deepEqual(v.inc.data.map((x) => x.motivo), [`Motivo de ${n}`]);
    }
  } finally { server.close(); }
});
