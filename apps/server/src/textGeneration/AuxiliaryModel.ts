import { textGeneratorForSelection } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "./TextGenerators.ts";

export class AuxiliaryModel extends Context.Service<
  AuxiliaryModel,
  {
    /**
     * Makes one bounded structured request to the configured Tools and text generation API.
     * Call after local screening. Undefined means the request could not be answered.
     */
    readonly generate: <S extends Schema.Top>(input: {
      readonly prompt: string;
      readonly outputSchema: S;
    }) => Effect.Effect<S["Type"] | undefined, never, S["DecodingServices"]>;
  }
>()("t3/textGeneration/AuxiliaryModel") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const generators = yield* TextGenerators.TextGenerators;
  const permits = yield* Semaphore.make(2);

  const generate: AuxiliaryModel["Service"]["generate"] = Effect.fn("AuxiliaryModel.generate")(
    function* (input) {
      if (input.prompt.length > 8_000) return undefined;
      const current = yield* settings.getSettings;
      const selected = current.textGenerationModelSelection;
      if (textGeneratorForSelection(current, selected.instanceId)?.enabled !== true)
        return undefined;
      const runner = yield* generators.runner(selected.instanceId);
      if (runner === undefined) return undefined;
      return yield* runner({
        ...input,
        operation: "generateAuxiliary",
        cwd: ".",
        modelSelection: selected,
        allowFallback: false,
        maxOutputTokens: 256,
      });
    },
    (request) =>
      permits
        .withPermitsIfAvailable(1)(request)
        .pipe(
          Effect.map(Option.getOrUndefined),
          Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.undefined }),
          Effect.orElseSucceed(() => undefined),
        ),
  );

  return AuxiliaryModel.of({ generate });
});

export const layer = Layer.effect(AuxiliaryModel, make);
