import { act } from "@testing-library/react";

/**
 * The React event handler a rendered element was given, read from React's
 * own props on the DOM node.
 *
 * A pending button is `disabled`, so React drops real clicks on it and the
 * handler's "already in flight" guard can't be reached through the DOM. Tests
 * use this to call the handler the way a stale or doubled activation would,
 * and check the guard still refuses the second request.
 */
export function reactHandler<K extends string>(el: Element, name: K): (...args: unknown[]) => unknown {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  if (!key) throw new Error("not a React-rendered element");
  const props = (el as unknown as Record<string, Record<string, unknown>>)[key]!;
  const fn = props[name];
  if (typeof fn !== "function") throw new Error(`element has no ${name} handler`);
  return fn as (...args: unknown[]) => unknown;
}

/** Calls the element's onClick handler directly, bypassing `disabled`. */
export function invokeClick(el: Element) {
  const fn = reactHandler(el, "onClick");
  act(() => {
    void fn({ preventDefault() {}, stopPropagation() {} });
  });
}
