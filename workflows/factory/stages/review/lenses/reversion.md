# Despliegue y vuelta atrás

**Pregunta:** ¿se puede publicar, apagar y revertir, y qué se pierde por el camino?

**Cuándo no aplica:** si el cambio no escribe datos en un formato nuevo, no migra ni borra, no envía nada hacia fuera, no cambia un contrato que otros consumen y no toca flags ni valores por defecto, no sigas: una lista vacía es la respuesta.

## Qué mirar

1. **De ida y vuelta, o solo de ida.** Es solo de ida si escribe un formato nuevo, migra, borra o envía algo (correos, webhooks, cobros). Un flag lo mantiene reversible hasta la primera escritura nueva. Si la tarea o un documento dicen que se puede revertir y no es cierto, es `major`.
2. **Revertir el código.** Tras fusionar, ¿qué se escribe que el código anterior no sepa leer? ¿Qué vería una persona después de revertir?
3. **Apagar el flag.** Busca dónde se lee. ¿Se puede cambiar sin desplegar en esta plataforma? Míralo en los documentos de despliegue del repo.
4. **Lector y escritor.** ¿El que lee el formato nuevo sale a la vez o antes que el que lo escribe? ¿Todos los caminos marcan la misma versión?
5. **Migraciones.** ¿Un paso «no destructivo» cambia datos que el código anterior aún lee? ¿Hay marcha atrás, y lo restaura todo?
6. **Orden.** ¿Cuándo llega cada pieza a cada entorno? Un paso previo al despliegue no puede usar código que llega con él.
7. **Versiones que conviven.** Durante el despliegue hay piezas nuevas hablando con viejas. ¿Un argumento ahora obligatorio o un campo que desaparece rompe a quien aún no se actualizó? Es `major` si afecta a clientes o automatismos, o deja datos ilegibles. Es `minor`, sin pedir una transición, si nada se guarda, quien llama es interno y poco frecuente, y revertir lo arregla.
8. **Compatibilidad temporal.** Doble escritura o apaños para lo antiguo: ¿qué los termina y dónde está escrito?

## Contra la base

¿La vuelta atrás ya estaba limitada allí? ¿El cambio la empeora? ¿Qué datos antiguos leía ese código?
