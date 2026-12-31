---
name: backtest
description: Compare the bus arrival model before and after a change, on one frozen copy of the data and the 3 test windows of validateMl. Use after changing predictor.ts, features.ts, ml.ts, nn.ts, accuracy.ts, timetable.ts or backtest.ts, and before claiming that a model change helps. With --velos, compares the bike forecasts instead (after changing bikePredictor.ts or bikeMl.ts).
argument-hint: "[git ref to compare with, default HEAD] [days, default 7] [--velos] [--base=a.db,b.db]"
context: fork
agent: runner
---

Run this from the repository root, with a shell timeout of 600000 (about 1 minute on one day of data, longer with more):

```bash
deno run --no-prompt --allow-read --allow-write --allow-run=git .claude/skills/backtest/compare.ts $ARGUMENTS
```

"Before" is the git ref, "after" is the working tree. The script reads a temporary copy of `data/optymo.db`, never writes to the real one, and deletes the copy at the end.

With `--base=a.db,b.db` (databases written by `server/simulate.ts`, about 13 minutes for 65 of them: run it in the background), it scores both versions on the windows of each database's `fenetres` table, or on `--fenetres=from/split/to,…` (ISO dates), and prints the mean per scenario. The facts below then become: the scenarios where `p90` moves by more than 1 %, and any `n` shown.

With `--velos`, it scores the bike forecasts (mean error in bikes) at 15, 30 and 60 min, then the current count against the usual one at 3, 6 and 12 h. The facts below then become: the rows where `model` or `ml` changes, any `n` that differs, and the rows where `model` or `ml` beats `persistence`.

Return its whole output word for word, in a code block, then these facts only:

- the windows (F1, F2, F3) where `median`, `p90` or `bias` moves away from 0 after the change;
- any row where `n` differs before and after: the two versions were then not scored on the same cases (always so for a ref older than 2026-12-25 above 10,000 test arrivals, see `MAX_TESTS` in `backtest.ts`);
- whether the `ml` rows equal the `model` rows, which means the ML model is empty (too few days of data); same question for the `nn` rows (neural network, `-` for a version without it).

Do not say whether the change is good: the main model decides.
