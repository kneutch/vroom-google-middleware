# VROOM Traffic Middleware

Middleware that accepts **VROOM-format** requests, fills/repairs travel-time matrices using **Google Directions (with traffic)** in **overlapping time buckets**, calls VROOM iteratively until zero-duration “bogus” legs are gone, verifies, and returns a **standard VROOM response**.

End users never see this — it’s all backend plumbing.

## Features
- **Overlapping buckets (configurable)**, defaults:
  - 00:00–07:00, 06:00–10:00, 10:00–17:00, 16:00–20:00, 19:00–24:00 (±30 min on each side via `bucketOverlapMinutes=60`).
- **Shipments path**:
  - **Seeding step 0:** prefill `pickup → delivery` legs via Google (traffic-aware using pickup time windows when present).
  - Iterative loop: run VROOM → find zero-duration legs between distinct points → query Google for those legs → update matrix → repeat until clean.
- **Jobs path**:
  - First call **VROOM without a matrix** (use its own OSRM engine) to get step sequencing → fetch those legs from Google → form initial matrix → iterate until clean.
- **Bucket-aware vehicle & cross-bucket seeding**:
  1) **Vehicle start → first-hour pickups** in **overnight** bucket (nearest-K).
  2) **Last-hour drop-offs (bucket X) → first-hour pickups (bucket X+1)** (nearest-K).
- **Verification pass**: re-check final legs against Google and log large discrepancies.
- **Google rate limiting**: batch Directions calls (default ≤10 legs per wave).

## Quickstart
```bash
# 1) Extract the zip
# 2) Install deps
npm install
# 3) Edit config.json (VROOM URL, Google key)
# 4) Run
npm start
```

The service listens on **:8080** by default.

## Endpoint
`POST /v1/route` → body: **VROOM request JSON**.  
Responds with **VROOM response JSON** (unchanged schema).

## How it Works (Flow)
1. Parse incoming VROOM request; collect **unique coordinates** (vehicles starts/ends, jobs, shipment pickups/deliveries).
2. Build **NxN matrices** (durations/distances) initially zero.
3. **Seeding (pre‑VROOM):**
   - **Vehicle & Cross-Bucket:** seed legs using:
     - vehicle.start → first-hour pickups of overnight
     - last-hour drops (bucket i) → first-hour pickups (bucket i+1), nearest-K (`seedNextBucketFanout`)
   - **Shipments:** seed **pickup→delivery** legs using pickup time windows (start) if present.
4. Attach seeded matrix and call **VROOM** (for **jobs** mode, the *first* call is without matrix to get a draft step list, then seed from that and attach matrix).
5. Parse VROOM routes and collect **zero-duration legs** between distinct coordinates.
6. For each missing leg, call **Google Directions** with `departure_time` based on the step’s departure timestamp (traffic-aware) and **update the matrix**.
7. **Repeat** steps 4–6 up to `maxIterations` until no missing legs remain.
8. Do a **verification pass** (Google) and log any large deltas.
9. Return VROOM’s final response unchanged.

## Config (`config.json`)
```json
{
  "vroomUrl": "http://localhost:3000",
  "googleApiKey": "YOUR_KEY",
  "bucketOverlapMinutes": 60,
  "googleBatchLegs": 10,
  "timeBuckets": [
    { "name": "overnight", "start": "00:00", "end": "07:00" },
    { "name": "morning",   "start": "06:00", "end": "10:00" },
    { "name": "midday",    "start": "10:00", "end": "17:00" },
    { "name": "pmpeak",    "start": "16:00", "end": "20:00" },
    { "name": "evening",   "start": "19:00", "end": "24:00" }
  ],
  "maxIterations": 6,
  "toleranceMeters": 5,
  "seedFirstHourMinutes": 60,
  "seedLastHourMinutes": 60,
  "seedNextBucketFanout": 3
}
```

## Notes
- Uses **Google Directions API**, not the Distance Matrix API, so we can set `departure_time` per leg.
- Google billing/quotas apply; consider your usage and add caching in production.
- This service forwards to a **running VROOM server** (with OSRM) at `vroomUrl`.

## Example (curl)
```bash
curl -sS http://localhost:8080/v1/route   -H 'content-type: application/json'   -d @sample-vroom-request.json
```

> Tip: create `sample-vroom-request.json` with minimal `vehicles` and either `jobs` or `shipments` to validate that the loop converges.
