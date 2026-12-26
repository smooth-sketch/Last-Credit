# LAST CREDIT

Ten people on a facility that is running out of air. Eight of them work to stay alive. One
controls the money. One decides who dies.

Supersedes `MAP.md` and `MECHANICS.md` (both archived). `PATHWAY.md` covers how it gets built.

---

## 1. Players

Ten per match. Roles are secret, randomised every match.

| Role | Count | Purpose |
|---|---|---|
| **Citizen** | 8 | Works benches. Spends credits to breathe. Talks. Votes. |
| **Mint** | 1 | Generates credits, decides who receives them. Runs the radar. |
| **Imposter** | 1 | Kills Citizens by marking them. |

---

## 2. The match

A match is **12:00 of play time**.

**Every timer in the game pauses during a meeting** — the match clock, the breathing drain, the
mark countdown. There is no wall-clock limit; a match with seven meetings lasts about 22 minutes.

Sequence:

1. **Scatter.** All ten players are placed in different rooms, at least 12 m apart, with 15 s of
   marking grace.
2. **Play.** Work, walk, watch, kill.
3. **Meetings** interrupt play.
4. **End** on an Imposter win, a Citizen win, or the clock.

---

## 3. Sight and movement

Five distances define the game.

| | Distance |
|---|---|
| Fog — how far you see any geometry | **15 m** |
| A figure — how far you see that someone is there | **15 m**, fading in from 10.5 m |
| Identity — how far you see *who* | **10 m** (Mint: **12 m**) |
| Marking — how close the Imposter must be | **9 m**, line of sight |
| Proximity chat | **9 m** |

Rooms span 20–22 m, so no room can be read from its doorway.

**The victim always sees everyone close enough to have marked them.** They are not told they were
marked, and they die later. What they know usually dies with them.

Anyone who approached **from behind** was never in their view. Marking from behind is the Imposter's
core skill.

**Walk speed is 4.0 m/s. There is no sprint.** The map is 92 m across at its widest, so crossing the
building takes 23 seconds.

**Furniture is solid.** Beds, tables, chairs, crates, cabinets, machines, tanks and the stall dividers
stop you exactly like a wall — a body is a 0.68 m square and it cannot overlap them. Things above a
body's head (light strips, gantries) and floor trim you walk over (rugs, hazard paint, pallets) are
not solid. Furniture blocks *walking*, never *sight*: you can see a figure across a cluttered room.

Furniture is furniture, not a second set of walls. No piece may seal a space off or close a route —
it only makes the walk longer. `node tools/check_props.mjs` proves this on every build: it floods the
floor plan with the furniture switched on and reports any room, bench or the radar console that
became unreachable, plus any pocket the props cut off. Current build: 12/12 rooms reachable,
12/12 workstations and the radar console reachable, every operator's spot clear, 0 pockets,
0 disconnections.

---

## 4. Credits

Credits are air. Every player except the Imposter loses them continuously, and at zero they die.

| | |
|---|---|
| Starting credits | **300** each |
| Breathing | **1 credit / second** — everyone except the Imposter |
| Mint generates | **6 credits / second** (5 net, after their own breathing) |
| Shift | **4 s** of standing still, pays **50 credits** — and each console pays you **once per match** |
| Mark cost | **250 credits** |

A shift pays **50 credits = fifty seconds of air**. There are twelve consoles and **each one pays
you exactly once**, so the whole map is worth **600 credits** to a player — ten minutes of air — and
a starting purse is five.

That arithmetic is the game:

| A player who… | spends the match with | outcome |
|---|---|---|
| works all twelve consoles | 300 + 600 = **900 credits of air** | survives with about three minutes spare |
| works ten | 800 | survives by fifty seconds |
| works eight | 700 | dies at about 11:40 unless the Mint feeds them |
| camps and works nothing | 300 | dies at 7:00 |

Nobody can pay for the whole twelve minutes by working casually, and nobody can pay for it twice —
the map's work is finite. Nine players breathe **9 credits/second**, so the crew needs 6,480; the
twelve consoles can only ever yield 5,400 for the nine of them, and the Mint prints 4,320. **The
Mint is what makes the deficit survivable**, which is why the Mint is worth killing and worth
lying about.

A mark costs **250** — five full shifts.

**Twelve workstations — one in every room.** Work has to be findable wherever you are, so no room
is without a console:

| Room | Console | Room | Console |
|---|---|---|---|
| Foundry | **Smelter** | Stores | **Stocking** |
| Gallery | **Case Bench** | Bunk Room | **Laundry** |
| Storage | **Packing Bay** | Washroom | **Wash-Down** |
| Atrium | **Lectern Desk** | Office | **Reclaimer** |
| Reactor | **Coolant** | Lockers | **Issue Desk** |
| Workshop | **Sorting Bench** | Canteen | **Galley** |

Each one is a cabinet with a lit screen, a row of live switches and a sign overhead in its room's
colour, standing on a painted deck. From across the room you see the sign; from the doorway of the
next room you see nothing, because walls hide it. The HUD always names the nearest console and its
distance, so nobody has to guess where the money is.

The four rooms that are only nine metres across (Bunk Room, Washroom, Lockers, Office) get the
wall-hugging version: same machine, half the depth, no deck, screwed to a wall where it cannot cut
the room in two. Even so, a console costs its room at most 5% of its floor; the rest of the loss is
beds and crates.

**A job is worked once, by you.** Twelve shifts is all the work you will ever get in a match; a
console you have already used reads **SHIFT DONE** and pays nothing. The WORK line in the HUD counts
down the jobs you have left, so your remaining air has a floor you can see.

This makes every player a route. Ten people all needing the same twelve consoles, in an order they
can't hide, is the map's best tell — a player walking away from a console they have not used is
either lost or lying. Consoles are not owned: anyone can work any console they have not worked
themselves, and two players can both work the same one.

**Transfers are fully anonymous to the recipient.** Only the Mint makes them.

---

## 5. The Imposter

**To mark:** be within 9 m with line of sight. No animation, no sound, no signal to the victim.

**A mark costs 250 credits.** The Imposter does not pay breathing, but they pay for every kill.

**The Imposter chooses how long the victim has**, from **0 to 45 seconds after the mark**, capped at
the time left in the match. The victim dies wherever they are when it expires.

The choice is the skill:

- **Short (0–10 s)** — the victim dies before reacting. Few candidates, but the kill is readable if
  anyone was watching.
- **Long (30–45 s)** — the killer is far away by the time of death and the suspect list blurs, at
  the cost of the victim possibly discussing them in a meeting first.

**One pending mark at a time. 25 s cooldown between marks.**

**The Imposter inherits 70% of the victim's balance.** Killing someone holding 300 pays 210 against
a 250 cost — a loss. Killing someone the Mint has funded to 357 or more is a profit. **The Imposter's
best target is whoever the Mint trusts most.**

**The Imposter cannot call meetings.**

---

## 6. Death

Two causes, announced to everyone in text, with the dead player's name and the cause. **No location.
No killer. No body.**

| Cause | What it tells the table |
|---|---|
| **Marked** | The Imposter was within 9 m of this person, recently. |
| **Ran dry** | Their credits hit zero. The Mint did not fund them. |

Every death points at the Imposter or at the Mint.

Dead players spectate. They **cannot chat and cannot vote.**

---

## 7. Meetings

**Emergency meetings only.** Deaths leave nothing to find.

| | |
|---|---|
| Who can call | Every living Citizen and the Mint. **The Imposter cannot.** |
| Calls per player | **1** |
| Calls per match | **7 maximum** |
| Minimum gap | **60 s**, measured from the end of the previous meeting |
| Discussion | **45 s** |
| Voting | **15 s** |
| A skipped meeting | still spends a call |

### 7.1 The table

A stationary scene. A round table. Every living player seated, name floating above their head. Empty
chairs show the dead — with no bodies, absence is the only visual information.

**Seating is randomised every meeting**, so the layout cannot reveal where anyone was standing.

One panel carries chat and the vote. Vote states read as **voted / skipped / undecided**.

### 7.2 The vote

- Plurality. **Skip is on the ballot as a name.**
- Most votes wins. Three skip beats two for a player.
- **Any tie ejects nobody.**
- **Nothing is revealed on ejection.** You learn you were wrong only because the match continues.

### 7.3 The teleport

After every meeting — including a skipped one — every living player is moved.

- **Room interiors only.** Never the perimeter loop, service corridors, crawlspaces, sealed dead-end
  bays, or the stores maze.
- **At least 12 m apart**, so nobody lands near anyone.
- **15 s of marking grace.**

This erases alibis and makes meeting-camping impossible.

---

## 8. The Mint

The Mint produces the money, gives it away anonymously, and therefore decides who can afford to keep
breathing. Cutting someone off is a slow execution. Funding the wrong person is fatal.

The Mint does not know who the Imposter is. **The Mint may be funding the killer.**

**The Mint's purse cannot be stolen.** Killing the Mint destroys their credits rather than handing
them over.

### 8.1 The radar

A console in the Reactor — the most exposed room in the building.

| | |
|---|---|
| Who | The Mint only |
| Shows | A minimap of the twelve rooms, with a **named dot for every living player** |
| Refresh | **every 2.5 s** |
| Budget | **45 s of active time for the whole match**, in any number of chunks |
| Cost | The Mint must stand at the console. Walking away pauses it and preserves the budget. |

**Activation is announced to everyone. The duration never is.**

So pressing it tells the table the radar is live — and tells the Imposter, more or less, that the
Mint is standing still at the Reactor console. What protects the Mint is that the radar works from
about the third second onward: read the map, see who is closing, leave before they arrive.

Once the 45 seconds are spent, the radar is dead for the match.

### 8.2 If the Mint dies

Income stops. The remaining nine players have only the credits they are holding, plus what the four
benches can pay. The match is now a countdown.

**The Mint's death triggers one final emergency meeting**, free, outside the seven-call cap and
outside the 60-second gap. Everyone gets one last argument before the air runs out.

**The role does not transfer.**

---

## 9. Identity

- **Codenames** are rerolled every match and never correlated with role.
- **Colour is the identity for the match.** Ten characters differ only by colour — there are no
  cosmetics. Colour is assigned after roles and is never correlated with role. Nobody may learn that
  a colour means a role.
- Avatars are fake, so every player is visually anonymous.

---

## 10. Information

Nothing in this game leaves physical evidence. There is no body, no location in the death message,
and a mark can resolve twenty seconds after the fact from anywhere on the map.

The complete list of what exists:

| Source | Gives |
|---|---|
| **Proximity chat**, 9 m | Anything, to whoever is standing there |
| **Meetings** | The only place all ten can talk |
| **The radar** | Three-quarters of a minute of live positions, total, per match |
| **Cause of death** | Points at the Imposter or at the Mint |
| **Your own eyes** | Who *could* have done it — candidates, not answers |

Deduction runs on sightings, geometry, behaviour and money.

---

## 11. Winning

- **The Imposter wins on the fourth mark** — four *marks*, not four deaths.
- **The Imposter also wins if no non-Imposter remains alive.**
- **The Citizens win** by ejecting the Imposter, or by reaching 12:00 with three or fewer marks.

---

## 12. The map

96 × 96 m, one metre per cell. 6,465 m² walkable — 70% of the grid. Twelve named places plus a
perimeter corridor.

| Place | Character |
|---|---|
| **Foundry** | Smelter console on its painted bay, conveyor, pipes. One sealed bay with a single entrance. |
| **Gallery** | Two lit display cases, long benches, long sightlines. |
| **Bunk Room** | Four beds, lockers. |
| **Washroom** | Three stalls, three sinks. |
| **Office** | Reclaimer bench, two desks. |
| **Lockers** | Six lockers, a long bench. |
| **Storage** | Shelf rows, crates, a pallet. |
| **Atrium** | Meeting table, ten chairs, four doors. The hub. |
| **Reactor** | The radar console, pipes, hazard stripes. Open and exposed. |
| **Workshop** | Three workbenches, a tool board, a sorting bench. |
| **Canteen** | Tables, serving counter, stove, the galley bench. |
| **Stores** | Irregular shelf maze. Easy to lose someone in. |

**The Loop** is a 6 m corridor around the whole building, about 340 m end to end. It connects every
room without passing through any of them, which destroys the alibi "I saw you leave the Atrium".

**Service corridors** form a 3 m grid between the rooms.

**Two crawlspaces** connect rooms that should not be connected: a hatch from the Foundry bay into
the west corridor, and a tunnel from the Stores maze into the Reactor. Routes nobody admits to using.

Three sealed bays have a single entrance. They are the best places to work undisturbed, and the
worst places to be cornered.

The grid lives at `packages/shared/map.grid`, one character per metre. Workstation positions live in
`web/stations.js` and are found by `tools/place_stations.mjs`, which refuses any spot that would cut
a room's floor off from the atrium.

---

## 13. Edge cases

| Case | Rule |
|---|---|
| A marked player is ejected before the mark resolves | The mark cancels. The 250 is not refunded. |
| A marked player disconnects | The mark persists and the death is announced. |
| Any player disconnects | They stand still and stay markable for 60 s, then are removed and announced as *signal lost*, with no cause. |
| A player would run dry during a meeting | Impossible — breathing is paused. It resolves the instant play resumes. |
| A meeting is called with seconds left | The clock is paused, so the meeting simply runs and play resumes after it. |
| A mark would resolve after 12:00 | The delay is capped at the remaining time. |
| Dead players | Spectate. Cannot chat, cannot vote. |

---

## 14. Dials

In the order to turn them.

1. **Starting credits** — if shortage deaths arrive too early, multiply every credit figure by ten.
   All ratios hold; only the runway changes.
2. **Meeting gap** (60 s) — the Imposter's action window is this minus the 15 s grace.
3. **Mark cost** (250) — how much bench time the Imposter must burn in public.
4. **Radar budget** (45 s) — raise to 4 snapshots if the Imposter wins too often. This is the Mint's
   only detection tool.
5. **Fog** (15 m) — raise first if players say the map is unreadable.
6. **Imposter quota** (4) — the only number that directly sets match length.

If the Imposter loses too often, in order: **quota 4 → 3**, **mark cost 250 → 200**, **meeting gap
60 → 90 s**. Only cut player count last, and re-derive credits and quota together if you do.
