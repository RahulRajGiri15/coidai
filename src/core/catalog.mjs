// The models the app offers, and which one suits a given computer.
//
// Every entry is a single file from a public repository with a free licence.
// `minRamGb` is the smallest memory the model fits in; it sits a little
// under the round number because a "16 GB" computer reports about 15.4;
// `ramLabelGb` is the round number people know their computer by.

export const MODELS = [
  {
    id: "qwen3.5-2b",
    name: "Qwen 3.5 2B",
    tier: "Small",
    about: "Short answers and simple questions. Made for 4 GB computers.",
    sizeBytes: 1_280_000_000,
    // A "4 GB" computer that shares memory with its graphics reports as little as 3.4.
    minRamGb: 3.4,
    ramLabelGb: 4,
    contextTokens: 4096,
    repo: "unsloth/Qwen3.5-2B-GGUF",
    file: "Qwen3.5-2B-Q4_K_M.gguf",
    sha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
    license: "Apache 2.0",
  },
  {
    id: "qwen3.5-4b",
    name: "Qwen 3.5 4B",
    tier: "Light",
    about: "Quick answers and simple code. Made for 8 GB computers, or a 4 GB graphics card.",
    sizeBytes: 3_030_000_000,
    minRamGb: 7,
    ramLabelGb: 8,
    contextTokens: 8192,
    repo: "ggml-org/Qwen3.5-4B-GGUF",
    file: "Qwen3.5-4B-Q4_K_M.gguf",
    sha256: "217002fa8008ef4fc6d548353a3aebef055a96e6ff8e0e2c0953ef8254a89c14",
    license: "Apache 2.0",
  },
  {
    id: "qwen3.5-9b",
    name: "Qwen 3.5 9B",
    tier: "Standard",
    about: "Better reasoning and code. Made for 16 GB computers; quick with an 8 GB graphics card.",
    sizeBytes: 5_680_000_000,
    minRamGb: 14,
    ramLabelGb: 16,
    contextTokens: 16384,
    repo: "unsloth/Qwen3.5-9B-GGUF",
    file: "Qwen3.5-9B-Q4_K_M.gguf",
    sha256: "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
    license: "Apache 2.0",
  },
  {
    id: "gemma-4-12b",
    name: "Gemma 4 12B",
    tier: "Strong",
    about: "The most capable here. Needs 24 GB of memory; quick with a 12 GB graphics card.",
    sizeBytes: 7_220_000_000,
    minRamGb: 22,
    ramLabelGb: 24,
    contextTokens: 16384,
    repo: "ggml-org/gemma-4-12B-it-GGUF",
    file: "gemma-4-12B-it-Q4_0.gguf",
    sha256: "3712b9bd32cae83a22f67ee7a4466d8d7a4f21646ac8a07d19bf9418e8767a70",
    license: "Apache 2.0",
  },
];

export const MIN_RAM_GB = 3.4;
export const MIN_RAM_LABEL_GB = 4;

export const modelUrl = (model) => `https://huggingface.co/${model.repo}/resolve/main/${model.file}?download=true`;
export const findModel = (id) => MODELS.find((model) => model.id === id) || null;

// The largest model that still answers at a comfortable speed on a processor
// alone. Measured on an 8-core laptop: a 3 GB model writes about 9 tokens a
// second, a 5.7 GB model about 5 (7 with part of it on a 4 GB graphics card,
// against 44 for the 3 GB model wholly on that card).
const PROCESSOR_COMFORT_BYTES = 3_500_000_000;

/**
 * Where a model would run on this computer:
 *  - "card": wholly on the graphics card (or on an Apple chip, whose memory
 *    is shared and fast), which is quick;
 *  - "memory": in main memory, worked by the processor, which is slower;
 *  - "none": it does not fit.
 */
export function placement(model, { ramGb = 0, gpu = null } = {}) {
  if (ramGb < MIN_RAM_GB) return "none";
  if (gpu?.shared) return ramGb >= model.minRamGb ? "card" : "none";
  // The whole model on the card, with room left for the conversation. A card
  // the model program cannot reach (`usable: false`) counts as no card.
  const needGb = (model.sizeBytes / 1e9) * 1.1 + 0.3;
  if (gpu && gpu.usable !== false && gpu.vramGb >= needGb) return "card";
  return ramGb >= model.minRamGb ? "memory" : "none";
}

/**
 * The best model for this computer, or null when nothing fits: the largest
 * one that runs on the graphics card, or, failing that, the largest one the
 * processor can still run at a comfortable speed.
 */
export function recommendModel(hardware = {}, models = MODELS) {
  const good = models.filter((model) => {
    const where = placement(model, hardware);
    return where === "card" || (where === "memory" && model.sizeBytes <= PROCESSOR_COMFORT_BYTES);
  });
  return good.length ? good[good.length - 1] : null;
}

/** "recommended", "fits" (smaller, runs well), "slow" (runs, but slowly) or "too-big". */
export function describeFit(model, hardware) {
  if (placement(model, hardware) === "none") return "too-big";
  const best = recommendModel(hardware);
  if (!best) return "slow";
  const order = MODELS.map((m) => m.id);
  const at = order.indexOf(model.id);
  const bestAt = order.indexOf(best.id);
  if (at === bestAt) return "recommended";
  return at < bestAt ? "fits" : "slow";
}
