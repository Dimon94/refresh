import type * as Scope from "effect/Scope";

export const assertActive = (scope: Scope.Scope) => {
  if (scope.state._tag === "Closed") throw new Error("Plugin is inactive.");
};

export const guardWrite =
  <Args extends unknown[], A>(scope: Scope.Scope, write: (...args: Args) => Promise<A>) =>
  async (...args: Args) => {
    assertActive(scope);
    return write(...args);
  };
