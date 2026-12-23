# Fronteras de confianza

**Pregunta:** ¿qué se cree el servidor solo porque alguien se lo dijo, y puede algo llegar a lo que es de otro?

Lee los dos lados. Quien solo mira el servidor no ve las reglas que existen únicamente en la interfaz.

## Lo básico, en cada entrada nueva o cambiada

1. **Quién y sobre qué.** En cada ruta, función pública, tarea o consulta: ¿se comprueba la sesión, el permiso y que el recurso es de esa persona u organización? Prueba a cambiar un id por otro ajeno. Nadie más lo comprueba por ti.
2. **Validación.** ¿Se valida la entrada en el servidor: tipo, tamaño y valores permitidos?
3. **El dueño en cada clave.** En cada índice, clave, caché, búsqueda y borrado nuevos, ¿entra el dueño? Si la clave es global, recorre qué pasa con dos clientes.

## Desde la interfaz

4. **Reglas que solo están en la interfaz.** Busca en lo añadido listas y topes (`ALLOWED_*`, `MAX_*`), `.filter(` sobre lo que se puede elegir, `disabled=`, validación en el cliente. Para cada una, abre la función que recibe el valor y busca la misma comprobación. Si falta: ¿qué consigue ahora una llamada directa que antes no? Un estado nuevo, guardar algo prohibido o arrancar trabajo de pago es `major`. Si no consigue nada nuevo, no es un hallazgo.
5. **La misma regla dos veces.** Si la aplican interfaz y servidor, compara las dos condiciones término a término. ¿Qué ve la persona cuando no coinciden?

## Desde el servidor

6. **Hechos que pone quien llama.** Argumentos que se guardan o se usan como ciertos: un estado, una procedencia, una fecha, un hash. ¿Puede alguien enviar uno falso? ¿Qué afirmaría o desbloquearía?
7. **Funciones internas a la vista.** ¿Se puede llamar desde fuera a algo pensado solo para otra función o una tarea? ¿Qué se salta esa llamada?
8. **Hermanas con otra puerta.** En el mismo módulo, ¿una función se salta un permiso, un flag o una comprobación que las demás aplican?
9. **Texto ajeno que viaja.** Lo que escribe una persona o viene de una URL, ¿acaba en SQL, en la shell, en una ruta de archivo, en HTML, en el prompt de un modelo o en otra pantalla? ¿Qué lo limpia?
10. **Secretos y datos personales.** ¿Aparecen en el código, los logs, una URL, una respuesta o el navegador?

## Contra la base

¿Ya se fiaba así de quien llama? ¿Las funciones vecinas comprueban esto en el servidor? Si lo hacen, el cambio rompe un patrón.
