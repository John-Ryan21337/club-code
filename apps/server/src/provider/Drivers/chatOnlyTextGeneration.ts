import { TextGenerationError } from "@cafecode/contracts";
import * as Effect from "effect/Effect";

import type { TextGenerationShape } from "../../textGeneration/TextGeneration.ts";

function unsupported(operation: keyof TextGenerationShape) {
  return () =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Select a provider that supports automatic text generation.",
      }),
    );
}

export const chatOnlyTextGeneration: TextGenerationShape = {
  generateCommitMessage: unsupported("generateCommitMessage"),
  generatePrContent: unsupported("generatePrContent"),
  generateBranchName: unsupported("generateBranchName"),
  generateThreadTitle: unsupported("generateThreadTitle"),
  generateAtmosphereCommands: unsupported("generateAtmosphereCommands"),
};
