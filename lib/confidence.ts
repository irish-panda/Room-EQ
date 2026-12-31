import type {
  ConfidenceInputs,
  ConfidenceResult,
  Measurement,
} from "./types.ts";

export const MAX_REPEAT_RMSE_DB = 4.5;
const MAX_FAILED_CONFIDENCE_SCORE = 42;

export type MeasurementQuality = Pick<ConfidenceInputs, "clipping" | "consistencyRmse">;

export const measurementQualityWarnings = (quality: MeasurementQuality): string[] => {
  const warnings: string[] = [];
  if (!Number.isFinite(quality.consistencyRmse) || quality.consistencyRmse > MAX_REPEAT_RMSE_DB) {
    warnings.push("The repeated sweeps were substantially inconsistent; quiet the room, keep the microphone fixed and repeat before acting on EQ.");
  }
  if (quality.clipping) {
    warnings.push("Input clipping was detected; reduce the test level or microphone gain and repeat before acting on EQ.");
  }
  return warnings;
};

export const calculateConfidence = (
  inputs: ConfidenceInputs,
): ConfidenceResult => {
  let score = 0;
  const reasons: string[] = [];

  const microphoneScore = {
    "built-in": 10,
    external: 22,
    calibrated: 35,
  }[inputs.microphoneType];
  score += microphoneScore;
  reasons.push(
    inputs.microphoneType === "calibrated"
      ? "A calibrated measurement microphone supports more precise interpretation."
      : inputs.microphoneType === "external"
        ? "An external microphone improves repeatability, but its frequency response is unknown."
        : "Built-in microphone processing and frequency response are unknown.",
  );

  if (inputs.ambientRating === "quiet") {
    score += 20;
    reasons.push("Ambient noise was low.");
  } else if (inputs.ambientRating === "acceptable") {
    score += 12;
    reasons.push("Ambient noise was acceptable.");
  } else {
    score += 2;
    reasons.push("Ambient noise may have masked parts of the sweep.");
  }

  if (!inputs.clipping) {
    score += 15;
  } else {
    reasons.push("Input clipping was detected.");
  }

  if (inputs.signalStrengthDb >= -32 && inputs.signalStrengthDb <= -8) {
    score += 15;
    reasons.push("Recorded signal strength was usable.");
  } else if (inputs.signalStrengthDb >= -42) {
    score += 8;
    reasons.push("Recorded signal strength was marginal.");
  } else {
    reasons.push("Recorded signal was weak.");
  }

  if (inputs.consistencyRmse <= 2) {
    score += 15;
    reasons.push("Repeated measurements were closely matched.");
  } else if (inputs.consistencyRmse <= MAX_REPEAT_RMSE_DB) {
    score += 8;
    reasons.push("Repeated measurements had moderate variation.");
  } else {
    reasons.push("Repeated measurements were substantially inconsistent.");
  }

  if (inputs.successfulMeasurements >= 3) score += 15;
  else if (inputs.successfulMeasurements >= 2) score += 10;
  else reasons.push("Only one successful measurement was available.");

  const warnings = measurementQualityWarnings(inputs);
  reasons.push(...warnings);
  score = Math.min(warnings.length ? MAX_FAILED_CONFIDENCE_SCORE : 100, Math.max(0, score));
  let level: ConfidenceResult["level"] =
    score >= 72 ? "High" : score >= 43 ? "Moderate" : "Low";
  if (inputs.microphoneType === "built-in" && level === "High") {
    level = "Moderate";
    reasons.push(
      "Built-in microphones are capped at Moderate confidence because their processing and frequency response are unknown.",
    );
  }
  return { score, level, reasons };
};

// Older saved measurements can predate the hard quality gate. Preserve the
// recorded response and room-first guidance, but do not display stale EQ advice.
export const normaliseMeasurementQuality = (measurement: Measurement): Measurement => {
  const warnings = measurementQualityWarnings(measurement);
  if (!warnings.length) return measurement;
  return {
    ...measurement,
    confidence: "Low",
    confidenceScore: Math.min(measurement.confidenceScore, MAX_FAILED_CONFIDENCE_SCORE),
    confidenceReasons: [...new Set([...measurement.confidenceReasons, ...warnings])],
    recommendations: [],
    nonEqRecommendations: measurement.nonEqRecommendations.map((item) => ({
      ...item,
      confidence: "Low",
    })),
  };
};
