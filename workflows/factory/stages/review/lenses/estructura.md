# Código que queda

**Pregunta:** ¿lo que se tocó queda mejor o peor que en la base, y los tests lo protegen?

No pidas un refactor que el cambio no necesitaba. El hallazgo es agrandar un problema o repetir algo que ya existía.

## Qué mirar

1. **Reutilizar antes de escribir.** Para cada ayudante, formateador, tabla de constantes o normalizador nuevo, busca con `grep` en el repo y en las dependencias (`package.json` o equivalente) algo que ya lo haga. Di qué encontraste y dónde.
2. **Reglas repetidas.** La misma condición, lista o política en dos sitios: interfaz y servidor, script y ruta. ¿Qué pasa cuando cambie una?
3. **Archivos grandes que crecen.** Si ya pasaba de unas 400 líneas y suma más de 50, ¿lo nuevo cabía en su propio módulo?
4. **Sustituido y no borrado.** ¿Sigue ahí el código, la tabla o el flag que esto reemplaza? ¿Algo dice cuándo se va?
5. **Capa equivocada.** Lógica de negocio en una ruta o una página cuando el repo la guarda en otro sitio. Compara con el código vecino.
6. **Profundidad.** Para cada módulo nuevo: si lo borras, ¿su complejidad desaparece (solo pasaba llamadas) o reaparece en cada sitio que lo usa? ¿Qué hay que saber para usarlo? ¿Alguien de fuera toca sus tablas o sus interioridades?
7. **Apaños sobre apaños.** Una capa de compatibilidad encima de otra.
8. **Convenciones del repo.** Lee las que estén escritas y cuenta los incumplimientos solo en las líneas añadidas.
9. **Páginas y componentes.** ¿Uno solo lleva datos, estado de la URL, temporizadores y varios cálculos encadenados? ¿La carga cambia de tamaño al terminar? Un patrón viejo en un archivo nuevo es `introducido`, aunque la base tenga muchos.
10. **Tests.** Para cada comportamiento nuevo o arreglado: ¿fallaría el test si vuelve el error? Desconfía del que repite el cálculo del código, solo mira que algo existe, simula justo lo que debería probar, o se aflojó en este cambio. Mira también qué camino de error queda sin probar.

## Gravedad

Un hallazgo suelto de estructura es `minor`. Tres o más en el mismo módulo nuevo son un solo `major`, con todos en el escenario. Un test que no protege lo que dice proteger es `major` si lo que deja pasar hace daño.
