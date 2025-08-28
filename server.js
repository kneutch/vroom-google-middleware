// server.js
// VROOM middleware with time-bucketed, traffic-aware matrix filling,
// including: shipments seeding (pickup->delivery), bucket-aware vehicle/cross-bucket seeding,
// jobs-first-pass without matrix, iterative zero-leg repair, and verification.
//
// npm i express axios
const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

// ---------- Config ----------
const CONFIG = (() => {
  const p = path.join(process.cwd(), 'config.json');
  if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  return {
    vroomUrl: 'http://localhost:3000',
    googleApiKey: process.env.GOOGLE_API_KEY || 'REPLACE_ME',
    bucketOverlapMinutes: 60,
    googleBatchLegs: 10,
    timeBuckets: [
      { name: 'overnight', start: '00:00', end: '07:00' },
      { name: 'morning',   start: '06:00', end: '10:00' },
      { name: 'midday',    start: '10:00', end: '17:00' },
      { name: 'pmpeak',    start: '16:00', end: '20:00' },
      { name: 'evening',   start: '19:00', end: '24:00' }
    ],
    maxIterations: 6,
    toleranceMeters: 5,
    seedFirstHourMinutes: 60,
    seedLastHourMinutes: 60,
    seedNextBucketFanout: 3
  };
})();

// ---------- Utils ----------
const toDateAt = (baseTs, hhmm) => {
  const base = baseTs ? new Date(baseTs * 1000) : new Date();
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date(base);
  d.setHours(h, m, 0, 0);
  if (h === 24) d.setHours(23, 59, 59, 999);
  return d;
};

const inBucket = (tsSec, bucket, overlapMin) => {
  const start = toDateAt(tsSec, bucket.start).getTime();
  const end = toDateAt(tsSec, bucket.end).getTime();
  const t = (tsSec ? tsSec * 1000 : Date.now());
  const o = overlapMin * 60 * 1000;
  return t >= (start - o) && t <= (end + o);
};

const chooseBucketName = (departureTsSec) => {
  for (const b of CONFIG.timeBuckets) {
    if (inBucket(departureTsSec, b, CONFIG.bucketOverlapMinutes)) return b.name;
  }
  return CONFIG.timeBuckets[CONFIG.timeBuckets.length - 1].name;
};

const haversineMeters = (a, b) => {
  const R = 6371000, toRad = (d)=>d*Math.PI/180;
  const dLat = toRad(b[1]-a[1]), dLon = toRad(b[0]-a[0]);
  const lat1 = toRad(a[1]), lat2 = toRad(b[1]);
  const x = Math.sin(dLat/2)**2 + Math.cos(lat1)*Math.cos(lat2)*Math.sin(dLon/2)**2;
  return 2*R*Math.asin(Math.sqrt(x));
};

const deepClone = (o) => JSON.parse(JSON.stringify(o));

// Build unique [lon,lat] list
function buildLocationIndex(vroomReq) {
  const key = (pt) => `${pt[0].toFixed(7)},${pt[1].toFixed(7)}`;
  const map = new Map();
  const add = (pt) => { if (pt && pt.length===2) { const k=key(pt); if(!map.has(k)) map.set(k,{idx:map.size,coord:pt}); } };

  (vroomReq.vehicles || []).forEach(v => { if (v.start) add(v.start); if (v.end) add(v.end); });
  (vroomReq.jobs || []).forEach(j => add(j.location));
  (vroomReq.shipments || []).forEach(s => {
    if (s.pickup?.location) add(s.pickup.location);
    if (s.delivery?.location) add(s.delivery.location);
  });

  const byIndex = Array.from(map.values()).sort((a,b)=>a.idx-b.idx).map(x=>x.coord);
  const byKey = new Map(Array.from(map.entries()).map(([k,v]) => [k, v.idx]));
  return { coords: byIndex, indexOf: (pt) => byKey.get(key(pt)) };
}

function zeroMatrix(n){ return Array.from({length:n},()=>Array(n).fill(0)); }

function attachMatrix(vroomReq, coords, durations, distances) {
  vroomReq.matrix = vroomReq.matrix || {};
  vroomReq.matrix.durations = durations;
  if (distances) vroomReq.matrix.distances = distances;
  vroomReq.locations = coords; // ordering consistent with matrix
}

// Find 0-duration legs between distinct points
function collectZeroLegs(vroomRes) {
  const missing = [];
  for (const route of (vroomRes.routes || [])) {
    const steps = route.steps || [];
    for (let i=0; i<steps.length-1; i++) {
      const a = steps[i], b = steps[i+1];
      const A = a.location || a.end_location || a.vehicle_location;
      const B = b.location || b.end_location || b.vehicle_location;
      if (!A || !B) continue;
      const duration = (b.arrival ?? 0) - (a.arrival ?? 0);
      const distinct = haversineMeters(A, B) > CONFIG.toleranceMeters;
      if (distinct && duration === 0) {
        const departTs = a.arrival || route.start || Math.floor(Date.now()/1000);
        missing.push({ from: A, to: B, departTs });
      }
    }
  }
  return missing;
}

function legsToMatrixPairs(legs, indexOf) {
  const pairs = [];
  for (const leg of legs) {
    const i = indexOf(leg.from), j = indexOf(leg.to);
    if (Number.isInteger(i) && Number.isInteger(j) && i !== j) {
      pairs.push({ i, j, departTs: leg.departTs, from: leg.from, to: leg.to });
    }
  }
  return pairs;
}

// --- Google Directions ---
async function fetchGoogleLeg(fromCoord, toCoord, departTs, apiKey) {
  const params = new URLSearchParams({
    origin: `${fromCoord[1]},${fromCoord[0]}`,
    destination: `${toCoord[1]},${toCoord[0]}`,
    mode: 'driving',
    departure_time: String(departTs || Math.floor(Date.now()/1000)),
    traffic_model: 'best_guess',
    key: apiKey
  });
  const url = `https://maps.googleapis.com/maps/api/directions/json?${params.toString()}`;
  const { data } = await axios.get(url);
  if (data.status !== 'OK' || !data.routes?.[0]?.legs?.[0]) {
    throw new Error(`Google Directions failed: ${data.status || 'unknown'}`);
  }
  const leg = data.routes[0].legs[0];
  const duration = (leg.duration_in_traffic?.value ?? leg.duration.value) || 0;
  const distance = leg.distance?.value || 0;
  return { duration, distance };
}

async function fetchGoogleForPairs(pairs, apiKey, limit) {
  const out = [];
  for (let k=0; k<pairs.length; k+=limit) {
    const chunk = pairs.slice(k, k+limit);
    const results = await Promise.all(chunk.map(async p => {
      try {
        const r = await fetchGoogleLeg(p.from, p.to, p.departTs, apiKey);
        return { ...p, ...r };
      } catch (e) {
        return { ...p, duration: 0, distance: 0, error: e.message };
      }
    }));
    out.push(...results);
  }
  return out;
}

function applyPairsToMatrices(results, durations, distances) {
  for (const r of results) {
    if (r.duration > 0) {
      durations[r.i][r.j] = r.duration;
      if (distances) distances[r.i][r.j] = r.distance;
    }
  }
}

const hasShipments = (req) => Array.isArray(req.shipments) && req.shipments.length > 0;
const hasJobs = (req) => Array.isArray(req.jobs) && req.jobs.length > 0;
const stripMatrix = (req) => { const R = deepClone(req); delete R.matrix; delete R.locations; return R; };

// --- Shipment seeding (pickup -> delivery) ---
function buildShipmentSeedPairs(vroomReq) {
  const pairs = [];
  const nowSec = Math.floor(Date.now()/1000);
  for (const s of (vroomReq.shipments || [])) {
    const pick = s.pickup?.location, drop = s.delivery?.location;
    if (!pick || !drop) continue;
    const tw = s.pickup?.time_windows;
    const departTs = Array.isArray(tw) && tw[0]?.start ? tw[0].start : nowSec;
    pairs.push({ from: pick, to: drop, departTs });
  }
  return pairs;
}

// --- Bucket helpers & event enumeration ---
function bucketBoundsFor(tsSec, b) {
  const startMs = toDateAt(tsSec, b.start).getTime();
  const endMs   = toDateAt(tsSec, b.end).getTime();
  return { startSec: Math.floor(startMs/1000), endSec: Math.floor(endMs/1000) };
}
function firstHourWindow(b, baseTs, minutes=60) {
  const { startSec } = bucketBoundsFor(baseTs, b);
  return { a: startSec, b: startSec + minutes*60 };
}
function lastHourWindow(b, baseTs, minutes=60) {
  const { endSec } = bucketBoundsFor(baseTs, b);
  return { a: endSec - minutes*60, b: endSec };
}
function isWithin(sec, win){ return sec>=win.a && sec<=win.b; }

function enumerateShipmentEvents(vroomReq){
  const out = { pickups: [], drops: [] };
  const nowSec = Math.floor(Date.now()/1000);
  for (const s of (vroomReq.shipments||[])) {
    const p = s.pickup?.location, d = s.delivery?.location;
    if (p) {
      const tw = s.pickup?.time_windows;
      const t  = Array.isArray(tw) && tw[0]?.start ? tw[0].start : nowSec;
      out.pickups.push({ t, coord: p, sid: s.id ?? null });
    }
    if (d) {
      const tw = s.delivery?.time_windows;
      const t  = Array.isArray(tw) && (tw[0]?.end || tw[0]?.start) ? (tw[0].end || tw[0].start) : nowSec;
      out.drops.push({ t, coord: d, sid: s.id ?? null });
    }
  }
  return out;
}

// Build seed legs: vehicle.start -> first-hour pickups (overnight) & cross-bucket bridges
function buildBucketSeedLegs(vroomReq){
  const legs = [];
  const baseTs = Math.floor(Date.now()/1000);
  const buckets = CONFIG.timeBuckets;
  const firstHourMin = CONFIG.seedFirstHourMinutes ?? 60;
  const lastHourMin  = CONFIG.seedLastHourMinutes ?? 60;
  const fanoutK = CONFIG.seedNextBucketFanout ?? 3;

  const events = enumerateShipmentEvents(vroomReq);
  const bWindows = buckets.map(b => ({
    name: b.name,
    first: firstHourWindow(b, baseTs, firstHourMin),
    last:  lastHourWindow(b, baseTs, lastHourMin)
  }));

  const pickupsByBucketFirst = buckets.map(()=>[]);
  const dropsByBucketLast    = buckets.map(()=>[]);
  events.pickups.forEach(p => {
    bWindows.forEach((bw, idx)=>{ if (isWithin(p.t, bw.first)) pickupsByBucketFirst[idx].push(p); });
  });
  events.drops.forEach(d => {
    bWindows.forEach((bw, idx)=>{ if (isWithin(d.t, bw.last))  dropsByBucketLast[idx].push(d); });
  });

  // (A) Vehicle starts -> overnight first-hour pickups
  const overnightIdx = 0;
  const firstOvernight = pickupsByBucketFirst[overnightIdx];
  (vroomReq.vehicles||[]).forEach(v=>{
    if (!v.start || firstOvernight.length===0) return;
    const ranked = firstOvernight
      .map(p => ({ p, m: haversineMeters(v.start, p.coord) }))
      .sort((a,b)=>a.m-b.m)
      .slice(0, Math.min(fanoutK, firstOvernight.length));
    ranked.forEach(r=> legs.push({ from: v.start, to: r.p.coord, departTs: r.p.t }));
  });

  // (B) Cross-bucket bridges: last-hour drops (i) -> first-hour pickups (i+1)
  for (let i=0; i<buckets.length-1; i++){
    const drops  = dropsByBucketLast[i];
    const picksN = pickupsByBucketFirst[i+1];
    if (!drops.length || !picksN.length) continue;
    drops.forEach(d=>{
      const ranked = picksN
        .map(p => ({ p, m: haversineMeters(d.coord, p.coord) }))
        .sort((a,b)=>a.m-b.m)
        .slice(0, Math.min(fanoutK, picksN.length));
      ranked.forEach(r=> {
        legs.push({ from: d.coord, to: r.p.coord, departTs: Math.max(d.t, r.p.t - 1800) });
      });
    });
  }
  return legs;
}

// ---------- Main iterative solver ----------
async function solveWithIterativeMatrix(originalReq) {
  const req = deepClone(originalReq);
  const modeShip = hasShipments(req);
  const modeJobs = !modeShip && hasJobs(req);

  const { coords, indexOf } = buildLocationIndex(req);
  const N = coords.length;
  let durations = zeroMatrix(N);
  let distances = zeroMatrix(N);

  // (A) NEW bucket-based vehicle & cross-bucket seeding
  const bucketSeedLegs = buildBucketSeedLegs(req);
  if (bucketSeedLegs.length){
    const pairs = legsToMatrixPairs(bucketSeedLegs, indexOf);
    const seeded = await fetchGoogleForPairs(pairs, CONFIG.googleApiKey, CONFIG.googleBatchLegs);
    applyPairsToMatrices(seeded, durations, distances);
  }

  // (B) Shipments seeding (pickup -> delivery)
  if (modeShip) {
    const seedLegs = buildShipmentSeedPairs(req);
    if (seedLegs.length) {
      const seedPairs = legsToMatrixPairs(seedLegs, indexOf);
      const seeded = await fetchGoogleForPairs(seedPairs, CONFIG.googleApiKey, CONFIG.googleBatchLegs);
      applyPairsToMatrices(seeded, durations, distances);
    }
    attachMatrix(req, coords, durations, distances);
  }

  let vroomReqThisIter = modeJobs ? stripMatrix(req) : req;
  let lastRes = null;

  for (let iter=1; iter<=CONFIG.maxIterations; iter++) {
    // 1) Call VROOM
    const { data: vres } = await axios.post(`${CONFIG.vroomUrl}/`, vroomReqThisIter, { timeout: 120000 });
    lastRes = vres;

    // 2) Collect zero legs
    const zeroLegs = collectZeroLegs(vres);
    if (zeroLegs.length === 0) {
      if (modeJobs && !vroomReqThisIter.matrix) {
        // Jobs: seed from VROOM’s own draft route once, then rerun with matrix
        const usedPairs = legsToMatrixPairs(
          (vres.routes || []).flatMap(r => {
            const steps = r.steps || [];
            const legs = [];
            for (let i=0;i<steps.length-1;i++) {
              const a = steps[i], b = steps[i+1];
              const A = a.location, B = b.location;
              const departTs = a.arrival || r.start || Math.floor(Date.now()/1000);
              if (A && B) legs.push({ from:A, to:B, departTs });
            }
            return legs;
          }),
          indexOf
        );
        const fetched = await fetchGoogleForPairs(usedPairs, CONFIG.googleApiKey, CONFIG.googleBatchLegs);
        applyPairsToMatrices(fetched, durations, distances);
        attachMatrix(req, coords, durations, distances);
        vroomReqThisIter = req;
        continue;
      }
      break; // converged
    }

    // 3) Convert legs → (i,j) pairs
    const pairs = legsToMatrixPairs(zeroLegs, indexOf);

    // 4) Fetch Google Directions (traffic-aware)
    const fetched = await fetchGoogleForPairs(pairs, CONFIG.googleApiKey, CONFIG.googleBatchLegs);

    // 5) Update matrix
    applyPairsToMatrices(fetched, durations, distances);

    // 6) Next run uses matrix
    attachMatrix(req, coords, durations, distances);
    vroomReqThisIter = req;
  }

  // Verification (non-blocking)
  try {
    const allPairs = legsToMatrixPairs(
      (lastRes?.routes || []).flatMap(r => {
        const steps = r.steps || [];
        const legs = [];
        for (let i=0;i<steps.length-1;i++) {
          const a = steps[i], b = steps[i+1];
          const A = a.location, B = b.location;
          const departTs = a.arrival || r.start || Math.floor(Date.now()/1000);
          if (A && B) legs.push({ from:A, to:B, departTs });
        }
        return legs;
      }),
      indexOf
    );
    const verified = await fetchGoogleForPairs(allPairs, CONFIG.googleApiKey, CONFIG.googleBatchLegs);
    verified.forEach(v => {
      const m = durations[v.i][v.j];
      if (m && v.duration && Math.abs(m - v.duration) > 120) {
        console.warn(`Verification diff >120s on ${v.i}->${v.j}: matrix=${m}s google=${v.duration}s`);
      }
    });
  } catch (e) {
    console.warn('Verification pass failed:', e.message);
  }

  return lastRes;
}

// ---------- Express ----------
const app = express();
app.use(express.json({ limit: '10mb' }));

app.post('/v1/route', async (req, res) => {
  try {
    const vroomReq = req.body;
    if (!vroomReq || (!hasShipments(vroomReq) && !hasJobs(vroomReq)) || !Array.isArray(vroomReq.vehicles)) {
      return res.status(400).json({ error: 'Invalid VROOM request: require vehicles and jobs or shipments.' });
    }
    const result = await solveWithIterativeMatrix(vroomReq);
    return res.json(result);
  } catch (err) {
    console.error(err);
    const msg = err.response?.data || { error: err.message || 'Unknown error' };
    return res.status(500).json(msg);
  }
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`VROOM middleware listening on :${PORT}`));
