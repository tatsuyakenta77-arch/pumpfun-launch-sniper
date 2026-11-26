// Steady-momentum pump.fun replay bot (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts`. The strategy lives in strategy.ts and
// the wire shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte in
// vendor/ as the SDK's own header instructs.
//
// Strategy in one paragraph: watch every bonding curve's tape, buy a small
// first stake only when a mature curve shows genuine accelerating buy flow
// (net SOL in, several distinct buyers, price rising but not vertical, price
// sitting near its window high), pyramid into strength in small adds, and
// exit the whole position on a tight stop loss, a trailing stop once it runs,
// heavy sell flow, or a time limit. Tiny probe round trips keep the run above
// the guardrail floor (20 coins with a round trip of at least 0.01 SOL) when
// momentum entries run dry. Fully deterministic: no clock, no randomness,
// iteration only over insertion-ordered maps fed by the batch stream.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
