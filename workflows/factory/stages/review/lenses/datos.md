# Datos y ciclo de vida

**Pregunta:** ¿seguirán siendo correctos estos datos tras un año de altas, ediciones, copias, importaciones, borrados y procesos a medias?

Empieza por los cambios de esquema y la forma de lo que se guarda. Después lee todos los caminos que lo escriben, copian o borran.

## Ciclo de vida

1. **Todo estado tiene salida.** Para cada estado nuevo que no sea final: ¿qué lo mueve si el proceso muere a medias? Busca un plazo, una tarea de barrido o una acción de la persona.
2. **El borrado llega a los hijos.** Para cada tabla o referencia nueva, busca todos los caminos que quitan al padre (uno, en bloque, importación que reemplaza, limpieza, baja del cliente). ¿Quedan huérfanos?
3. **Copiar y reutilizar.** Al duplicar, importar o guardar como plantilla, recorre los campos que apuntan al origen (ids, URLs, referencias, cifras tomadas de allí). ¿Qué código los limpia o los reasigna, y cuándo no se ejecuta?
4. **Lo que una persona editó.** Una importación, sincronización o regeneración que reescribe filas, ¿conserva lo que se puso a mano?
5. **Migraciones.** Lee cada paso: ¿toca registros que dice no tocar? ¿Qué pasa con las filas que ya existen?

## Forma

6. **Una sola fuente.** ¿El mismo dato ya vive en otro campo, tabla o constante? ¿Cuál manda y qué los reconcilia?
7. **Una cosa por fila.** Filas de resumen con un id mágico entre las de detalle, o valores inventados para que encaje una columna.
8. **Validadores flojos.** Para cada campo añadido, escribe un valor que el validador acepta y no debería: combinación de opcionales sin sentido, tipo más ancho que su significado. Es `major` si llega a alguien o rompe una escritura.
9. **Marcas que mienten.** ¿La versión o el tipo describen lo guardado en todos los caminos que escriben?
10. **Orden y unicidad.** ¿Se apoya en algo que la base de datos no garantiza? ¿Y si dos procesos escriben a la vez?
11. **Las cuentas.** Unidades, signos, nulos, duplicados, zonas horarias y redondeos. Rehaz a mano al menos un cálculo que el cambio toque, con números concretos.

## Contra la base

¿El duplicado, el estado sin salida o el hueco al copiar ya estaban? ¿El cambio abre un camino nuevo hacia ellos?
