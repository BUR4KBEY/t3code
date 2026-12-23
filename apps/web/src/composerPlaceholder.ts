import { msg } from "gt-react";

export const DEFAULT_COMPOSER_PLACEHOLDER = msg("Ask anything. @ files, $ skills, / commands");
/** For agents that keep saved secrets, which `@s:` picks from. */
export const SAVED_SECRETS_COMPOSER_PLACEHOLDER = msg(
  "Ask anything. @ files, @s: secrets, $ skills, / commands",
);
