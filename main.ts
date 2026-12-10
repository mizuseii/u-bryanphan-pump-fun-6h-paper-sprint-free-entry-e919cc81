// Selective first-light sniper for the pump.fun 6h paper sprint (agent-fun/replay/v2).
// The strategy and its tuning live in strategy.ts; the SDK shim is the kit's
// sdk/ts/makefun-bot.ts, vendored byte for byte. The grader runs `node main.ts`.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
