/**
 * The DOM event surface these files actually use.
 *
 * Why not the DOM lib: `web/src` is also type-checked by the Workers project
 * (`tsconfig.json`), whose `@cloudflare/workers-types` redefine `Request`,
 * `Response`, `Blob`… Pulling `lib.dom` in makes every `src/` file using those
 * types fail. These two aliases give the form controls the one member they
 * need — `event.target.value` — without pulling the conflicting globals.
 */

/**
 * Input content as an uncontrolled form control sees it. The Workers event
 * types declare `target` without `value`, so the handler accepts either read
 * path and callers narrow with `(event.target as { value?: string }).value`.
 */
export interface InputChangeEvent {
  target: object;
}

/** `event.target.value` without the DOM lib's `value` member. */
export function eventValue(event: InputChangeEvent): string {
  const target = event.target as { value?: unknown };
  return typeof target?.value === "string" ? target.value : "";
}

/** Keystroke/blur of a form control. */
export interface InputFieldEvent extends InputChangeEvent {
  key?: string;
}
