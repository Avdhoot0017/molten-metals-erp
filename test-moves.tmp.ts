/**
 * The piece and scrap arithmetic, on its own.
 *
 * These are the functions that decide where castings stand and how much metal
 * goes into stock, so they are tested without a server or a database in the
 * way: a failure here is a wrong number in inventory, and it has to be
 * impossible to mistake for a routing or permissions problem.
 */
import {
  productionMoves,
  fettlingMoves,
  stageColumns,
  describeStage,
  judgingStep,
  rejectKey,
  type RouteStepRef,
} from "./lib/pieces";
import {
  fettlingScrapMovements,
  rejectedScrapWeight,
  scrapDelta,
} from "./lib/fettling";
import { meltWeightOf } from "./lib/parts";

let passed = 0;
const failures: string[] = [];
function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(`${name}\n       expected ${e}\n       actual   ${a}`);
    console.log(`  FAIL ${name}\n       expected ${e}\n       actual   ${a}`);
  }
}

// A cored part: fettling, then DECORING (which judges), then riser cutting
const CORED: RouteStepRef[] = [
  { id: "s1", sequence: 1, activityTypeId: "fettle", judgesRejects: false },
  { id: "s2", sequence: 2, activityTypeId: "decore", judgesRejects: true },
  { id: "s3", sequence: 3, activityTypeId: "riser", judgesRejects: false },
];
// A plain part: nothing judges
const PLAIN: RouteStepRef[] = [
  { id: "p1", sequence: 1, activityTypeId: "riser", judgesRejects: false },
];
const routes = new Map([
  ["cored", CORED],
  ["plain", PLAIN],
  ["noroute", [] as RouteStepRef[]],
]);

const flat = (m: ReturnType<typeof productionMoves>) =>
  Object.fromEntries(
    [...m].map(([part, stages]) => [part, Object.fromEntries([...stages])])
  );

console.log("\nstage keys");
check("REJECT: maps to kind REJECT", stageColumns("REJECT:s2"), {
  kind: "REJECT",
  routeStepId: "s2",
});
check("REWORK: still maps to REWORK", stageColumns("REWORK:s2"), {
  kind: "REWORK",
  routeStepId: "s2",
});
check("STEP: still maps to WAITING", stageColumns("STEP:s2"), {
  kind: "WAITING",
  routeStepId: "s2",
});
check("READY unchanged", stageColumns("READY"), { kind: "READY", routeStepId: null });
check("rejectKey builds the key", rejectKey("s2"), "REJECT:s2");
check(
  "a reject pile reads as a place",
  describeStage("REJECT:s2", CORED, new Map([["decore", "De Coring"]])),
  "the rejected castings at De Coring"
);
check(
  "a repair pile still reads as one",
  describeStage("REWORK:s2", CORED, new Map([["decore", "De Coring"]])),
  "rework from De Coring"
);
check("the judging step is found", judgingStep(CORED)?.id, "s2");
check("a plain route has none", judgingStep(PLAIN), null);

console.log("\ncasting a batch");
check(
  "a plain part: only the good castings go on the floor",
  flat(productionMoves([{ partId: "plain", goodParts: 8, rejectedParts: 2 }], routes)),
  { plain: { "STEP:p1": 8 } }
);
check(
  "a cored part: rejects queue at the judging step, good at step 1",
  flat(productionMoves([{ partId: "cored", goodParts: 8, rejectedParts: 2 }], routes)),
  { cored: { "STEP:s1": 8, "REJECT:s2": 2 } }
);
check(
  "a cored part with no rejects puts nothing in the pile",
  flat(productionMoves([{ partId: "cored", goodParts: 8, rejectedParts: 0 }], routes)),
  { cored: { "STEP:s1": 8 } }
);
check(
  "a cored part that was ALL rejected still queues them",
  flat(productionMoves([{ partId: "cored", goodParts: 0, rejectedParts: 5 }], routes)),
  { cored: { "REJECT:s2": 5 } }
);
check(
  "a part with no route goes straight to finished stock, rejects nowhere",
  flat(productionMoves([{ partId: "noroute", goodParts: 3, rejectedParts: 1 }], routes)),
  { noroute: { READY: 3 } }
);
check(
  "rejectedParts left out behaves exactly as before",
  flat(productionMoves([{ partId: "cored", goodParts: 8 }], routes)),
  { cored: { "STEP:s1": 8 } }
);

console.log("\na day at the bench");
check(
  "decoring the GOOD queue moves pieces on to riser cutting",
  flat(
    fettlingMoves(
      [{ partId: "cored", routeStepId: "s2", partsCompleted: 8, partsRejected: 0 }],
      routes
    )
  ),
  { cored: { "STEP:s2": -8, "STEP:s3": 8 } }
);
check(
  "decoring the good queue, 2 found bad and sent for repair",
  flat(
    fettlingMoves(
      [
        {
          partId: "cored",
          routeStepId: "s2",
          partsCompleted: 8,
          partsRejected: 2,
          reworkQty: 2,
        },
      ],
      routes
    )
  ),
  { cored: { "STEP:s2": -8, "STEP:s3": 6, "REWORK:s2": 2 } }
);
check(
  "decoring the REJECT pile: all to the melt, none rejoins the route",
  flat(
    fettlingMoves(
      [
        {
          partId: "cored",
          routeStepId: null,
          rejectFromStepId: "s2",
          partsCompleted: 3,
          partsRejected: 3,
        },
      ],
      routes
    )
  ),
  { cored: { "REJECT:s2": -3 } }
);
check(
  "decoring the reject pile, one saved by a weld",
  flat(
    fettlingMoves(
      [
        {
          partId: "cored",
          routeStepId: null,
          rejectFromStepId: "s2",
          partsCompleted: 3,
          partsRejected: 3,
          reworkQty: 1,
        },
      ],
      routes
    )
  ),
  { cored: { "REJECT:s2": -3, "REWORK:s2": 1 } }
);
check(
  "repair work is untouched by any of this",
  flat(
    fettlingMoves(
      [
        {
          partId: "cored",
          routeStepId: null,
          reworkFromStepId: "s2",
          returnStepId: "s2",
          partsCompleted: 4,
          partsRejected: 1,
        },
      ],
      routes
    )
  ),
  { cored: { "REWORK:s2": -4, "STEP:s2": 3 } }
);

console.log("\nscrap into stock");
const part6 = { weightPerPiece: 1000, alloyGrade: "LM6" };
const part9 = { weightPerPiece: 1000, alloyGrade: "LM9" };
const scrap = (items: Parameters<typeof fettlingScrapMovements>[0]) =>
  Object.fromEntries(fettlingScrapMovements(items));

check(
  "a runner weighed with no rejects at all is still booked",
  scrap([{ partsRejected: 0, runnerRaiserWeight: 8400, part: part6 }]),
  { RUNNER_RAISER_LM6: 8400 }
);
check(
  "a runner and a reject book two separate lines",
  scrap([
    { partsRejected: 2, rejectedWeight: 1900, runnerRaiserWeight: 8400, part: part6 },
  ]),
  { REJECTED_PART_LM6: 1900, RUNNER_RAISER_LM6: 8400 }
);
check(
  "each part's runner takes its own part's alloy",
  scrap([
    { partsRejected: 0, runnerRaiserWeight: 8400, part: part6 },
    { partsRejected: 0, runnerRaiserWeight: 3100, part: part9 },
  ]),
  { RUNNER_RAISER_LM6: 8400, RUNNER_RAISER_LM9: 3100 }
);
/*
 * The grade follows the HEAT, not the drawing.
 *
 * This is the bug these cover: an LM6 part poured out of an LM9 heat was
 * booking LM9 runner to the LM6 line, which would put the next heat that
 * re-melted it out of spec.
 */
check(
  "the heat's grade wins over the part master",
  scrap([
    {
      partsRejected: 0,
      runnerRaiserWeight: 8400,
      grade: { name: "LM9" },
      part: part6,
    },
  ]),
  { RUNNER_RAISER_LM9: 8400 }
);
check(
  "rejects off that heat go to the heat's grade too",
  scrap([
    {
      partsRejected: 2,
      rejectedWeight: 1900,
      runnerRaiserWeight: 8400,
      grade: { name: "LM9" },
      part: part6,
    },
  ]),
  { REJECTED_PART_LM9: 1900, RUNNER_RAISER_LM9: 8400 }
);
check(
  "no grade booked falls back to the part, so old lines stay put",
  scrap([
    { partsRejected: 0, runnerRaiserWeight: 8400, grade: null, part: part6 },
  ]),
  { RUNNER_RAISER_LM6: 8400 }
);
check(
  "one part worked off two heats splits across both lines",
  scrap([
    {
      partsRejected: 0,
      runnerRaiserWeight: 8400,
      grade: { name: "LM9" },
      part: part6,
    },
    {
      partsRejected: 0,
      runnerRaiserWeight: 1600,
      grade: { name: "LM25" },
      part: part6,
    },
  ]),
  { RUNNER_RAISER_LM9: 8400, RUNNER_RAISER_LM25: 1600 }
);
check(
  "two lines of the same alloy add up",
  scrap([
    { partsRejected: 0, runnerRaiserWeight: 8400, part: part6 },
    { partsRejected: 0, runnerRaiserWeight: 1600, part: part6 },
  ]),
  { RUNNER_RAISER_LM6: 10000 }
);
check(
  "no runner weighed books nothing",
  scrap([{ partsRejected: 0, runnerRaiserWeight: null, part: part6 }]),
  {}
);
check(
  "a zero runner books nothing",
  scrap([{ partsRejected: 0, runnerRaiserWeight: 0, part: part6 }]),
  {}
);
check(
  "an omitted field behaves exactly as before",
  scrap([{ partsRejected: 2, rejectedWeight: 1900, part: part6 }]),
  { REJECTED_PART_LM6: 1900 }
);
check(
  "rejects all sent for repair still book no rejected scrap, runner aside",
  scrap([
    {
      partsRejected: 2,
      reworkQty: 2,
      rejectedWeight: 1900,
      runnerRaiserWeight: 500,
      part: part6,
    },
  ]),
  { RUNNER_RAISER_LM6: 500 }
);

/*
 * ---- scrap pooling -------------------------------------------------------
 *
 * The temporary mode that books every stream, off every alloy, to one line.
 * Tested here rather than through a server because the whole feature is a
 * question of which stock line a weight lands on, and that is this function.
 */
check(
  "pooled: a line booked to SCRAP0 puts its runner on the one pooled line",
  scrap([
    {
      partsRejected: 0,
      runnerRaiserWeight: 8400,
      grade: { name: "SCRAP0" },
      part: part6,
    },
  ]),
  { SCRAP_SCRAP0: 8400 }
);

check(
  "pooled: rejects and runner off the same line add together, not apart",
  scrap([
    {
      partsRejected: 2,
      rejectedWeight: 1900,
      runnerRaiserWeight: 500,
      grade: { name: "SCRAP0" },
      part: part6,
    },
  ]),
  { SCRAP_SCRAP0: 2400 }
);

check(
  "pooled: two different alloys land on the same line, no bifurcation",
  scrap([
    { partsRejected: 0, runnerRaiserWeight: 3000, grade: { name: "SCRAP0" }, part: part6 },
    { partsRejected: 0, runnerRaiserWeight: 2000, grade: { name: "SCRAP0" }, part: part9 },
  ]),
  { SCRAP_SCRAP0: 5000 }
);

check(
  "unpooled alongside pooled: a line that names a real alloy still splits",
  scrap([
    { partsRejected: 0, runnerRaiserWeight: 3000, grade: { name: "SCRAP0" }, part: part6 },
    { partsRejected: 0, runnerRaiserWeight: 2000, grade: { name: "LM9" }, part: part9 },
  ]),
  { SCRAP_SCRAP0: 3000, RUNNER_RAISER_LM9: 2000 }
);

check(
  "a line with no grade is unaffected by the mode - it falls back to the part",
  scrap([{ partsRejected: 0, runnerRaiserWeight: 1000, part: part6 }]),
  { RUNNER_RAISER_LM6: 1000 }
);

/*
 * The reversal, which is the whole reason the grade is stored.
 *
 * `before` is what the entry used to be responsible for and `after` is what
 * it is now. A pooled entry that is later corrected has to come off the
 * pooled line - if the mode being switched off made this reverse against LM6
 * instead, LM6 would be credited metal it never held and SCRAP0 would stay
 * overfull for good.
 */
{
  const before = fettlingScrapMovements([
    { partsRejected: 0, runnerRaiserWeight: 8400, grade: { name: "SCRAP0" }, part: part6 },
  ]);
  const after = fettlingScrapMovements([
    { partsRejected: 0, runnerRaiserWeight: 6000, grade: { name: "SCRAP0" }, part: part6 },
  ]);
  check(
    "correcting a pooled entry takes the difference off the pooled line",
    Object.fromEntries(scrapDelta(before, after)),
    { SCRAP_SCRAP0: -2400 }
  );
}

{
  const before = fettlingScrapMovements([
    { partsRejected: 0, runnerRaiserWeight: 8400, grade: { name: "SCRAP0" }, part: part6 },
  ]);
  const after = fettlingScrapMovements([]);
  check(
    "deleting a pooled entry gives the metal back to SCRAP0, not to LM6",
    Object.fromEntries(scrapDelta(before, after)),
    { SCRAP_SCRAP0: -8400 }
  );
}

/*
 * ---- what a rejected casting weighs on its way to the melt ---------------
 *
 * It was the finished part's weight everywhere. A casting keeps its gating
 * until riser cutting, so one turned down at decoring is a whole mould-full:
 * a part poured at 2.30 kg and finished at 1.60 was booking 1.60 and losing
 * 0.70 kg of runner per casting. Past riser cutting it IS just the casting,
 * because the gating has already been weighed onto its own line.
 */
const gated = { weightPerPiece: 1600, pouringWeight: 2300 };

check("before riser cutting a reject is the whole mould-full", meltWeightOf(gated, true), 2300);
check("after it, just the casting - its runner is already booked", meltWeightOf(gated, false), 1600);
check("the default is the old answer, for a caller that cannot read the route", meltWeightOf(gated), 1600);
check(
  "a part with no pouring weight can only be its own weight",
  meltWeightOf({ weightPerPiece: 1600, pouringWeight: null }, true),
  1600
);
check(
  "...and so is one whose weights were entered the wrong way round",
  meltWeightOf({ weightPerPiece: 2300, pouringWeight: 1600 }, true),
  2300
);

check(
  "an unweighed decoring reject books the poured weight, not the part weight",
  rejectedScrapWeight({
    partsRejected: 2,
    gatingStillOn: true,
    part: gated,
  }),
  4600
);
check(
  "...and a weighed figure still beats the calculation outright",
  rejectedScrapWeight({
    partsRejected: 2,
    rejectedWeight: 3900,
    gatingStillOn: true,
    part: gated,
  }),
  3900
);
check(
  "...and pieces sent for repair are not scrap at any weight",
  rejectedScrapWeight({
    partsRejected: 2,
    reworkQty: 2,
    gatingStillOn: true,
    part: gated,
  }),
  0
);
check(
  "an entry that cannot say where it sits keeps the weight it always had",
  rejectedScrapWeight({ partsRejected: 2, part: gated }),
  3200
);

console.log(
  `\n${passed} passed, ${failures.length} failed` +
    (failures.length ? `\n\n${failures.join("\n")}` : "")
);
process.exit(failures.length ? 1 : 0);
