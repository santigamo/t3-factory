# Fallos, límites y coste

**Pregunta:** ¿qué pasa cuando esto va lento, falla o lo llaman mil veces, y se enteraría alguien?

Empieza por cada llamada hacia fuera del diff: HTTP, modelos, proveedores, tareas largas y trabajo en segundo plano.

## Qué mirar

1. **Tiempo.** ¿Cada etapa tiene su plazo? Si tras un fallo hay una alternativa, ¿cuánto le queda en el peor caso? Compáralo con el límite de la plataforma.
2. **Cortado a medias.** Si un despliegue o un plazo mata el proceso, ¿qué quedó escrito y qué no se escribirá nunca? Lo mismo con dos llamadas seguidas desde el navegador, o una que compite con un temporizador y acaba más tarde.
3. **Abierto o cerrado.** Cuando una dependencia falla o responde algo inesperado, ¿se para o sigue? Si la comprobación de seguridad no está disponible, ¿la acción protegida se ejecuta igual?
4. **Un fallo que afecta a muchos.** ¿Un elemento malo para el lote entero? ¿Un error general del proveedor se toma por un problema de cada cliente y actúa sobre todos?
5. **Errores que se ven.** `catch` vacío, un aviso en consola o un valor por defecto en silencio. ¿Se distingue una causa de otra? En una frontera (HTTP, CLI, log), ¿dice qué falló y qué hacer, sin enseñar secretos ni datos personales? ¿Cambia un código o nombre de error que otros comparan?
6. **Reintentos.** ¿Solo ante fallos pasajeros (plazo agotado, 5xx, límite de ritmo) y nunca ante validación o permisos? ¿Tienen tope y espera? ¿Repetir duplica un efecto?
7. **Recuperación.** Cuando el fallo pasa, ¿vuelve solo? ¿Cuánto tarda en el peor caso, y qué sigue parado mientras tanto?
8. **Abuso y coste.** ¿Qué entradas arrancan trabajo de pago o sin límite? ¿El repo ya tiene un limitador que aquí no se usa? ¿Se salta el tope borrando y volviendo a crear? ¿Bucles o consultas que crecen con los datos?
9. **Después de responder.** En segundo plano, ¿con qué identidad corre, y puede haber caducado?
10. **Lo que se da por hecho.** ¿Se apoya en un endpoint, campo o valor de otro servicio que nadie ha documentado ni comprobado?
11. **Apagarlo.** En un incidente, ¿cómo se desactiva? Si hay que romper otra cosa, es un hallazgo.

## Contra la base

¿El plazo compartido, la falta de límite o el error callado ya estaban? ¿El cambio les añade carga?
