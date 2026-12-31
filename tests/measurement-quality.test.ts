import assert from "node:assert/strict";
import test from "node:test";
import { calculateConfidence, measurementQualityWarnings, normaliseMeasurementQuality } from "../lib/confidence.ts";
import { buildNonEqRecommendations, generateRecommendations } from "../lib/recommendations.ts";
import { aggregateFrequencyBands, averageResponses, detectResponseIssues, responseRmse } from "../lib/spectrum.ts";
import { deserialiseRoom, serialiseRoom } from "../lib/storage.ts";
import { buildTargetResponse, STANDARD_FREQUENCIES } from "../lib/target-curves.ts";
import { DEFAULT_SETTINGS, type Measurement, type MicrophoneType, type RoomProfile } from "../lib/types.ts";

const measure = (difference: number, clipping = false, microphoneType: MicrophoneType = "calibrated") => {
  const response = STANDARD_FREQUENCIES.map((frequency) => ({
    frequency,
    db: frequency >= 100 && frequency <= 160 ? 6 : 0,
  }));
  const runs = [1, -1].map((sign) => response.map((point, index) => ({
    ...point,
    db: point.db + sign * (index % 2 ? -1 : 1) * difference / 2,
  })));
  const consistencyRmse = responseRmse(runs[0], runs[1]);
  const quality = { clipping, consistencyRmse };
  const confidence = calculateConfidence({
    ...quality, microphoneType, ambientRating: "quiet", signalStrengthDb: -22, successfulMeasurements: 2,
  });
  const measuredResponse = averageResponses(runs);
  const issues = detectResponseIssues(aggregateFrequencyBands(measuredResponse, "flat"));
  const recommendations = generateRecommendations(issues, microphoneType, confidence.level, DEFAULT_SETTINGS, quality);
  return { confidence, recommendations, quality, issues, measuredResponse, runs };
};

test("inconsistent sweeps preserve the broad detected peak but suppress every EQ correction", () => {
  const result = measure(5);
  assert.equal(result.quality.consistencyRmse, 5);
  assert.ok(result.issues.some((issue) => issue.type === "peak" && issue.broad));
  assert.equal(result.confidence.level, "Low");
  assert.ok(result.confidence.score < 43);
  assert.deepEqual(result.recommendations, []);
  assert.equal(measurementQualityWarnings(result.quality).length, 1);
  assert.ok(buildNonEqRecommendations(result.issues, result.confidence.level).length);
});

test("matched calibrated readings keep the existing conservative 3.9 dB cut", () => {
  const result = measure(1);
  assert.equal(result.confidence.level, "High");
  assert.equal(result.recommendations[0]?.gainDb, -3.9);
  assert.equal(result.recommendations[0]?.action, "cut");
  assert.ok(result.recommendations[0]?.q);
});

test("the 4.5 dB repeatability boundary still permits guidance", () => {
  assert.ok(measure(4.5).recommendations.length);
  assert.deepEqual(measure(4.51).recommendations, []);
});

test("clipped readings suppress numeric advice even with consistent sweeps", () => {
  const result = measure(1, true);
  assert.equal(result.confidence.level, "Low");
  assert.deepEqual(result.recommendations, []);
  assert.match(measurementQualityWarnings(result.quality)[0], /clipping/i);
});

test("matched built-in mic readings keep broad cut guidance without exact Q", () => {
  const result = measure(1, false, "built-in");
  assert.equal(result.confidence.level, "Moderate");
  assert.equal(result.recommendations[0]?.gainDb, -3.9);
  assert.equal(result.recommendations[0]?.q, undefined);
  assert.ok(result.recommendations.every((item) => item.action !== "boost"));
});

test("failed quality cannot be bypassed by passing a High confidence badge", () => {
  const good = measure(1);
  for (const quality of [{ clipping: false, consistencyRmse: 5 }, { clipping: true, consistencyRmse: 1 }, { clipping: false, consistencyRmse: NaN }]) {
    assert.deepEqual(generateRecommendations(good.issues, "calibrated", "High", DEFAULT_SETTINGS, quality), []);
  }
});

test("existing saved measurements lose stale corrections without destroying measured data", () => {
  const good = measure(1);
  const legacy: Measurement = {
    id: "old", timestamp: "2026-12-21T00:00:00Z",
    response: good.measuredResponse, targetResponse: buildTargetResponse("flat"),
    confidence: "High", confidenceScore: 95, confidenceReasons: [],
    detectedIssues: good.issues, recommendations: good.recommendations,
    nonEqRecommendations: buildNonEqRecommendations(good.issues, "High"),
    settings: { targetCurve: "flat", microphoneType: "calibrated", outputLevelDb: -22, sweepStartHz: 20, sweepEndHz: 20000, sweepDurationSeconds: 6, runCount: 2 },
    ambientNoise: { dbFs: -60, rating: "quiet", note: "fixture" },
    clipping: false, signalStrengthDb: -22, consistencyRmse: 5, simulated: true, runResponses: good.runs,
  };
  const room: RoomProfile = { id: "room", name: "Fixture", roomType: "test", targetCurve: "flat", microphoneType: "calibrated", createdAt: legacy.timestamp, updatedAt: legacy.timestamp, measurements: [legacy] };
  const reopened = deserialiseRoom(JSON.stringify(room)).measurements[0];
  assert.equal(reopened.confidence, "Low");
  assert.deepEqual(reopened.recommendations, []);
  assert.deepEqual(reopened.response, legacy.response);
  assert.deepEqual(reopened.runResponses, legacy.runResponses);
  assert.deepEqual(reopened.detectedIssues, legacy.detectedIssues);
  assert.equal(reopened.nonEqRecommendations[0].confidence, "Low");
  assert.deepEqual(normaliseMeasurementQuality(reopened), reopened);
  assert.deepEqual(JSON.parse(serialiseRoom(room)).measurements[0], reopened);
  assert.ok(legacy.recommendations.length);
  const valid = { ...legacy, consistencyRmse: 1 };
  assert.strictEqual(normaliseMeasurementQuality(valid), valid);
});
