# Design decisions

The main engineering decisions in GreenFleet, each with its context, the decision and the reason.
Exact formulas and constants are in [`api.md`](api.md).

---

## 1. Score pack temperature against the fleet, not against the van's own history

**Context.** A per-van baseline of absolute pack temperature learns the weather. On a cold night every
van sat about four standard deviations below its normal range, and on a hot afternoon every van would
have alarmed at once.

**Decision.** The z-score is on the pack's *excess*: its temperature minus the median pack temperature
of the vans in the same mode (driving, charging or idle) at that minute. With fewer than 5 vans in a
mode, the median of all reporting vans is used, and a mode group becomes the comparison only after it
has held 5 vans for 8 minutes.

**Why.** All vans share the same air, so the fleet median removes weather and time of day. The
hysteresis stops the median jumping when a van joins or leaves a small group, which caused a cluster
of simultaneous false alarms in the sweep.

## 2. Adjust for load with two fitted coefficients

**Context.** A van working harder than its group runs a warmer pack, and that is normal. A van on a
highway sat 3.4 °C above the median and raised a false alarm. One coefficient on total power did not
work either: a kilowatt of charging heats the pack about half as much as a kilowatt of driving.

**Decision.** z is taken on excess − β_drive × (driving-load difference) − β_charge × (charging-load
difference), with loads averaged over the pack's 8-minute thermal time constant. Both βs are fitted
per van and mode by least squares, only on minutes with no fault, alarm or derate, and used only when
precise (standard error ≤ 0.1 °C/kW, clamped to 0–2 °C/kW). Otherwise the fleet's β is used, and when
neither fit is precise the last precise β is held and persisted.

**Why.** A fault must never be learnt as normal, and a β must never silently drop to 0 just because
nobody charged for a few hours. Every van's β source and reason is logged and shown in the methodology.

## 3. Thermal mode follows the pack, not the instantaneous load

**Context.** A van that stops at a drop is idle by its current power, but its pack is still warm from
driving. Compared with vans parked cold at the depot, it looked abnormal.

**Decision.** For pack temperature, the mode comes from the load averaged over the 8-minute time
constant: idle only below 1 kW of average |kW|, otherwise the sign picks driving or charging.

**Why.** The pack has memory, so its comparison group must have the same memory. Discharge rate and
voltage sag have none and use the instantaneous mode.

## 4. An absolute guard that follows the air temperature

**Context.** A purely relative score misses a fleet-wide problem, such as a depot cooling failure,
because every van moves together. A fixed 45 °C guard, though, alarms every driving van on a 38 °C day,
when a healthy pack sits near 47 °C.

**Decision.** Guard = max(45 °C, air + 14 °C), forecast target = max(50 °C, air + 17 °C), from the
ambient temperature each van reports. A guard reached with a low z opens a separate warning, "High
pack temperature", which escalates to a heat incident if z rises. A heat alarm cannot clear while the
BMS is derating or any module is at 50 °C or above.

**Why.** The offsets were tuned on a synthetic hot day: + 14 °C removed about a hundred guard warnings
that + 12 °C raised, with every real heat event still caught. In winter the limits stay 45 / 50 °C.

## 5. A first-order forecast, not a straight line

**Context.** A linear trend ignores that a pack settles. A van pulling onto a highway on a hot day
warmed at 0.65 °C/min, and the line crossed the limit although the pack would level off below it.

**Decision.** The last 5 minutes are fitted as a first-order approach to a steady state with the pack's
8-minute time constant. The limit is forecast to be crossed only if that steady state is above it.

**Why.** It is exact on a settling pack and still forecasts a fault-speed rise minutes ahead. A slow,
sustained rise is caught by the guard instead.

## 6. Measure false alarms offline, before shipping a detector change

**Context.** A detector that cries wolf gets ignored, and false alarms only show up across many
van-days and conditions.

**Decision.** `npm run sweep` runs the real simulator and detector on an accelerated clock: 30 vans,
several seeds, air at 8 / 21 / 38 °C, highway stretches, stop-and-go, drive-then-charge, long idles,
then injected faults. It fails above 0.01 false alarms per van-day or on any missed fault.

**Why.** Every detector decision above was found or confirmed by the sweep. The latest run had 0 false
alarms in 540 van-days, with 198 of 198 faults caught.

## 7. Judge the backtest against labels, never against the detector itself

**Context.** Settings lets a dispatcher pick a sensitivity (z 2.5 / 3.0 / 3.5) and shows what it would
have caught over the last 30 days. Scoring alerts against the detector's own past records would be
circular.

**Decision.** The seeded history stores a label for every abnormal episode it generates (severe, warm
and mild ones) plus unlabelled normal variation, and an injected demo fault is labelled from injection
to clearing. An alert is correct if it overlaps a labelled episode, false otherwise. Real events (≥
46 °C) and early warnings are reported apart.

**Why.** With episodes of varying severity, the three settings give honestly different answers: more
early warnings and more false alarms at 2.5, none false at 3.5 with fewer early warnings.

## 8. Smart charging: fewest vans short, then the lowest peak, then cost

**Context.** Cost-first scheduling filled all 8 bays in the cheap 09:00–16:00 window, so the "smart"
peak equalled the unmanaged one.

**Decision.** The scheduler works in strict order: never leave more vans short of their target (or
below the 10 % reserve) than unmanaged charging would; then the lowest peak, found as the fewest bays'
worth of depot load that still gets every van to its target before its shift; then the cheapest
quarter-hours under that cap. If it cannot beat unmanaged on that order, it uses the unmanaged plan.

**Why.** A depot's connection is sized by its peak, and a van that cannot start its shift costs more
than any tariff saving. A property test over 100 random fleet states checks that smart is never worse.

## 9. The cheaper "solar hours" tariff is not solar energy

**Context.** The UPERC LMV-11(3) tariff gives 20 % off between 09:00 and 16:00. It is easy to count
energy charged then as clean.

**Decision.** Energy charged in the window is grid energy with the same CEA emission factor. Moving
charging into it lowers cost, never CO₂. Code names say so (`kwhOffPeak`, `offPeakKwh`,
`solarHoursPct`), and in the scorecard "Charged in solar hours" is a cost metric. Rooftop PV appears
only as a what-if slider.

**Why.** Carbon figures must not be inflated. Every factor is cited with a status (verified, secondary
source or assumption), and a negative net saving is shown as negative.

## 10. Real map and charger data, with honest labels

**Context.** The map and chargers must be real, but open data is incomplete: Open Charge Map has no
station in this area, OSM lacks some place names, and many chargers have no power or connector count.

**Decision.** Roads, rivers, parks and place names come from OpenStreetMap (downloaded once through
Overpass, stored as a road graph and pre-projected SVG layers). Chargers come only from real records:
OSM `amenity=charging_station` here, with Open Charge Map queried too. A missing place takes its
coordinates from Wikidata (CC0), recorded with its source. A missing power or connector count uses a
stated assumption (7.4 kW, 1 connector), marked as one in the UI. Queues are simulated and labelled
"queue is estimated". Each hub names its real source and licence.

**Why.** A charger is never invented, and a viewer can always tell measured data from assumptions.

## 11. The map is generalised by zoom, drawn as plain SVG

**Context.** Drawing every residential street at the default zoom made the map a grey mesh, unlike the
designed map, and too heavy to animate 30 vans at 1 Hz.

**Decision.** The server simplifies (Douglas–Peucker) and pre-projects the layers per zoom. At the
default zoom only major and secondary roads are drawn, plus the roads vans are using; side streets
appear from the next zoom. No tiles and no map library.

**Why.** Real maps generalise the same way, and small SVG paths keep the animation smooth.

## 12. A reliable live demo without a fake one

**Context.** The product must be demonstrable in a few minutes, but the overheating path must still be
the real pipeline: detection, scoring, reroute, driver acknowledgement.

**Decision.** With `DEMO_MODE=true`, a dispatcher's first Command load per sign-in injects a real
cooling failure into the simulator on a driving van (Shift + O does the same on the selected van). The
fault heats one module at 10 °C/min, a stated demo assumption, so a driving van alarms within a minute;
detection is unchanged. After the reroute, only that van runs at 30× until the incident closes, and the
UI says so in the timeline, the policy line and the methodology. Decision and acknowledgement times are
measured in real time and never padded. Injections are global, cooled down and claimed atomically,
because one simulation is shared by every visitor, and a daily reset restores the demo's state.

**Why.** The demo shows the system as it is, with every shortcut declared.

## 13. The simulator talks to the server only like real vans would

**Context.** Running the simulator in-process would be simpler, but it would let it touch business
state directly.

**Decision.** The simulator uses only MQTT (telemetry, events, commands) and socket.io (driver phones),
also when the hosted service starts it in-process. The broker requires a login per client, and only the
simulator may publish telemetry. The server owns all business state.

**Why.** The simulator stays replaceable by real vans, and the hosted service needs no public MQTT port.

## 14. Sized for the free tier from the start

**Context.** The hosted version targets the MongoDB Atlas free tier (512 MB).

**Decision.** Raw 1 Hz telemetry is kept for 1 hour, per-minute hour buckets for 14 days (a slim
series for 31 days, for the backtest), hourly and daily aggregates are kept. A storage guard trims the
oldest per-minute data above 85 %, and failed scheduled jobs retry after 1, 5 and 15 minutes.

**Why.** The year-one estimate is about 382 MB (75 %), and a freshly seeded database is 33 MB.
