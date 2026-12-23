# Decisiones y alcance

**Pregunta:** ¿hace lo que pide la tarea, entero y nada más, y lo que cuesta deshacer se decidió a propósito?

## Qué mirar

1. **La tarea, punto por punto.** Qué pide y dónde está en el diff. Falta algo, hay algo que nadie pidió, o contradice una decisión humana ya dada.
2. **Lo que cuesta deshacer.** Dónde viven los datos, un valor por defecto que cambia, una tabla, función pública, endpoint o flag nuevos, una dependencia externa. ¿Lo pide la tarea, una decisión o un documento del repo? Si nadie lo decidió y había a la vista una opción más barata o más segura, es un hallazgo.
3. **La arquitectura escrita.** Lee en el commit base lo que dice de dónde va cada cosa (`AGENTS.md`, documento de arquitectura, ADR). Mover trabajo a otra capa, o ir contra una decisión escrita sin decirlo, es un hallazgo.
4. **Fuentes que no cuadran.** Tarea, decisiones y documentos que cita el cambio: si se contradicen en lo principal, la decisión no está tomada.
5. **Quién usa lo nuevo.** Para cada función pública, tabla, endpoint o flag nuevos, busca quién los llama en el commit a revisar. Sin nadie, es código especulativo.
6. **Cambios mezclados.** ¿Lleva cosas independientes, de modo que revertir una arrastra a las otras?
7. **Decisiones aplazadas.** Busca en lo añadido «por confirmar», «sin probar», `TODO`: ¿es una medida pendiente o una decisión que se esquivó?
8. **Valores por defecto.** Si cambia para todos, ¿qué prueba hay de que es mejor, y esa prueba mide el riesgo que importa?

## Contra la base

¿La decisión ya estaba tomada allí y el cambio la sigue, o le da la vuelta sin decirlo? ¿Lo especulativo ya estaba?
